import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { SwitchError, findManifest, switchWorkspace } from "../src/commands/switch.ts";
import { leaseFileFor, acquireLease, readLease } from "../src/lease/run-lease.ts";
import { manifestFileFor, saveManifest, type WorkspaceManifest } from "../src/core/manifest.ts";
import { parseManifest } from "../src/core/manifest.ts";

let dir: string;
let agentDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-switch-"));
  agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "workspace-manager", "workspaces"), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ID = "01a2401a-8107-7530-9c3e-6710d8917e08";
const SHA = "0".repeat(40);

function makeManifest(overrides: Partial<WorkspaceManifest> = {}): WorkspaceManifest {
  const workspaceRoot = join(dir, "ws");
  mkdirSync(workspaceRoot, { recursive: true });
  const sessionFile = join(dir, "sessions", `${ID}.jsonl`);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: ID }));
  return parseManifest({
    version: 1,
    id: ID,
    projectId: "t",
    label: "切换检查",
    phase: "ready",
    workspaceRoot,
    sourceRoot: join(dir, "source"),
    sessionFile,
    operation: null,
    repositories: [
      {
        id: "root",
        source: join(dir, "source"),
        path: ".",
        baseCommit: SHA,
        integrationRef: null,
        branch: "pi/ws/x",
      },
    ],
    ...overrides,
  });
}

function save(manifest: WorkspaceManifest): void {
  saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
}

describe("findManifest", () => {
  it("按完整 id 找到", () => {
    const manifest = makeManifest();
    save(manifest);
    assert.equal(findManifest(agentDir, ID)?.id, ID);
  });

  it("按唯一前缀找到", () => {
    const manifest = makeManifest();
    save(manifest);
    assert.equal(findManifest(agentDir, ID.slice(0, 8))?.id, ID);
  });

  it("前缀不唯一时返回 undefined", () => {
    const a = makeManifest();
    save(a);
    const b = makeManifest({ id: `${ID.slice(0, 8)}zzz` });
    save(b);
    assert.equal(findManifest(agentDir, ID.slice(0, 8)), undefined);
  });

  it("不存在时返回 undefined", () => {
    assert.equal(findManifest(agentDir, "nope"), undefined);
  });
});

describe("switchWorkspace", () => {
  it("成功切换并返回 session 文件", async () => {
    const manifest = makeManifest();
    save(manifest);
    const calls: string[] = [];
    const outcome = await switchWorkspace(
      {
        agentDir,
        currentCwd: join(dir, "elsewhere"),
        switchSession: async (file) => {
          calls.push(file);
          return { cancelled: false };
        },
      },
      ID.slice(0, 8),
    );
    assert.equal(outcome.sessionFile, manifest.sessionFile);
    assert.deepEqual(calls, [manifest.sessionFile]);
  });

  it("找不到工作区时报 SWITCH_NOT_FOUND", async () => {
    await assert.rejects(
      () =>
        switchWorkspace(
          { agentDir, currentCwd: dir, switchSession: async () => ({ cancelled: false }) },
          "missing",
        ),
      (error: unknown) => error instanceof SwitchError && error.code === "SWITCH_NOT_FOUND",
    );
  });

  it("非 ready 阶段拒绝", async () => {
    const manifest = makeManifest({ phase: "creating", sessionFile: null });
    save(manifest);
    await assert.rejects(
      () =>
        switchWorkspace(
          { agentDir, currentCwd: dir, switchSession: async () => ({ cancelled: false }) },
          ID,
        ),
      (error: unknown) => error instanceof SwitchError && error.code === "SWITCH_PHASE_INVALID",
    );
  });

  it("已在目标工作区时拒绝", async () => {
    const manifest = makeManifest();
    save(manifest);
    await assert.rejects(
      () =>
        switchWorkspace(
          {
            agentDir,
            currentCwd: manifest.workspaceRoot,
            switchSession: async () => ({ cancelled: false }),
          },
          ID,
        ),
      (error: unknown) => error instanceof SwitchError && error.code === "SWITCH_SAME_WORKSPACE",
    );
  });

  it("会话文件不存在时报 SWITCH_SESSION_MISSING", async () => {
    const manifest = makeManifest();
    save(manifest);
    rmSync(manifest.sessionFile as string);
    await assert.rejects(
      () =>
        switchWorkspace(
          { agentDir, currentCwd: dir, switchSession: async () => ({ cancelled: false }) },
          ID,
        ),
      (error: unknown) => error instanceof SwitchError && error.code === "SWITCH_SESSION_MISSING",
    );
  });

  it("他人持租约时拒绝", async () => {
    const manifest = makeManifest();
    save(manifest);
    const leaseFile = leaseFileFor(agentDir, ID);
    mkdirSync(join(agentDir, "workspace-manager", "leases"), { recursive: true });
    writeFileSync(
      leaseFile,
      JSON.stringify({ pid: process.ppid, token: "other", startedAt: 1, acquiredAt: 1 }),
    );
    await assert.rejects(
      () =>
        switchWorkspace(
          { agentDir, currentCwd: dir, switchSession: async () => ({ cancelled: false }) },
          ID,
        ),
      (error: unknown) => error instanceof SwitchError && error.code === "SWITCH_LEASE_HELD",
    );
  });

  it("切换被取消时报 SWITCH_CANCELLED 且不动租约", async () => {
    const manifest = makeManifest();
    save(manifest);
    const leaseFile = leaseFileFor(agentDir, ID);
    await assert.rejects(
      () =>
        switchWorkspace(
          {
            agentDir,
            currentCwd: dir,
            switchSession: async () => ({ cancelled: true, reason: "other extension" }),
          },
          ID,
        ),
      (error: unknown) => error instanceof SwitchError && error.code === "SWITCH_CANCELLED",
    );
    assert.equal(readLease(leaseFile).kind, "free", "取消后不应留下锁文件");
  });

  it("成功切换时不自行占租约，留给 hook 的首次写入检查", async () => {
    const manifest = makeManifest();
    save(manifest);
    const leaseFile = leaseFileFor(agentDir, ID);
    await switchWorkspace(
      { agentDir, currentCwd: dir, switchSession: async () => ({ cancelled: false }) },
      ID,
    );
    // 两处各自 acquire 会造成“两套持有状态”，switch 不应写锁
    assert.equal(readLease(leaseFile).kind, "free");
  });

  it("本进程已持租约时直接切换", async () => {
    const manifest = makeManifest();
    save(manifest);
    const leaseFile = leaseFileFor(agentDir, ID);
    mkdirSync(join(agentDir, "workspace-manager", "leases"), { recursive: true });
    acquireLease(leaseFile);
    const outcome = await switchWorkspace(
      { agentDir, currentCwd: dir, switchSession: async () => ({ cancelled: false }) },
      ID,
    );
    assert.equal(outcome.manifest.id, ID);
  });
});
