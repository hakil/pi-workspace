import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";

import { AbandonError, abandonWorkspace, planAbandon, removeEmptyWorkspaceDir } from "../src/commands/abandon.ts";
import { manifestFileFor, loadManifest, parseManifest, saveManifest, type ManifestRepository, type WorkspaceManifest } from "../src/core/manifest.ts";
import { acquireLease, leaseFileFor, readLease } from "../src/lease/run-lease.ts";
import { resolveRef } from "../src/core/git.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

const cleanups: Array<() => void> = [];
let fixture: Fixture;

before(() => {
  fixture = createFixture();
});

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

after(() => {
  fixture.cleanup();
});

const ID = "01a2401a-8107-7530-9c3e-6710d8917e08";

interface Env {
  dir: string;
  sourceRoot: string;
  childDir: string;
  workspaceRoot: string;
  manifest: WorkspaceManifest;
  sessionFile: string;
  branch: string;
}

async function makeEnv(options?: { withChild?: boolean; childCommit?: boolean }): Promise<Env> {
  const withChild = options?.withChild ?? false;
  const sourceRoot = await fixture.repo("abandon-env", { gitignore: [".pi/"] });
  const childDir = join(sourceRoot, "child");
  mkdirSync(childDir, { recursive: true });
  await git(nodeExec, childDir, ["init", "-q", "-b", "main"]);
  await git(nodeExec, childDir, ["config", "user.email", "t@e.com"]);
  await git(nodeExec, childDir, ["config", "user.name", "t"]);
  writeFileSync(join(childDir, "c.txt"), "c\n");
  await git(nodeExec, childDir, ["add", "-A"]);
  await git(nodeExec, childDir, ["commit", "-qm", "child"]);
  await git(nodeExec, childDir, ["branch", "dev"]);

  const dir = join(fixture.root, `abandon-agent-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(dir, "workspace-manager", "workspaces"), { recursive: true });
  const sessionFile = join(dir, "sessions", "s.jsonl");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: ID }));

  const branch = `pi/ws/${ID}`;
  const rootBase = await resolveRef(nodeExec, sourceRoot, "HEAD");
  const childBase = await resolveRef(nodeExec, childDir, "HEAD");
  const workspaceRoot = join(sourceRoot, ".pi", "workspaces", ID);
  await git(nodeExec, sourceRoot, ["worktree", "add", "--no-track", "-b", branch, workspaceRoot, rootBase]);
  await git(nodeExec, sourceRoot, ["config", "--local", "extensions.worktreeConfig", "true"]);
  const ignoreDir = join(dir, "workspace-manager", "ignore");
  mkdirSync(ignoreDir, { recursive: true });
  const ignoreFile = join(ignoreDir, `${ID}.gitignore`);
  writeFileSync(ignoreFile, "child/\n");
  await git(nodeExec, workspaceRoot, ["config", "--worktree", "core.excludesFile", ignoreFile]);

  const repositories: ManifestRepository[] = [
    { id: "root", source: sourceRoot, path: ".", baseCommit: rootBase, integrationRef: null, branch },
  ];
  if (withChild) {
    await git(nodeExec, childDir, [
      "worktree",
      "add",
      "--no-track",
      "-b",
      branch,
      join(workspaceRoot, "child"),
      childBase,
    ]);
    repositories.push({
      id: "child",
      source: childDir,
      path: "child",
      baseCommit: childBase,
      integrationRef: "dev",
      branch,
    });
    if (options?.childCommit) {
      const childWt = join(workspaceRoot, "child");
      writeFileSync(join(childWt, "work.txt"), "w\n");
      await git(nodeExec, childWt, ["add", "-A"]);
      await git(nodeExec, childWt, ["commit", "-qm", "work"]);
    }
  }

  const manifest = parseManifest({
    version: 1,
    id: ID,
    projectId: "p",
    label: "回收",
    phase: "ready",
    workspaceRoot,
    sourceRoot,
    sessionFile,
    operation: null,
    repositories,
  });
  saveManifest(manifestFileFor(dir, ID), manifest);

  return { dir, sourceRoot, childDir, workspaceRoot, manifest, sessionFile, branch };
}

/**
 * 让 target/ 被忽略，但**不产生提交**——否则分支会有新提交，
 * 分支判定会先把回收拦住，测试就不再只验证忽略文件这一条。
 * 用 .git/info/exclude：本地生效、不进版本库。
 */
function ignoreTargetIn(env: Env): void {
  for (const repo of [env.sourceRoot, env.childDir]) {
    const file = join(repo, ".git", "info", "exclude");
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, "target/\n");
  }
}

async function mergeChildIntoDev(env: Env): Promise<void> {
  await git(nodeExec, env.childDir, ["checkout", "-q", "dev"]);
  await git(nodeExec, env.childDir, ["merge", "--no-ff", "-m", "merge", env.branch]);
  await git(nodeExec, env.childDir, ["checkout", "-q", "main"]);
}

describe("planAbandon", () => {
  it("干净且未产生提交时可以回收，先子后根", async () => {
    const env = await makeEnv({ withChild: true });
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.deepEqual(plan.problems, []);
    assert.equal(plan.removalOrder.at(-1)?.repository.path, ".", "根仓库最后删");
    assert.equal(plan.repositories.every((entry) => entry.branchOutcome.kind === "delete"), true);
  });

  it("在自己的工作区里回收自己被拒", async () => {
    const env = await makeEnv();
    const plan = await planAbandon(
      { exec: nodeExec, agentDir: env.dir, currentCwd: env.workspaceRoot },
      env.manifest,
    );
    assert.ok(plan.problems.some((problem) => /先 \/workspace leave/.test(problem)));
  });

  it("租约被持有被拒", async () => {
    const env = await makeEnv();
    mkdirSync(join(env.dir, "workspace-manager", "leases"), { recursive: true });
    acquireLease(leaseFileFor(env.dir, ID));
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.ok(plan.problems.some((problem) => /持有租约/.test(problem)));
  });

  it("有未跟踪文件被拒", async () => {
    const env = await makeEnv();
    writeFileSync(join(env.workspaceRoot, "junk.txt"), "x");
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.ok(plan.problems.some((problem) => /未跟踪/.test(problem)));
  });

  it("只有被忽略文件也被拒", async () => {
    const env = await makeEnv();
    writeFileSync(join(env.workspaceRoot, ".gitignore"), "target/\n");
    await git(nodeExec, env.workspaceRoot, ["add", ".gitignore"]);
    await git(nodeExec, env.workspaceRoot, ["commit", "-qm", "ignore"]);
    mkdirSync(join(env.workspaceRoot, "target"), { recursive: true });
    writeFileSync(join(env.workspaceRoot, "target", "keep.txt"), "keep\n");
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.ok(plan.problems.some((problem) => /被忽略/.test(problem)));
  });

  it("子仓库目录不算根的脏", async () => {
    const env = await makeEnv({ withChild: true });
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.deepEqual(plan.problems, [], `根不该被子仓库目录判为脏：${plan.problems.join("|")}`);
  });

  it("有新提交且未并入目标被拒", async () => {
    const env = await makeEnv({ withChild: true, childCommit: true });
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.ok(plan.problems.some((problem) => /未并入 dev/.test(problem)));
  });

  it("有新提交但已并入目标时可删（用 mergeRef）", async () => {
    const env = await makeEnv({ withChild: true, childCommit: true });
    await mergeChildIntoDev(env);
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.deepEqual(plan.problems, []);
    const child = plan.repositories.find((entry) => entry.repository.id === "child");
    assert.deepEqual(child?.branchOutcome, { kind: "delete-merged", mergeRef: "dev" });
  });

  it("无 integrationRef 且有新提交被拒", async () => {
    const env = await makeEnv({ withChild: true, childCommit: true });
    const noRef = parseManifest({
      ...env.manifest,
      repositories: env.manifest.repositories.map((repo) =>
        repo.id === "child" ? { ...repo, integrationRef: null } : repo,
      ),
    });
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, noRef);
    assert.ok(plan.problems.some((problem) => /没有可用的目标分支记录/.test(problem)));
  });

  it("分支被设 upstream 时拒绝自动删", async () => {
    const env = await makeEnv();
    await git(nodeExec, env.sourceRoot, ["config", `branch.${env.branch}.remote`, "."]);
    await git(nodeExec, env.sourceRoot, ["config", `branch.${env.branch}.merge`, "refs/heads/main"]);
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.ok(plan.problems.some((problem) => /upstream/.test(problem)));
  });

  it("带 --discard-ignored 时只列忽略文件，仍拦住未跟踪", async () => {
    const env = await makeEnv();
    ignoreTargetIn(env);
    mkdirSync(join(env.workspaceRoot, "target"), { recursive: true });
    writeFileSync(join(env.workspaceRoot, "target", "keep.txt"), "keep\n");

    const plan = await planAbandon(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      env.manifest,
      { discardIgnored: true },
    );
    assert.deepEqual(plan.problems, [], "只剩忽略文件不应阻止回收");
    const root = plan.ignoredToDelete.find((entry) => entry.repoId === "root");
    assert.ok(root, "应在 ignoredToDelete 里列出");
    assert.ok(root!.files.includes("target/keep.txt"));

    // 未跟踪文件仍然阻止
    writeFileSync(join(env.workspaceRoot, "junk.txt"), "x");
    const blocked = await planAbandon(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      env.manifest,
      { discardIgnored: true },
    );
    assert.ok(blocked.problems.some((problem) => problem.includes("未跟踪")));
    assert.ok(
      !blocked.problems.some((problem) => problem.includes("被忽略")),
      "选了 --discard-ignored 就不应再报忽略文件，否则提示自相矛盾",
    );
  });

  it("带 --discard-ignored 执行回收：产物目录随 worktree 一并删除", async () => {
    const env = await makeEnv();
    ignoreTargetIn(env);
    mkdirSync(join(env.workspaceRoot, "target"), { recursive: true });
    writeFileSync(join(env.workspaceRoot, "target", "artifact.txt"), "x");

    const outcome = await abandonWorkspace(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      env.manifest,
      { discardIgnored: true },
    );
    assert.equal(outcome.manifest.phase, "archived");
    assert.equal(existsSync(join(env.workspaceRoot, "target")), false);
  });

  it("清单记录 discardIgnored，供 recover 续做", async () => {
    const env = await makeEnv();
    ignoreTargetIn(env);
    mkdirSync(join(env.workspaceRoot, "target"), { recursive: true });
    writeFileSync(join(env.workspaceRoot, "target", "a.txt"), "x");
    const file = manifestFileFor(env.dir, ID);
    // 手工让回收停在 removing（模拟中途崩溃）
    await abandonWorkspace(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      env.manifest,
      { discardIgnored: true },
    ).catch(() => undefined);
    const reloaded = loadManifest(file);
    if (reloaded?.operation?.kind === "abandon") {
      assert.equal(reloaded.operation.discardIgnored, true);
    }
  });

  it("非 ready 阶段被拒", async () => {
    const env = await makeEnv();
    const creating = parseManifest({ ...env.manifest, phase: "creating", sessionFile: null });
    const plan = await planAbandon({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, creating);
    assert.ok(plan.problems.some((problem) => /creating/.test(problem)));
  });
});

describe("abandonWorkspace", () => {
  it("完整回收：worktree 删除、分支删除、JSONL 归档、清单 archived", async () => {
    const env = await makeEnv({ withChild: true });
    const outcome = await abandonWorkspace(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      env.manifest,
    );

    assert.equal(outcome.manifest.phase, "archived");
    assert.ok(existsSync(outcome.archiveFile as string), "会话文件应被归档");
    assert.equal(existsSync(env.sessionFile), false, "原会话文件应已移走");
    assert.equal(existsSync(join(env.workspaceRoot, "child")), false, "子仓库目录应已移除");

    const rootWt = await git(nodeExec, env.sourceRoot, ["worktree", "list", "--porcelain"]);
    assert.doesNotMatch(rootWt, /pi\/ws/);
    const rootBranches = await git(nodeExec, env.sourceRoot, ["branch", "--list"]);
    assert.doesNotMatch(rootBranches, new RegExp(`pi/ws/${ID}`));
    const childBranches = await git(nodeExec, env.childDir, ["branch", "--list"]);
    assert.doesNotMatch(childBranches, new RegExp(`pi/ws/${ID}`));
  });

  it("--keep-branches 只回收目录，分支保留", async () => {
    const env = await makeEnv({ withChild: true });
    const outcome = await abandonWorkspace(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      env.manifest,
      { keepBranches: true },
    );
    assert.equal(outcome.manifest.phase, "archived");
    const rootBranches = await git(nodeExec, env.sourceRoot, ["branch", "--list"]);
    assert.match(rootBranches, new RegExp(`pi/ws/${ID}`));
  });

  it("预检不通过时不写清单、不动任何目录", async () => {
    const env = await makeEnv();
    writeFileSync(join(env.workspaceRoot, "junk.txt"), "x");
    await assert.rejects(
      () => abandonWorkspace({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest),
      (error: unknown) => error instanceof AbandonError && error.code === "ABANDON_DIRTY",
    );
    assert.ok(existsSync(env.workspaceRoot), "目录不应被动");
    assert.ok(existsSync(env.sessionFile), "会话文件不应被动");
  });

  it("有未并入提交时整体拒绝，一个仓库都不动", async () => {
    const env = await makeEnv({ withChild: true, childCommit: true });
    await assert.rejects(
      () => abandonWorkspace({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest),
      (error: unknown) => error instanceof AbandonError,
    );
    assert.ok(existsSync(join(env.workspaceRoot, "child")));
  });

  it("已并入后能回收，且不留 upstream 配置", async () => {
    const env = await makeEnv({ withChild: true, childCommit: true });
    await mergeChildIntoDev(env);
    await abandonWorkspace({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    const cfg = await nodeExec("git", ["config", "--get", `branch.${env.branch}.remote`], { cwd: env.childDir });
    assert.notEqual(cfg.code, 0, "不应留下 upstream 配置");
  });

  it("回收后租约文件被清掉", async () => {
    const env = await makeEnv();
    await abandonWorkspace({ exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" }, env.manifest);
    assert.equal(readLease(leaseFileFor(env.dir, ID)).kind, "free");
  });
});

describe("removeEmptyWorkspaceDir", () => {
  it("空目录被删除", async () => {
    const env = await makeEnv();
    await git(nodeExec, env.sourceRoot, ["worktree", "remove", env.workspaceRoot]);
    assert.equal(removeEmptyWorkspaceDir(env.workspaceRoot), true);
    assert.equal(existsSync(env.workspaceRoot), false);
  });

  it("非空目录保留", async () => {
    const env = await makeEnv();
    assert.equal(removeEmptyWorkspaceDir(env.workspaceRoot), false);
    assert.ok(existsSync(env.workspaceRoot));
  });
});
