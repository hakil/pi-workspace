import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { LeaveError, findCurrent, leaveWorkspace } from "../src/commands/leave.ts";
import { acquireLease, leaseFileFor, readLease } from "../src/lease/run-lease.ts";
import { manifestFileFor, parseManifest, saveManifest, type WorkspaceManifest } from "../src/core/manifest.ts";

let dir: string;
let agentDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-leave-"));
  agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "workspace-manager", "workspaces"), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ID = "01a2401a-8107-7530-9c3e-6710d8917e08";

function makeManifest(overrides: Partial<WorkspaceManifest> = {}): WorkspaceManifest {
  const workspaceRoot = join(dir, "ws");
  const sourceRoot = join(dir, "source");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(sourceRoot, { recursive: true });
  const sessionFile = join(dir, "sessions", `${ID}.jsonl`);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: ID }));
  return parseManifest({
    version: 1,
    id: ID,
    projectId: "t",
    label: "离开检查",
    phase: "ready",
    workspaceRoot,
    sourceRoot,
    sessionFile,
    operation: null,
    repositories: [
      {
        id: "root",
        source: sourceRoot,
        path: ".",
        baseCommit: "0".repeat(40),
        integrationRef: null,
        branch: "pi/ws/x",
      },
    ],
    ...overrides,
  });
}

describe("findCurrent", () => {
  it("按目录匹配工作区", () => {
    const manifest = makeManifest();
    saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
    assert.equal(findCurrent(agentDir, manifest.workspaceRoot)?.id, manifest.id);
  });

  it("反斜杠与大小写差异不影响匹配", () => {
    const manifest = makeManifest();
    saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
    const noisy = manifest.workspaceRoot.replaceAll("\\", "/").toUpperCase();
    assert.equal(findCurrent(agentDir, noisy)?.id, manifest.id);
  });

  it("不在任何工作区时返回 undefined", () => {
    assert.equal(findCurrent(agentDir, join(dir, "elsewhere")), undefined);
  });
});

describe("leaveWorkspace", () => {
  it("在 sourceRoot 建新会话并切换", async () => {
    const manifest = makeManifest();
    saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
    const seen: Array<{ cwd: string; id: string }> = [];
    const switched: string[] = [];

    const outcome = await leaveWorkspace(
      {
        agentDir,
        currentCwd: manifest.workspaceRoot,
        newSessionAt: async (cwd, id) => {
          seen.push({ cwd, id });
          const file = join(dir, "sessions", `${id}.jsonl`);
          writeFileSync(file, JSON.stringify({ type: "session", version: 3, id }));
          return { sessionFile: file };
        },
        switchSession: async (file) => {
          switched.push(file);
          return { cancelled: false };
        },
      },
      "new-source-session",
    );

    assert.equal(seen.length, 1);
    assert.equal(seen[0].cwd, manifest.sourceRoot, "新会话必须建在 sourceRoot");
    assert.equal(outcome.sourceRoot, manifest.sourceRoot);
    assert.equal(switched.length, 1);
  });

  it("切换后释放本进程持有的租约", async () => {
    const manifest = makeManifest();
    saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
    const leaseFile = leaseFileFor(agentDir, manifest.id);
    mkdirSync(join(agentDir, "workspace-manager", "leases"), { recursive: true });
    acquireLease(leaseFile);
    assert.equal(readLease(leaseFile).kind, "held");

    await leaveWorkspace(
      {
        agentDir,
        currentCwd: manifest.workspaceRoot,
        newSessionAt: async () => ({ sessionFile: join(dir, "sessions", "n.jsonl") }),
        switchSession: async () => ({ cancelled: false }),
      },
      "n",
    );

    assert.equal(readLease(leaseFile).kind, "free", "离开后必须释放租约");
  });

  it("切换被取消时保留租约", async () => {
    const manifest = makeManifest();
    saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
    const leaseFile = leaseFileFor(agentDir, manifest.id);
    mkdirSync(join(agentDir, "workspace-manager", "leases"), { recursive: true });
    acquireLease(leaseFile);

    await assert.rejects(
      () =>
        leaveWorkspace(
          {
            agentDir,
            currentCwd: manifest.workspaceRoot,
            newSessionAt: async () => ({ sessionFile: join(dir, "sessions", "n.jsonl") }),
            switchSession: async () => ({ cancelled: true, reason: "blocked" }),
          },
          "n",
        ),
      (error: unknown) => error instanceof LeaveError && error.code === "LEAVE_SESSION_FAILED",
    );
    assert.equal(readLease(leaseFile).kind, "held", "取消后仍停留在工作区，租约不该放");
  });

  it("不在工作区时拒绝", async () => {
    await assert.rejects(
      () =>
        leaveWorkspace(
          {
            agentDir,
            currentCwd: join(dir, "elsewhere"),
            newSessionAt: async () => ({ sessionFile: "x" }),
            switchSession: async () => ({ cancelled: false }),
          },
          "n",
        ),
      (error: unknown) => error instanceof LeaveError && error.code === "LEAVE_NOT_IN_WORKSPACE",
    );
  });

  it("创建会话失败时报 LEAVE_SESSION_FAILED", async () => {
    const manifest = makeManifest();
    saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
    await assert.rejects(
      () =>
        leaveWorkspace(
          {
            agentDir,
            currentCwd: manifest.workspaceRoot,
            newSessionAt: async () => {
              throw new Error("disk full");
            },
            switchSession: async () => ({ cancelled: false }),
          },
          "n",
        ),
      (error: unknown) =>
        error instanceof LeaveError &&
        error.code === "LEAVE_SESSION_FAILED" &&
        /disk full/.test(error.message),
    );
  });

  it("非 ready 阶段拒绝离开", async () => {
    const manifest = makeManifest({ phase: "removing", operation: { kind: "abandon", keepBranches: false, tips: {} } });
    saveManifest(manifestFileFor(agentDir, manifest.id), manifest);
    await assert.rejects(
      () =>
        leaveWorkspace(
          {
            agentDir,
            currentCwd: manifest.workspaceRoot,
            newSessionAt: async () => ({ sessionFile: "x" }),
            switchSession: async () => ({ cancelled: false }),
          },
          "n",
        ),
      (error: unknown) => error instanceof LeaveError && error.code === "LEAVE_NOT_IN_WORKSPACE",
    );
  });
});
