import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import { observe, planRecovery, recoverWorkspace, targetPathFor, loadForRecovery, type RecoverObservation } from "../src/commands/recover.ts";
import { parseManifest, saveManifest, manifestFileFor, loadManifest, type WorkspaceManifest } from "../src/core/manifest.ts";
import { resolveRef } from "../src/core/git.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

let dir: string;
let agentDir: string;
let fixture: Fixture;

before(() => {
  fixture = createFixture();
});

after(() => {
  fixture.cleanup();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-recover-"));
  agentDir = join(dir, "agent");
  mkdirSync(join(agentDir, "workspace-manager", "workspaces"), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ID = "01a2401a-8107-7530-9c3e-6710d8917e08";

function obs(partial: Partial<RecoverObservation> = {}): RecoverObservation {
  return {
    registered: false,
    dirExists: false,
    branchExists: false,
    sessionFileExists: false,
    ...partial,
  };
}

function manifestOf(overrides: Partial<WorkspaceManifest> = {}): WorkspaceManifest {
  const workspaceRoot = join(dir, "ws");
  return parseManifest({
    version: 1,
    id: ID,
    projectId: "t",
    label: "恢复检查",
    phase: "creating",
    workspaceRoot,
    sourceRoot: join(dir, "source"),
    sessionFile: null,
    operation: null,
    repositories: [
      {
        id: "root",
        source: join(dir, "source"),
        path: ".",
        baseCommit: "0".repeat(40),
        integrationRef: null,
        branch: "pi/ws/x",
      },
    ],
    ...overrides,
  });
}

function withObs(entries: Record<string, RecoverObservation>): Map<string, RecoverObservation> {
  return new Map(Object.entries(entries));
}

describe("targetPathFor", () => {
  it("root 返回 workspaceRoot", () => {
    const manifest = manifestOf();
    assert.equal(targetPathFor(manifest, manifest.repositories[0]), manifest.workspaceRoot);
  });

  it("子仓库拼在 workspaceRoot 下", () => {
    const manifest = manifestOf({
      repositories: [
        {
          id: "child",
          source: "s",
          path: "a/b",
          baseCommit: "0".repeat(40),
          integrationRef: null,
          branch: "b",
        },
      ],
    });
    assert.equal(
      targetPathFor(manifest, manifest.repositories[0]),
      join(manifest.workspaceRoot, "a", "b"),
    );
  });
});

describe("planRecovery - creating", () => {
  it("缺 worktree 且分支不存在时补建", () => {
    const manifest = manifestOf();
    const plan = planRecovery(manifest, withObs({ root: obs(), __session__: obs() }), "/a/session.jsonl");
    assert.equal(plan.steps[0].kind, "create-worktree");
  });

  it("已登记且目录存在时跳过", () => {
    const manifest = manifestOf();
    const plan = planRecovery(
      manifest,
      withObs({ root: obs({ registered: true, dirExists: true }), __session__: obs() }),
      "/a",
    );
    assert.ok(!plan.steps.some((step) => step.kind === "create-worktree"));
  });

  it("登记与目录矛盾时报 blocked", () => {
    const manifest = manifestOf();
    const plan = planRecovery(
      manifest,
      withObs({ root: obs({ registered: true, dirExists: false }), __session__: obs() }),
      "/a",
    );
    assert.equal(plan.steps[0].kind, "blocked");
    assert.match((plan.steps[0] as { reason: string }).reason, /矛盾/);
  });

  it("目录存在但未登记时报 blocked", () => {
    const manifest = manifestOf();
    const plan = planRecovery(
      manifest,
      withObs({ root: obs({ registered: false, dirExists: true }), __session__: obs() }),
      "/a",
    );
    assert.equal(plan.steps[0].kind, "blocked");
  });

  it("分支已存在但 worktree 缺失时报 blocked", () => {
    const manifest = manifestOf();
    const plan = planRecovery(
      manifest,
      withObs({ root: obs({ branchExists: true }), __session__: obs() }),
      "/a",
    );
    assert.equal(plan.steps[0].kind, "blocked");
    assert.match((plan.steps[0] as { reason: string }).reason, /无法判断是否可复用/);
  });

  it("worktree 齐全且有会话时转 ready", () => {
    const manifest = manifestOf({ sessionFile: "/a/session.jsonl" });
    const plan = planRecovery(
      manifest,
      withObs({ root: obs({ registered: true, dirExists: true }), __session__: obs({ sessionFileExists: true }) }),
      "/a",
    );
    assert.equal(plan.steps.at(-1)?.kind, "finish-creating");
  });

  it("清单有会话文件但文件缺失时报 blocked", () => {
    const manifest = manifestOf({ sessionFile: "/a/session.jsonl" });
    const plan = planRecovery(
      manifest,
      withObs({ root: obs({ registered: true, dirExists: true }), __session__: obs() }),
      "/a",
    );
    assert.equal(plan.steps.at(-1)?.kind, "blocked");
  });

  it("worktree 齐全但无会话时给出 wait", () => {
    const manifest = manifestOf();
    const plan = planRecovery(
      manifest,
      withObs({ root: obs({ registered: true, dirExists: true }), __session__: obs() }),
      "/a",
    );
    assert.equal(plan.steps.at(-1)?.kind, "wait");
  });
});

describe("planRecovery - removing", () => {
  it("干净 worktree 逐个回收，最后归档", () => {
    const manifest = manifestOf({
      phase: "removing",
      sessionFile: "/a/session.jsonl",
      operation: { kind: "abandon", keepBranches: false, tips: {} },
    });
    const plan = planRecovery(
      manifest,
      withObs({
        root: obs({ registered: true, dirExists: true, dirty: false }),
        __session__: obs({ sessionFileExists: true }),
      }),
      "/arch/session.jsonl",
    );
    const kinds = plan.steps.map((step) => step.kind);
    assert.deepEqual(kinds, ["remove-worktree", "archive"]);
  });

  it("有脏文件时报 blocked 且不继续", () => {
    const manifest = manifestOf({
      phase: "removing",
      sessionFile: "/a/session.jsonl",
      operation: { kind: "abandon", keepBranches: false, tips: {} },
    });
    const plan = planRecovery(
      manifest,
      withObs({
        root: obs({ registered: true, dirExists: true, dirty: true }),
        __session__: obs({ sessionFileExists: true }),
      }),
      "/arch",
    );
    assert.equal(plan.steps[0].kind, "blocked");
    assert.match((plan.steps[0] as { reason: string }).reason, /未提交/);
  });

  it("worktree 已不存在时跳过，直接归档", () => {
    const manifest = manifestOf({
      phase: "removing",
      sessionFile: "/a/session.jsonl",
      operation: { kind: "abandon", keepBranches: false, tips: {} },
    });
    const plan = planRecovery(
      manifest,
      withObs({ root: obs(), __session__: obs({ sessionFileExists: true }) }),
      "/arch",
    );
    assert.deepEqual(plan.steps.map((step) => step.kind), ["archive"]);
  });

  it("会话文件已不存在时报 blocked", () => {
    const manifest = manifestOf({
      phase: "removing",
      sessionFile: "/a/missing.jsonl",
      operation: { kind: "abandon", keepBranches: false, tips: {} },
    });
    const plan = planRecovery(
      manifest,
      withObs({ root: obs(), __session__: obs() }),
      "/arch",
    );
    assert.equal(plan.steps[0].kind, "blocked");
  });

  it("无会话文件时直接 finish-removing", () => {
    const manifest = manifestOf({
      phase: "removing",
      operation: { kind: "abandon", keepBranches: true, tips: {} },
    });
    const plan = planRecovery(manifest, withObs({ root: obs(), __session__: obs() }), "/arch");
    assert.deepEqual(plan.steps.map((step) => step.kind), ["finish-removing"]);
  });
});

describe("planRecovery - 其它阶段", () => {
  it("archived 给 wait", () => {
    const manifest = manifestOf({ phase: "archived", operation: null });
    const plan = planRecovery(manifest, withObs({}), "/a");
    assert.equal(plan.steps[0].kind, "wait");
  });

  it("ready 无意图给 wait", () => {
    const manifest = manifestOf({ phase: "ready" });
    const plan = planRecovery(manifest, withObs({ root: obs({ registered: true, dirExists: true }) }), "/a");
    assert.equal(plan.steps[0].kind, "wait");
  });

  it("ready 有意图时报 blocked（本版不自动续做）", () => {
    const manifest = manifestOf({
      phase: "ready",
      operation: { kind: "remove-repo", repoId: "x" },
    });
    const plan = planRecovery(manifest, withObs({ root: obs() }), "/a");
    assert.equal(plan.steps[0].kind, "blocked");
  });
});

describe("loadForRecovery", () => {
  it("完整 id 直接命中", () => {
    const manifest = manifestOf({ phase: "creating" });
    saveManifest(manifestFileFor(agentDir, ID), manifest);
    assert.equal(loadForRecovery(agentDir, ID)?.id, ID);
  });

  it("唯一前缀能解析出来", () => {
    const manifest = manifestOf({ phase: "creating" });
    saveManifest(manifestFileFor(agentDir, ID), manifest);
    assert.equal(loadForRecovery(agentDir, ID.slice(0, 8))?.id, ID);
  });

  it("前缀不唯一时返回 undefined", () => {
    saveManifest(manifestFileFor(agentDir, ID), manifestOf({ phase: "creating" }));
    const other = manifestOf({ id: `${ID.slice(0, 8)}zzz`, phase: "creating" });
    saveManifest(manifestFileFor(agentDir, other.id), other);
    assert.equal(loadForRecovery(agentDir, ID.slice(0, 8)), undefined);
  });

  it("目录不存在时返回 undefined", () => {
    assert.equal(loadForRecovery(join(dir, "no-such-agent"), "x"), undefined);
  });
});

describe("observe", () => {
  it("读到真实 worktree 与分支状态", async () => {
    const repo = await fixture.repo("rec-observe");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "rec-observe-wt");
    await git(nodeExec, repo, ["worktree", "add", "--no-track", "-b", "pi/ws/r", wt, base]);
    writeFileSync(join(wt, "dirty.txt"), "d\n");

    const manifest = parseManifest({
      version: 1,
      id: ID,
      projectId: "t",
      label: "x",
      phase: "ready",
      workspaceRoot: wt,
      sourceRoot: repo,
      sessionFile: null,
      operation: null,
      repositories: [
        {
          id: "root",
          source: repo,
          path: ".",
          baseCommit: base,
          integrationRef: null,
          branch: "pi/ws/r",
        },
      ],
    });

    const observations = await observe(nodeExec, manifest);
    const root = observations.get("root");
    assert.equal(root?.registered, true);
    assert.equal(root?.dirExists, true);
    assert.equal(root?.branchExists, true);
    assert.equal(root?.dirty, true);

    await git(nodeExec, repo, ["worktree", "remove", "--force", wt]);
    await git(nodeExec, repo, ["branch", "-D", "pi/ws/r"]);
  });
});

describe("recoverWorkspace", () => {
  it("creating 阶段补齐缺失 worktree 并转 ready", async () => {
    const repo = await fixture.repo("rec-create");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "rec-create-ws");
    const sessionFile = join(dir, "session.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: ID }));

    const manifest = parseManifest({
      version: 1,
      id: ID,
      projectId: "t",
      label: "x",
      phase: "creating",
      workspaceRoot: wt,
      sourceRoot: repo,
      sessionFile,
      operation: null,
      repositories: [
        { id: "root", source: repo, path: ".", baseCommit: base, integrationRef: null, branch: "pi/ws/rec" },
      ],
    });
    saveManifest(manifestFileFor(agentDir, ID), manifest);

    const outcome = await recoverWorkspace(
      {
        exec: nodeExec,
        agentDir,
        addWorktree: async (repository, targetPath) => {
          await git(nodeExec, repository.source, [
            "worktree",
            "add",
            "--no-track",
            "-b",
            repository.branch,
            targetPath,
            repository.baseCommit,
          ]);
        },
      },
      manifest,
    );

    assert.equal(outcome.blocked, undefined);
    assert.equal(outcome.manifest.phase, "ready");
    const reloaded = loadManifest(manifestFileFor(agentDir, ID));
    assert.equal(reloaded?.phase, "ready");

    await git(nodeExec, repo, ["worktree", "remove", "--force", wt]);
    await git(nodeExec, repo, ["branch", "-D", "pi/ws/rec"]);
  });

  it("遇到 blocked 时停止并保留现场", async () => {
    const repo = await fixture.repo("rec-blocked");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "rec-blocked-ws");
    // 目录存在但未登记为 worktree → 矛盾
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "junk.txt"), "x");

    const manifest = parseManifest({
      version: 1,
      id: ID,
      projectId: "t",
      label: "x",
      phase: "creating",
      workspaceRoot: wt,
      sourceRoot: repo,
      sessionFile: null,
      operation: null,
      repositories: [
        { id: "root", source: repo, path: ".", baseCommit: base, integrationRef: null, branch: "pi/ws/blk" },
      ],
    });

    const outcome = await recoverWorkspace(
      { exec: nodeExec, agentDir, addWorktree: async () => assert.fail("不应建树") },
      manifest,
    );
    assert.ok(outcome.blocked);
    assert.match(outcome.blocked, /矛盾/);
    assert.equal(outcome.performed.length, 0);

    rmSync(wt, { recursive: true, force: true });
  });

  it("幂等：重复执行同一 creating 清单不会再建一次", async () => {
    const repo = await fixture.repo("rec-idempotent");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "rec-idem-ws");
    const sessionFile = join(dir, "s2.jsonl");
    writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: ID }));

    const manifest = parseManifest({
      version: 1,
      id: ID,
      projectId: "t",
      label: "x",
      phase: "creating",
      workspaceRoot: wt,
      sourceRoot: repo,
      sessionFile,
      operation: null,
      repositories: [
        { id: "root", source: repo, path: ".", baseCommit: base, integrationRef: null, branch: "pi/ws/idem" },
      ],
    });
    saveManifest(manifestFileFor(agentDir, ID), manifest);

    let created = 0;
    const addWorktree = async (repository: { source: string; branch: string; baseCommit: string }, targetPath: string) => {
      created += 1;
      await git(nodeExec, repository.source, [
        "worktree",
        "add",
        "--no-track",
        "-b",
        repository.branch,
        targetPath,
        repository.baseCommit,
      ]);
    };

    const first = await recoverWorkspace({ exec: nodeExec, agentDir, addWorktree }, manifest);
    assert.equal(created, 1);
    const second = await recoverWorkspace({ exec: nodeExec, agentDir, addWorktree }, first.manifest);
    assert.equal(created, 1, "第二次不应再建树");
    assert.equal(second.manifest.phase, "ready");

    await git(nodeExec, repo, ["worktree", "remove", "--force", wt]);
    await git(nodeExec, repo, ["branch", "-D", "pi/ws/idem"]);
  });
});
