import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";

import { CreateError, branchNameFor, createWorkspace, preflight } from "../src/commands/create.ts";
import { makeWorkspaceConfig, type RepoConfig, type WorkspaceConfig } from "../src/core/config.ts";
import { resolveRepositories } from "../src/core/discover.ts";
import { loadManifest } from "../src/core/manifest.ts";
import { resolveRef } from "../src/core/git.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

let fixture: Fixture;
const cleanups: Array<() => void> = [];

before(() => {
  fixture = createFixture();
});

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

after(() => {
  fixture.cleanup();
});

function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-workspace-create-agent-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * 建一个 sourceRoot，并在它下面按相对路径创建子仓库。
 * 子仓库必须真的在 sourceRoot 内部，否则根 worktree 看不到它们。
 */
async function projectWith(entries: Array<{ id: string; path: string; extra?: Record<string, unknown> }>): Promise<{
  config: WorkspaceConfig;
  sourceRoot: string;
  repositories: RepoConfig[];
}> {
  const rootEntry = entries.find((entry) => entry.path === ".");
  const sourceRoot = await fixture.repo(rootEntry?.id ?? "root", {
    gitignore: [".pi/"],
  });

  for (const entry of entries) {
    if (entry.path === ".") {
      continue;
    }
    const childDir = join(sourceRoot, ...entry.path.split("/"));
    mkdirSync(childDir, { recursive: true });
    await git(nodeExec, childDir, ["init", "-q", "-b", "main"]);
    await git(nodeExec, childDir, ["config", "user.email", "t@e.com"]);
    await git(nodeExec, childDir, ["config", "user.name", "t"]);
    writeFileSync(join(childDir, "c.txt"), "c\n");
    await git(nodeExec, childDir, ["add", "-A"]);
    await git(nodeExec, childDir, ["commit", "-qm", "child"]);
  }

  const entriesMapped = entries.map((entry) => ({
    id: entry.id,
    path: entry.path,
    ...entry.extra,
  }));
  const config = makeWorkspaceConfig({
    projectRoot: sourceRoot,
    defaults: { baseRef: "HEAD" },
    repositories: entriesMapped,
  });
  const discovered = entries
    .filter((entry) => entry.path !== ".")
    .map((entry) => ({ id: entry.id, path: entry.path }));
  // 走同一套合成逻辑：根仓库由 resolveRepositories 自动补上
  const repositories = await resolveRepositories(nodeExec, config, { discovered });
  return { config, sourceRoot, repositories };
}

/**
 * 模拟 Pi 的会话创建：session 文件落在独立目录，不在工作区里。
 * 放进工作区会让根 worktree 出现未跟踪文件。
 */
function sessionStub(calls: string[]) {
  const base = mkdtempSync(join(tmpdir(), "pi-workspace-sessions-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  return async (workspaceRoot: string, sessionId: string) => {
    calls.push(`${sessionId}@${workspaceRoot}`);
    const file = join(base, `${sessionId}.jsonl`);
    writeFileSync(
      file,
      JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: workspaceRoot }),
    );
    return { sessionFile: file };
  };
}

describe("branchNameFor", () => {
  it("以 pi/ws/ 为前缀", () => {
    assert.equal(branchNameFor("abc"), "pi/ws/abc");
  });
});

describe("preflight", () => {
  it("目标目录已存在时拒绝", async () => {
    const { config, repositories, sourceRoot } = await projectWith([
      { id: "root", path: "." },
      { id: "child", path: "child" },
    ]);
    mkdirSync(join(sourceRoot, ".pi", "workspaces", "dup"), { recursive: true });
    await assert.rejects(
      () => preflight({ exec: nodeExec, agentDir: agentDir(), allocateSession: sessionStub([]) }, {
        config,
        repositories,
        label: "x",
        newSessionId: "dup",
      }),
      (error: unknown) => error instanceof CreateError && error.code === "CREATE_TARGET_EXISTS",
    );
  });

  it("集成分支不存在时降为未配置并告警，不阻断创建", async () => {
    // 子仓库只有 main，没有 dev
    const { config, repositories } = await projectWith([
      { id: "root", path: "." },
      { id: "child", path: "child", extra: { integrationRef: "dev" } },
    ]);
    const warnings: string[] = [];
    const manifest = await createWorkspace(
      {
        exec: nodeExec,
        agentDir: agentDir(),
        allocateSession: sessionStub([]),
        warn: (line) => warnings.push(line),
      },
      { config, repositories, label: "x", newSessionId: "no-dev-branch" },
    );

    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /没有分支 dev/);
    assert.equal(manifest.phase, "ready");
    const child = manifest.repositories.find((repo) => repo.id === "child");
    assert.equal(child?.integrationRef, null, "应降为未配置，而不是保留无法解析的 ref");
  });

  it("根仓库未忽略 .pi 时拒绝", async () => {
    // 根仓库没有 .pi/ 忽略规则
    const bare = await fixture.repo("root-no-ignore");
    const config = makeWorkspaceConfig({
      projectRoot: bare,
      defaults: { baseRef: "HEAD" },
      repositories: [{ id: "root", path: "." }],
    });
    const repositories = await resolveRepositories(nodeExec, config, { discovered: [] });
    await assert.rejects(
      () =>
        preflight({ exec: nodeExec, agentDir: agentDir(), allocateSession: sessionStub([]) }, {
          config,
          repositories,
          label: "x",
          newSessionId: "noignore",
        }),
      (error: unknown) =>
        error instanceof CreateError && error.code === "CREATE_GITIGNORE_NOT_IGNORING",
    );
  });

  it("非仓库目录被拒绝", async () => {
    const { sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    mkdirSync(join(sourceRoot, "plain"), { recursive: true });
    const config = makeWorkspaceConfig({
      projectRoot: sourceRoot,
      defaults: { baseRef: "HEAD" },
      repositories: [
        { id: "root", path: "." },
        { id: "plain", path: "plain" },
      ],
    });
    const repositories = await resolveRepositories(nodeExec, config, { discovered: [{ id: "plain", path: "plain" }] });
    await assert.rejects(
      () =>
        preflight({ exec: nodeExec, agentDir: agentDir(), allocateSession: sessionStub([]) }, {
          config,
          repositories,
          label: "x",
          newSessionId: "badrepo",
        }),
      (error: unknown) => error instanceof CreateError && error.code === "CREATE_NOT_REPO",
    );
  });

  it("分支已存在时拒绝", async () => {
    const { config, repositories, sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    await git(nodeExec, sourceRoot, ["branch", "pi/ws/taken"]);
    await assert.rejects(
      () =>
        preflight({ exec: nodeExec, agentDir: agentDir(), allocateSession: sessionStub([]) }, {
          config,
          repositories,
          label: "x",
          newSessionId: "taken",
        }),
      (error: unknown) => error instanceof CreateError && error.code === "CREATE_BRANCH_EXISTS",
    );
  });
  it("baseRef 无法解析时拒绝", async () => {
    const { sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    const config = makeWorkspaceConfig({
      projectRoot: sourceRoot,
      defaults: { baseRef: "HEAD" },
      repositories: [{ id: "root", path: ".", baseRef: "no-such-ref" }],
    });
    const repositories = await resolveRepositories(nodeExec, config, { discovered: [] });
    await assert.rejects(
      () =>
        preflight({ exec: nodeExec, agentDir: agentDir(), allocateSession: sessionStub([]) }, {
          config,
          repositories,
          label: "x",
          newSessionId: "badref",
        }),
      (error: unknown) => error instanceof CreateError && error.code === "CREATE_REF_NOT_FOUND",
    );
  });

  it("根仓库已跟踪子仓库路径时拒绝", async () => {
    const sourceRoot = await fixture.repo("root-tracks", { nested: ["child"], gitignore: [".pi/"] });
    const childDir = join(sourceRoot, "child");
    await git(nodeExec, childDir, ["init", "-q", "-b", "main"]);
    await git(nodeExec, childDir, ["config", "user.email", "t@e.com"]);
    await git(nodeExec, childDir, ["config", "user.name", "t"]);
    writeFileSync(join(childDir, "c.txt"), "c\n");
    await git(nodeExec, childDir, ["add", "-A"]);
    await git(nodeExec, childDir, ["commit", "-qm", "c"]);

    const config = makeWorkspaceConfig({
      projectRoot: sourceRoot,
      defaults: { baseRef: "HEAD" },
      repositories: [
        { id: "root", path: "." },
        { id: "child", path: "child" },
      ],
    });
    const repositories = await resolveRepositories(nodeExec, config, { discovered: [{ id: "child", path: "child" }] });
    await assert.rejects(
      () =>
        preflight({ exec: nodeExec, agentDir: agentDir(), allocateSession: sessionStub([]) }, {
          config,
          repositories,
          label: "x",
          newSessionId: "tracked",
        }),
      (error: unknown) => error instanceof CreateError && error.code === "CREATE_ROOT_TRACKS_SUBREPO",
    );
  });

  it("预检不通过时不留下任何 worktree", async () => {
    const { config, repositories, sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    await git(nodeExec, sourceRoot, ["branch", "pi/ws/taken2"]);
    const before = await git(nodeExec, sourceRoot, ["worktree", "list", "--porcelain"]);
    await assert.rejects(() =>
      preflight({ exec: nodeExec, agentDir: agentDir(), allocateSession: sessionStub([]) }, {
        config,
        repositories,
        label: "x",
        newSessionId: "taken2",
      }),
    );
    const after = await git(nodeExec, sourceRoot, ["worktree", "list", "--porcelain"]);
    assert.equal(after, before);
  });
});

describe("createWorkspace", () => {
  it("会话文件落在工作区内时拒绝并将清单退回 creating", async () => {
    const { config, repositories, sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    const dir = agentDir();
    await assert.rejects(
      () =>
        createWorkspace(
          {
            exec: nodeExec,
            agentDir: dir,
            allocateSession: async (workspaceRoot: string, sessionId: string) => {
              const file = join(workspaceRoot, `${sessionId}.jsonl`);
              writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: sessionId }));
              return { sessionFile: file };
            },
          },
          { config, repositories, label: "错位", newSessionId: "insidews" },
        ),
      (error: unknown) =>
        error instanceof CreateError &&
        error.code === "CREATE_SESSION_FAILED" &&
        /不能放在工作区内/.test(error.message),
    );
    const saved = loadManifest(join(dir, "workspace-manager", "workspaces", "insidews.json"));
    assert.equal(saved?.phase, "creating");
    assert.equal(saved?.sessionFile, null);

    await git(nodeExec, sourceRoot, ["worktree", "remove", "--force", saved?.workspaceRoot ?? ""]);
    await git(nodeExec, sourceRoot, ["branch", "-D", "pi/ws/insidews"]);
  });
  it("单仓库：建 worktree、写 ready 清单、调用 createSession", async () => {
    const { config, repositories, sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    const dir = agentDir();
    const calls: string[] = [];
    const manifest = await createWorkspace(
      { exec: nodeExec, agentDir: dir, allocateSession: sessionStub(calls) },
      { config, repositories, label: "单仓库", newSessionId: "single" },
    );

    assert.equal(manifest.phase, "ready");
    assert.match(manifest.sessionFile ?? "", /single\.jsonl$/);
    assert.equal(calls.length, 1);
    assert.ok(existsSync(manifest.workspaceRoot));

    const loaded = loadManifest(join(dir, "workspace-manager", "workspaces", "single.json"));
    assert.equal(loaded?.phase, "ready");

    const worktrees = await git(nodeExec, sourceRoot, ["worktree", "list", "--porcelain"]);
    assert.match(worktrees, /pi\/ws\/single/);

    await git(nodeExec, sourceRoot, ["worktree", "remove", "--force", manifest.workspaceRoot]);
    await git(nodeExec, sourceRoot, ["branch", "-D", "pi/ws/single"]);
  });

  it("根 worktree 的 status 不含子仓库目录", async () => {
    const { config, repositories, sourceRoot } = await projectWith([
      { id: "root", path: "." },
      { id: "child", path: "child" },
    ]);
    // 让根的 .gitignore 忽略 .pi/，然后建子仓库到 source 里
    const childDir = join(sourceRoot, "child");

    const dir = agentDir();
    const manifest = await createWorkspace(
      { exec: nodeExec, agentDir: dir, allocateSession: sessionStub([]) },
      { config, repositories, label: "多仓库", newSessionId: "multi" },
    );

    const rootWorktree = manifest.workspaceRoot;
    const status = await nodeExec("git", ["status", "--porcelain"], { cwd: rootWorktree });
    assert.equal(status.code, 0);
    assert.equal(status.stdout.trim(), "", `根 worktree 应为干净：${status.stdout}`);

    // 清理
    for (const repo of repositories) {
      const repoPath = repo.path;
      const source = repoPath === "." ? sourceRoot : join(sourceRoot, repoPath);
      const path = repoPath === "." ? rootWorktree : join(rootWorktree, repoPath);
      await git(nodeExec, source, ["worktree", "remove", "--force", path]);
      await git(nodeExec, source, ["branch", "-D", "pi/ws/multi"]);
    }
  });

  it("createSession 失败时清单停在 creating 并保留工作树", async () => {
    const { config, repositories, sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    const dir = agentDir();
    await assert.rejects(
      () =>
        createWorkspace(
          {
            exec: nodeExec,
            agentDir: dir,
            allocateSession: async () => {
              throw new Error("session boom");
            },
          },
          { config, repositories, label: "失败", newSessionId: "failcase" },
        ),
      (error: unknown) => error instanceof CreateError && error.code === "CREATE_SESSION_FAILED",
    );
    const loaded = loadManifest(join(dir, "workspace-manager", "workspaces", "failcase.json"));
    assert.equal(loaded?.phase, "creating");
    assert.equal(loaded?.sessionFile, null);

    const wsRoot = loaded?.workspaceRoot ?? "";
    await git(nodeExec, sourceRoot, ["worktree", "remove", "--force", wsRoot]);
    await git(nodeExec, sourceRoot, ["branch", "-D", "pi/ws/failcase"]);
  });

  it("未确认启用 worktreeConfig 时中止", async () => {
    const { config, repositories, sourceRoot } = await projectWith([{ id: "root", path: "." }]);
    await assert.rejects(
      () =>
        createWorkspace(
          {
            exec: nodeExec,
            agentDir: agentDir(),
            allocateSession: sessionStub([]),
            confirmWorktreeConfig: async () => false,
          },
          { config, repositories, label: "拒绝", newSessionId: "declined" },
        ),
      (error: unknown) =>
        error instanceof CreateError && error.code === "CREATE_WORKTREE_CONFIG_DECLINED",
    );
  });
});

void resolveRef;
void readFileSync;
