import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";

import { RepoError, addRepo, removeRepo, repoPathFor } from "../src/commands/repo.ts";
import { buildFinishReport, formatFinishReport } from "../src/commands/finish.ts";
import { makeWorkspaceConfig, type WorkspaceConfig } from "../src/core/config.ts";
import { manifestFileFor, parseManifest, saveManifest, type ManifestRepository, type WorkspaceManifest } from "../src/core/manifest.ts";
import { resolveRef } from "../src/core/git.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

const cleanups: Array<() => void> = [];
let fixture: Fixture;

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

const ID = "01a2401a-8107-7530-9c3e-6710d8917e08";

interface Env {
  workspaceRoot: string;
  sourceRoot: string;
  manifest: WorkspaceManifest;
  config: WorkspaceConfig;
  dir: string;
}

/**
 * 建一个「根仓库 + child 子仓库」的 source，并把根的 worktree 建好（模拟 create 完成）。
 */
async function makeEnv(options?: { withChild?: boolean }): Promise<Env> {
  const withChild = options?.withChild ?? false;
  const sourceRoot = await fixture.repo("repo-env", { gitignore: [".pi/"] });
  const childDir = join(sourceRoot, "child");
  mkdirSync(childDir, { recursive: true });
  await git(nodeExec, childDir, ["init", "-q", "-b", "main"]);
  await git(nodeExec, childDir, ["config", "user.email", "t@e.com"]);
  await git(nodeExec, childDir, ["config", "user.name", "t"]);
  writeFileSync(join(childDir, "c.txt"), "c\n");
  await git(nodeExec, childDir, ["add", "-A"]);
  await git(nodeExec, childDir, ["commit", "-qm", "child"]);
  await git(nodeExec, childDir, ["branch", "dev"]);

  const dir = join(fixture.root, `agent-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(dir, "workspace-manager", "workspaces"), { recursive: true });
  cleanups.push(() => void 0);

  const config = makeWorkspaceConfig({
    projectRoot: sourceRoot,
    defaults: { baseRef: "HEAD" },
    repositories: [
      { id: "root", path: "." },
      { id: "child", path: "child", integrationRef: "dev" },
    ],
  });

  const rootBase = await resolveRef(nodeExec, sourceRoot, "HEAD");
  const childBase = await resolveRef(nodeExec, childDir, "HEAD");
  const workspaceRoot = join(sourceRoot, ".pi", "workspaces", ID);
  await git(nodeExec, sourceRoot, [
    "worktree",
    "add",
    "--no-track",
    "-b",
    `pi/ws/${ID}`,
    workspaceRoot,
    rootBase,
  ]);
  const repositories: ManifestRepository[] = [
    {
      id: "root",
      source: sourceRoot,
      path: ".",
      baseCommit: rootBase,
      integrationRef: null,
      branch: `pi/ws/${ID}`,
    },
  ];
  if (withChild) {
    await git(nodeExec, childDir, [
      "worktree",
      "add",
      "--no-track",
      "-b",
      `pi/ws/${ID}`,
      join(workspaceRoot, "child"),
      childBase,
    ]);
    repositories.push({
      id: "child",
      source: childDir,
      path: "child",
      baseCommit: childBase,
      integrationRef: "dev",
      branch: `pi/ws/${ID}`,
    });
  }

  const manifest = parseManifest({
    version: 1,
    id: ID,
    projectId: "p",
    label: "增删仓库",
    phase: "ready",
    workspaceRoot,
    sourceRoot,
    sessionFile: join(dir, "s.jsonl"),
    operation: null,
    repositories,
  });
  saveManifest(manifestFileFor(dir, ID), manifest);

  // 跟真实 create 一致：根 worktree 用 worktree 级 excludesFile 隐藏子仓库目录，
  // 否则根的 status 会多出 ?? child/，脏树检查会把干净环境误报成脏。
  await git(nodeExec, sourceRoot, ["config", "--local", "extensions.worktreeConfig", "true"]);
  const ignoreFile = join(dir, "workspace-manager", "ignore", `${ID}.gitignore`);
  mkdirSync(join(dir, "workspace-manager", "ignore"), { recursive: true });
  writeFileSync(ignoreFile, "child/\n");
  await git(nodeExec, workspaceRoot, ["config", "--worktree", "core.excludesFile", ignoreFile]);

  return { workspaceRoot, sourceRoot, manifest, config, dir };
}

/** 从测试配置里取出单个仓库的合成结果（等价于 resolveRepositories 的输出项）。 */
function repoOf(env: Env, id: string) {
  const project = env.config;
  const found = project.repositories.find((entry) => entry.id === id);
  if (!found) throw new Error(`测试配置里没有仓库 ${id}`);
  return {
    id: found.id,
    path: found.path ?? found.id,
    baseRef: found.baseRef ?? project.defaults.baseRef,
    integrationRef:
      found.integrationRef !== undefined ? found.integrationRef : project.defaults.integrationRef,
  };
}

describe("repoPathFor", () => {
  it("root 返回工作区根", async () => {
    const env = await makeEnv();
    assert.equal(repoPathFor(env.manifest, env.manifest.repositories[0]), env.workspaceRoot);
  });
});

describe("addRepo", () => {
  it("加入子仓库后清单与忽略文件都更新", async () => {
    const env = await makeEnv();
    const outcome = await addRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, repoOf(env, "child"));

    assert.equal(outcome.manifest.repositories.length, 2);
    assert.equal(outcome.manifest.operation, null);
    assert.ok(existsSync(outcome.targetPath));

    const worktrees = await git(nodeExec, env.sourceRoot, ["worktree", "list", "--porcelain"]);
    assert.match(worktrees, /pi\/ws\//);

    // 根 worktree 的 status 不应出现 child
    const status = await nodeExec("git", ["status", "--porcelain"], { cwd: env.workspaceRoot });
    assert.equal(status.stdout.trim(), "", `根应保持干净：${status.stdout}`);
  });

  it("已存在的仓库报 REPO_ALREADY_PRESENT", async () => {
    const env = await makeEnv({ withChild: true });
    await assert.rejects(
      () => addRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, repoOf(env, "child")),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_ALREADY_PRESENT",
    );
  });

  it("根仓库不能通过 add-repo 加入", async () => {
    const env = await makeEnv({ withChild: true });
    // 移除 child 后只剩根仓库，此时再加根仓库应被拒
    const outcome = await removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "child");
    await assert.rejects(
      () => addRepo({ exec: nodeExec, agentDir: env.dir }, outcome.manifest, repoOf(env, "root")),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_ROOT_NOT_REMOVABLE",
    );
  });

  it("非 ready 阶段拒绝", async () => {
    const env = await makeEnv();
    const creating = parseManifest({ ...env.manifest, phase: "creating", sessionFile: null });
    await assert.rejects(
      () => addRepo({ exec: nodeExec, agentDir: env.dir }, creating, repoOf(env, "child")),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_PHASE_INVALID",
    );
  });

  it("目标路径已存在时报 REPO_PATH_OCCUPIED", async () => {
    const env = await makeEnv();
    mkdirSync(join(env.workspaceRoot, "child"), { recursive: true });
    writeFileSync(join(env.workspaceRoot, "child", "x.txt"), "x");
    await assert.rejects(
      () => addRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, repoOf(env, "child")),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_PATH_OCCUPIED",
    );
  });
});

describe("removeRepo", () => {
  it("干净的已并入仓库可以移除，分支保留", async () => {
    const env = await makeEnv({ withChild: true });
    const outcome = await removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "child");

    assert.equal(outcome.manifest.repositories.length, 1);
    assert.equal(outcome.branchKept, `pi/ws/${ID}`);
    assert.equal(existsSync(outcome.targetPath), false);

    const branches = await git(nodeExec, join(env.sourceRoot, "child"), ["branch", "--list"]);
    assert.match(branches, new RegExp(`pi/ws/${ID}`), "分支应保留");
  });

  it("根仓库不可移除", async () => {
    const env = await makeEnv();
    await assert.rejects(
      () => removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "root"),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_ROOT_NOT_REMOVABLE",
    );
  });

  it("不存在的仓库报 REPO_NOT_PRESENT", async () => {
    const env = await makeEnv();
    await assert.rejects(
      () => removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "child"),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_NOT_PRESENT",
    );
  });

  it("有未跟踪文件时拒绝", async () => {
    const env = await makeEnv({ withChild: true });
    writeFileSync(join(env.workspaceRoot, "child", "new.txt"), "x");
    await assert.rejects(
      () => removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "child"),
      (error: unknown) =>
        error instanceof RepoError && error.code === "REPO_DIRTY" && /未跟踪/.test(error.message),
    );
  });

  it("只有被忽略文件时同样拒绝", async () => {
    const env = await makeEnv({ withChild: true });
    // child 仓库没有 .gitignore，加一个
    const childWorktree = join(env.workspaceRoot, "child");
    writeFileSync(join(childWorktree, ".gitignore"), "target/\n");
    mkdirSync(join(childWorktree, "target"), { recursive: true });
    writeFileSync(join(childWorktree, "target", "keep.txt"), "keep\n");
    await git(nodeExec, childWorktree, ["add", ".gitignore"]);
    await git(nodeExec, childWorktree, ["commit", "-qm", "add ignore"]);
    // 现在 target/ 被忽略，status 看不到，但 remove 会删
    await assert.rejects(
      () => removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "child"),
      (error: unknown) =>
        error instanceof RepoError && error.code === "REPO_DIRTY" && /被忽略/.test(error.message),
    );
  });

  it("有新提交且未并入目标时拒绝", async () => {
    const env = await makeEnv({ withChild: true });
    const childWorktree = join(env.workspaceRoot, "child");
    writeFileSync(join(childWorktree, "work.txt"), "w\n");
    await git(nodeExec, childWorktree, ["add", "-A"]);
    await git(nodeExec, childWorktree, ["commit", "-qm", "work"]);

    await assert.rejects(
      () => removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "child"),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_BRANCH_UNMERGED",
    );
  });

  it("有新提交但已并入目标时允许移除", async () => {
    const env = await makeEnv({ withChild: true });
    const childWorktree = join(env.workspaceRoot, "child");
    const childSource = join(env.sourceRoot, "child");
    writeFileSync(join(childWorktree, "work.txt"), "w\n");
    await git(nodeExec, childWorktree, ["add", "-A"]);
    await git(nodeExec, childWorktree, ["commit", "-qm", "work"]);
    // 把分支并入 dev
    await git(nodeExec, childSource, ["checkout", "-q", "dev"]);
    await git(nodeExec, childSource, ["merge", "--no-ff", "-m", "merge", `pi/ws/${ID}`]);
    await git(nodeExec, childSource, ["checkout", "-q", "main"]);

    const outcome = await removeRepo({ exec: nodeExec, agentDir: env.dir }, env.manifest, "child");
    assert.equal(outcome.manifest.repositories.length, 1);
  });

  it("无 integrationRef 且有新提交时拒绝", async () => {
    const env = await makeEnv({ withChild: true });
    const childWorktree = join(env.workspaceRoot, "child");
    writeFileSync(join(childWorktree, "work.txt"), "w\n");
    await git(nodeExec, childWorktree, ["add", "-A"]);
    await git(nodeExec, childWorktree, ["commit", "-qm", "work"]);

    const noRef = parseManifest({
      ...env.manifest,
      repositories: env.manifest.repositories.map((repo) =>
        repo.id === "child" ? { ...repo, integrationRef: null } : repo,
      ),
    });
    await assert.rejects(
      () => removeRepo({ exec: nodeExec, agentDir: env.dir }, noRef, "child"),
      (error: unknown) => error instanceof RepoError && error.code === "REPO_BRANCH_UNMERGED",
    );
  });
});

describe("finish", () => {
  it("干净工作区报告 clean", async () => {
    const env = await makeEnv({ withChild: true });
    const report = await buildFinishReport(nodeExec, env.manifest);
    const detail = report.repositories
      .map((repo) => `${repo.id}: clean=${repo.dirty.clean} ahead=${repo.ahead} problems=${repo.problems.join("/")} M=${repo.dirty.modified.join(",")} ?=${repo.dirty.untracked.join(",")} !=${repo.dirty.ignored.join(",")}`)
      .join(" | ");
    assert.equal(report.clean, true, detail);
    const text = formatFinishReport(report).join("\n");
    assert.match(text, /无新提交/);
    assert.match(text, /工作树 干净/);
    assert.match(text, /不提交、不合并、不推送/);
  });

  it("有新提交时报告 ahead 与 diffStat", async () => {
    const env = await makeEnv({ withChild: true });
    const childWorktree = join(env.workspaceRoot, "child");
    writeFileSync(join(childWorktree, "work.txt"), "w\n");
    await git(nodeExec, childWorktree, ["add", "-A"]);
    await git(nodeExec, childWorktree, ["commit", "-qm", "work"]);

    const report = await buildFinishReport(nodeExec, env.manifest);
    const child = report.repositories.find((repo) => repo.id === "child");
    assert.equal(child?.ahead, 1);
    assert.equal(child?.merged, false);
    assert.match(child?.diffStat ?? "", /work\.txt/);
    assert.equal(report.clean, false);
  });

  it("目录缺失时把问题写进报告而不是抛错", async () => {
    const env = await makeEnv();
    const broken = parseManifest({
      ...env.manifest,
      repositories: [
        ...env.manifest.repositories,
        {
          id: "ghost",
          source: join(env.sourceRoot, "ghost"),
          path: "ghost",
          baseCommit: "0".repeat(40),
          integrationRef: null,
          branch: "nope",
        },
      ],
    });
    const report = await buildFinishReport(nodeExec, broken);
    const ghost = report.repositories.find((repo) => repo.id === "ghost");
    assert.ok(ghost?.problems.some((problem) => /不存在/.test(problem)));
  });
});
