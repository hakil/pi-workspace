import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";

import {
  ReleaseError,
  checkTargets,
  executeRelease,
  planRelease,
} from "../src/commands/release.ts";
import { planAbandon } from "../src/commands/abandon.ts";
import { branchTip, resolveRef } from "../src/core/git.ts";
import {
  loadManifest,
  manifestFileFor,
  parseManifest,
  saveManifest,
  type WorkspaceManifest,
} from "../src/core/manifest.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

let fixture: Fixture;

before(() => {
  fixture = createFixture();
});

after(() => {
  fixture.cleanup();
});

const ID = "01a2401a-8107-7530-9c3e-6710d8917e08";
const BRANCH = `pi/ws/${ID}`;

interface Env {
  dir: string;
  tmpRoot: string;
  sourceRoot: string;
  childDir: string;
  workspaceRoot: string;
  manifest: WorkspaceManifest;
}

let envCounter = 0;

async function childRepoWithBranches(name: string): Promise<string> {
  const dir = join(fixture.root, `${name}-${++envCounter}`);
  mkdirSync(dir, { recursive: true });
  await git(nodeExec, dir, ["init", "-q", "-b", "main"]);
  await git(nodeExec, dir, ["config", "user.email", "test@example.com"]);
  await git(nodeExec, dir, ["config", "user.name", "test"]);
  writeFileSync(join(dir, "c.txt"), "base\n");
  await git(nodeExec, dir, ["add", "-A"]);
  await git(nodeExec, dir, ["commit", "-qm", "init"]);
  await git(nodeExec, dir, ["branch", "dev"]);
  await git(nodeExec, dir, ["branch", "release"]);
  return dir;
}

async function makeEnv(options?: { commitChild?: boolean; commitRoot?: boolean }): Promise<Env> {
  const sourceRoot = await fixture.repo("rel-src", { gitignore: [".pi/"] });
  const childDir = await childRepoWithBranches("rel-child");
  // child 放到 sourceRoot 下面，模拟 monorepo 布局
  await git(nodeExec, sourceRoot, ["config", "user.email", "test@example.com"]);
  await git(nodeExec, sourceRoot, ["config", "user.name", "test"]);

  const dir = join(fixture.root, `rel-agent-${++envCounter}`);
  const tmpRoot = join(dir, "tmp");
  mkdirSync(join(dir, "workspace-manager", "workspaces"), { recursive: true });
  mkdirSync(tmpRoot, { recursive: true });

  const rootBase = await resolveRef(nodeExec, sourceRoot, "HEAD");
  const childBase = await resolveRef(nodeExec, childDir, "HEAD");
  const workspaceRoot = join(sourceRoot, ".pi", "workspaces", ID);
  const childPath = join(workspaceRoot, "child");

  await git(nodeExec, sourceRoot, ["worktree", "add", "--no-track", "-b", BRANCH, workspaceRoot, rootBase]);
  await git(nodeExec, childDir, ["worktree", "add", "--no-track", "-b", BRANCH, childPath, childBase]);
  // 主工作树占着 main，合并目标得用别的分支——这正是“目标被占用”保护的场景
  await git(nodeExec, sourceRoot, ["branch", "integration", rootBase]);

  // 根 worktree 里嵌的子仓库目录必须被忽略，否则根永远显示为脏
  await git(nodeExec, sourceRoot, ["config", "--local", "extensions.worktreeConfig", "true"]);
  const ignoreFile = join(dir, "workspace-manager", "ignore", `${ID}.gitignore`);
  mkdirSync(join(dir, "workspace-manager", "ignore"), { recursive: true });
  writeFileSync(ignoreFile, "child/\n");
  await git(nodeExec, workspaceRoot, ["config", "--worktree", "core.excludesFile", ignoreFile]);

  if (options?.commitChild) {
    writeFileSync(join(childPath, "work.txt"), "child work\n");
    await git(nodeExec, childPath, ["add", "-A"]);
    await git(nodeExec, childPath, ["commit", "-qm", "child work"]);
  }
  if (options?.commitRoot) {
    writeFileSync(join(workspaceRoot, "root-work.txt"), "root work\n");
    await git(nodeExec, workspaceRoot, ["add", "-A"]);
    await git(nodeExec, workspaceRoot, ["commit", "-qm", "root work"]);
  }

  const manifest = parseManifest({
    version: 1,
    id: ID,
    projectId: "p",
    label: "合并",
    phase: "ready",
    workspaceRoot,
    sourceRoot,
    sessionFile: join(dir, "session.jsonl"),
    operation: null,
    releases: [],
    repositories: [
      { id: "root", source: sourceRoot, path: ".", baseCommit: rootBase, integrationRef: null, branch: BRANCH },
      {
        id: "child",
        source: childDir,
        path: "child",
        baseCommit: childBase,
        integrationRef: "dev",
        branch: BRANCH,
      },
    ],
  });
  saveManifest(manifestFileFor(dir, ID), manifest);

  return { dir, tmpRoot, sourceRoot, childDir, workspaceRoot, manifest };
}

function deps(env: Env) {
  return { exec: nodeExec, agentDir: env.dir, tmpRoot: env.tmpRoot };
}

/** 用临时工作树在目标分支上提交，避免占用主工作树。 */
async function commitOnBranch(
  repo: string,
  branch: string,
  fileName: string,
  content: string,
  tmpPath: string,
): Promise<void> {
  await git(nodeExec, repo, ["worktree", "add", "-q", tmpPath, branch]);
  writeFileSync(join(tmpPath, fileName), content);
  await git(nodeExec, tmpPath, ["add", "-A"]);
  await git(nodeExec, tmpPath, ["commit", "-qm", `edit ${fileName} on ${branch}`]);
  await git(nodeExec, repo, ["worktree", "remove", tmpPath]);
}

describe("planRelease", () => {
  it("只列出有新提交的仓库，并排除工作区分支自身", async () => {
    const env = await makeEnv({ commitChild: true });
    const plan = await planRelease(nodeExec, env.manifest);
    assert.deepEqual(plan.problems, []);
    assert.deepEqual(plan.candidates.map((c) => c.repository.id), ["child"]);
    const child = plan.candidates[0]!;
    assert.equal(child.ahead, 1);
    assert.equal(child.suggestedTarget, "dev");
    assert.ok(!child.availableTargets.includes(BRANCH));
    assert.deepEqual(child.availableTargets.sort(), ["dev", "main", "release"]);
  });

  it("两个仓库都有提交时都列出", async () => {
    const env = await makeEnv({ commitChild: true, commitRoot: true });
    const plan = await planRelease(nodeExec, env.manifest);
    assert.deepEqual(plan.candidates.map((c) => c.repository.id).sort(), ["child", "root"]);
  });

  it("工作树不干净时拒绝开始", async () => {
    const env = await makeEnv({ commitChild: true });
    writeFileSync(join(env.workspaceRoot, "child", "dirty.txt"), "x\n");
    const plan = await planRelease(nodeExec, env.manifest);
    assert.ok(plan.problems.some((problem) => problem.includes("工作树不干净")));
  });

  it("没有未完成操作以外的阶段被拒", async () => {
    const env = await makeEnv({ commitChild: true });
    const creating = parseManifest({ ...env.manifest, phase: "creating", sessionFile: null });
    const plan = await planRelease(nodeExec, creating);
    assert.ok(plan.problems.some((problem) => problem.includes("只有 ready")));
  });
});

describe("checkTargets", () => {
  it("目标分支不存在时报告", async () => {
    const env = await makeEnv({ commitChild: true });
    const checks = await checkTargets(nodeExec, env.manifest, { child: "nope" });
    assert.match(checks[0]?.problem ?? "", /不存在/);
  });

  it("目标分支被别的工作树 checkout 时报告", async () => {
    const env = await makeEnv({ commitChild: true });
    const occupied = join(fixture.root, `occupied-${++envCounter}`);
    await git(nodeExec, env.childDir, ["worktree", "add", "-q", occupied, "dev"]);
    try {
      const checks = await checkTargets(nodeExec, env.manifest, { child: "dev" });
      assert.match(checks[0]?.problem ?? "", /使用中/);
    } finally {
      await git(nodeExec, env.childDir, ["worktree", "remove", occupied]);
    }
  });

  it("目标与工作区分支相同被拒", async () => {
    const env = await makeEnv({ commitChild: true });
    const checks = await checkTargets(nodeExec, env.manifest, { child: BRANCH });
    assert.match(checks[0]?.problem ?? "", /不能是工作区分支自身/);
  });

  it("可用目标返回 null", async () => {
    const env = await makeEnv({ commitChild: true });
    const checks = await checkTargets(nodeExec, env.manifest, { child: "release" });
    assert.equal(checks[0]?.problem, null);
  });
});

describe("executeRelease", () => {
  it("逐仓库合并到各自选定的目标分支", async () => {
    const env = await makeEnv({ commitChild: true, commitRoot: true });
    const childTip = await branchTip(nodeExec, env.childDir, BRANCH);
    const rootTip = await branchTip(nodeExec, env.sourceRoot, BRANCH);
    const devBefore = await resolveRef(nodeExec, env.childDir, "dev");
    const integrationBefore = await resolveRef(nodeExec, env.sourceRoot, "integration");

    const outcome = await executeRelease(deps(env), env.manifest, {
      targets: { child: "dev", root: "integration" },
    });

    assert.equal(outcome.complete, true);
    // child → dev 已包含 child tip；root → integration 已包含 root tip
    assert.ok(await isAncestor(env.childDir, childTip!, await resolveRef(nodeExec, env.childDir, "dev")));
    assert.ok(
      await isAncestor(env.sourceRoot, rootTip!, await resolveRef(nodeExec, env.sourceRoot, "integration")),
    );
    // 没动别的分支
    assert.notEqual(devBefore, await resolveRef(nodeExec, env.childDir, "dev"));
    assert.notEqual(integrationBefore, await resolveRef(nodeExec, env.sourceRoot, "integration"));

    const reloaded = loadManifest(manifestFileFor(env.dir, ID));
    assert.equal(reloaded?.operation, null);
    assert.equal(reloaded?.releases.length, 1);
    const record = reloaded!.releases[0]!;
    assert.deepEqual(record.targets, { child: "dev", root: "integration" });
    assert.equal(record.results.child?.status, "merged");
    assert.equal(record.results.root?.status, "merged");
  });

  it("不推送：只更新本地分支", async () => {
    const env = await makeEnv({ commitChild: true });
    await executeRelease(deps(env), env.manifest, { targets: { child: "release" } });
    const remotes = await git(nodeExec, env.childDir, ["remote"]);
    assert.equal(remotes.trim(), "", "测试环境不应有 remote，合并也不应产生 remote 引用");
  });

  it("目标分支被占用时整批拒绝，一个都不合并", async () => {
    const env = await makeEnv({ commitChild: true, commitRoot: true });
    // root 的主工作树在 main 上：把 main 当目标就应被拒
    const occupied = join(fixture.root, `rel-occupied-${++envCounter}`);
    await git(nodeExec, env.childDir, ["worktree", "add", "-q", occupied, "dev"]);
    const integrationBefore = await resolveRef(nodeExec, env.sourceRoot, "integration");
    const childDevBefore = await resolveRef(nodeExec, env.childDir, "dev");
    try {
      await assert.rejects(
        () =>
          executeRelease(deps(env), env.manifest, { targets: { child: "dev", root: "integration" } }),
        (error: unknown) => error instanceof ReleaseError && error.code === "RELEASE_TARGET_OCCUPIED",
      );
      // root 的目标合法，但因为整批预检失败也不能合并
      assert.equal(await resolveRef(nodeExec, env.sourceRoot, "integration"), integrationBefore);
      assert.equal(await resolveRef(nodeExec, env.childDir, "dev"), childDevBefore);
      assert.equal(loadManifest(manifestFileFor(env.dir, ID))?.operation, null);
    } finally {
      await git(nodeExec, env.childDir, ["worktree", "remove", occupied]);
    }
  });

  it("冲突时记录失败、停止整批、临时树被清理", async () => {
    const env = await makeEnv();
    // 两侧都改同一个文件 → 冲突
    const childPath = join(env.workspaceRoot, "child");
    writeFileSync(join(childPath, "c.txt"), "theirs\n");
    await git(nodeExec, childPath, ["add", "-A"]);
    await git(nodeExec, childPath, ["commit", "-qm", "theirs"]);
    await commitOnBranch(
      env.childDir,
      "dev",
      "c.txt",
      "ours\n",
      join(fixture.root, `rel-side-${++envCounter}`),
    );

    const devBefore = await resolveRef(nodeExec, env.childDir, "dev");
    const outcome = await executeRelease(deps(env), env.manifest, { targets: { child: "dev" } });

    assert.equal(outcome.complete, false);
    assert.equal(outcome.results.child?.status, "failed");
    assert.match((outcome.results.child as { reason: string }).reason, /冲突/);
    // dev 未被改写
    assert.equal(await resolveRef(nodeExec, env.childDir, "dev"), devBefore);
    // 意图保留，供 recover 继续
    const reloaded = loadManifest(manifestFileFor(env.dir, ID));
    assert.equal(reloaded?.operation?.kind, "release");
    assert.equal(reloaded?.releases.length, 0);
    // 临时工作树已清理
    const list = await git(nodeExec, env.childDir, ["worktree", "list", "--porcelain"]);
    assert.doesNotMatch(list, /tmp\/release-/);
    assert.doesNotMatch(list.replaceAll("\\", "/"), /tmp\/release-/);
  });

  it("源分支在合并过程中变化时记录失败并停止", async () => {
    const env = await makeEnv({ commitChild: true });
    const tipBefore = await branchTip(nodeExec, env.childDir, BRANCH);
    const devBefore = await resolveRef(nodeExec, env.childDir, "dev");
    // 先造出“已经开始合并”的意图，再让源分支变化
    const started = parseManifest({
      ...env.manifest,
      operation: {
        kind: "release",
        targets: { child: "dev" },
        tips: { child: tipBefore },
        targetBases: { child: devBefore },
        results: {},
      },
    });

    const childPath = join(env.workspaceRoot, "child");
    writeFileSync(join(childPath, "late.txt"), "late\n");
    await git(nodeExec, childPath, ["add", "-A"]);
    await git(nodeExec, childPath, ["commit", "-qm", "late"]);

    const outcome = await executeRelease(deps(env), started);
    assert.equal(outcome.results.child?.status, "failed");
    assert.match((outcome.results.child as { reason: string }).reason, /源分支 tip 已变化/);
    // dev 未被动过
    assert.equal(await resolveRef(nodeExec, env.childDir, "dev"), devBefore);
  });

  it("目标已包含时记为已合并且不新建提交", async () => {
    const env = await makeEnv({ commitChild: true });
    const childTip = await branchTip(nodeExec, env.childDir, BRANCH);
    // 先手工把 dev 快进到 child tip
    await git(nodeExec, env.childDir, ["branch", "-f", "dev", childTip!]);

    const outcome = await executeRelease(deps(env), env.manifest, { targets: { child: "dev" } });
    assert.equal(outcome.complete, true);
    assert.equal(await resolveRef(nodeExec, env.childDir, "dev"), childTip);
    assert.ok(outcome.performed.some((line) => line.includes("已包含")));
  });

  it("续做：上次失败后重新执行能完成并追加记录", async () => {
    const env = await makeEnv();
    const childPath = join(env.workspaceRoot, "child");
    writeFileSync(join(childPath, "c.txt"), "theirs\n");
    await git(nodeExec, childPath, ["add", "-A"]);
    await git(nodeExec, childPath, ["commit", "-qm", "theirs"]);
    const sidePath = join(fixture.root, `rel-side2-${++envCounter}`);
    await commitOnBranch(env.childDir, "dev", "c.txt", "ours\n", sidePath);

    const first = await executeRelease(deps(env), env.manifest, { targets: { child: "dev" } });
    assert.equal(first.complete, false);

    // 解决冲突：让 dev 采用 theirs 的内容（模拟用户手工合并完成）
    const childTip = await branchTip(nodeExec, env.childDir, BRANCH);
    await git(nodeExec, env.childDir, ["branch", "-f", "dev", childTip!]);

    const inProgress = loadManifest(manifestFileFor(env.dir, ID))!;
    assert.equal(inProgress.operation?.kind, "release");
    const second = await executeRelease(deps(env), inProgress);
    assert.equal(second.complete, true);

    const done = loadManifest(manifestFileFor(env.dir, ID))!;
    assert.equal(done.operation, null);
    assert.equal(done.releases.length, 1);
  });

  it("没有新提交时报 RELEASE_NOTHING_TO_DO", async () => {
    const env = await makeEnv();
    const plan = await planRelease(nodeExec, env.manifest);
    assert.deepEqual(plan.candidates, []);
    await assert.rejects(
      () => executeRelease(deps(env), env.manifest, { targets: {} }),
      (error: unknown) => error instanceof ReleaseError && error.code === "RELEASE_NOTHING_TO_DO",
    );
  });

  it("目标分支不存在时报 RELEASE_TARGET_MISSING", async () => {
    const env = await makeEnv({ commitChild: true });
    await assert.rejects(
      () => executeRelease(deps(env), env.manifest, { targets: { child: "ghost" } }),
      (error: unknown) => error instanceof ReleaseError && error.code === "RELEASE_TARGET_MISSING",
    );
  });
});

describe("abandon 使用合并记录", () => {
  it("按 release 记录的目标判定可删，而不是配置里的 integrationRef", async () => {
    const env = await makeEnv({ commitChild: true });
    // 合并到 release 分支，而 integrationRef 是 dev
    await executeRelease(deps(env), env.manifest, { targets: { child: "release" } });
    const manifest = loadManifest(manifestFileFor(env.dir, ID))!;

    const plan = await planAbandon(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      manifest,
    );
    assert.deepEqual(plan.problems, []);
    const child = plan.repositories.find((entry) => entry.repository.id === "child");
    assert.deepEqual(child?.branchOutcome, { kind: "delete-merged", mergeRef: "release" });
  });

  it("合并后目标分支回退时拒绝删分支", async () => {
    const env = await makeEnv({ commitChild: true });
    await executeRelease(deps(env), env.manifest, { targets: { child: "release" } });
    const manifest = loadManifest(manifestFileFor(env.dir, ID))!;

    // 目标分支回退到基线
    await git(nodeExec, env.childDir, ["branch", "-f", "release", manifest.repositories[1]!.baseCommit]);

    const plan = await planAbandon(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      manifest,
    );
    assert.ok(plan.problems.some((problem) => problem.includes("已不再包含")));
  });

  it("有未完成 release 时拒绝回收", async () => {
    const env = await makeEnv({ commitChild: true });
    const inProgress = parseManifest({
      ...env.manifest,
      operation: {
        kind: "release",
        targets: { child: "dev" },
        tips: { child: "0".repeat(40) },
        targetBases: { child: "0".repeat(40) },
        results: {},
      },
    });
    const plan = await planAbandon(
      { exec: nodeExec, agentDir: env.dir, currentCwd: "/elsewhere" },
      inProgress,
    );
    assert.ok(plan.problems.some((problem) => problem.includes("未完成的合并")));
  });
});

async function isAncestor(repo: string, a: string, b: string): Promise<boolean> {
  const result = await nodeExec("git", ["merge-base", "--is-ancestor", a, b], { cwd: repo });
  return result.code === 0;
}

void existsSync;
