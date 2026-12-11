import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { assertRepoLayout, formatStatus, inspectWorkspace } from "../src/commands/status.ts";
import { parseManifest, type WorkspaceManifest } from "../src/core/manifest.ts";
import { resolveRef } from "../src/core/git.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

let fixture: Fixture;

before(() => {
  fixture = createFixture();
});

after(() => {
  fixture.cleanup();
});

const SHA = "0".repeat(40);

async function makeManifest(options: {
  source: string;
  workspaceRoot: string;
  branch: string;
  baseCommit: string;
  integrationRef?: string | null;
  repoPath?: string;
}): Promise<WorkspaceManifest> {
  return parseManifest({
    version: 1,
    id: "ws-1",
    projectId: "test",
    label: "状态检查",
    phase: "ready",
    workspaceRoot: options.workspaceRoot,
    sourceRoot: options.source,
    sessionFile: join(options.workspaceRoot, "session.jsonl"),
    operation: null,
    repositories: [
      {
        id: "repo",
        source: options.source,
        path: options.repoPath ?? ".",
        baseCommit: options.baseCommit,
        integrationRef: options.integrationRef ?? null,
        branch: options.branch,
      },
    ],
  });
}

describe("inspectWorkspace", () => {
  it("正常 worktree：干净、未产生提交", async () => {
    const repo = await fixture.repo("ws-ok");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "ws-ok-wt");
    await git(nodeExec, repo, ["worktree", "add", "--no-track", "-b", "pi/ws/a", wt, base]);

    const manifest = await makeManifest({ source: repo, workspaceRoot: wt, branch: "pi/ws/a", baseCommit: base });
    const status = await inspectWorkspace(nodeExec, manifest);

    assert.equal(status.workspaceRootExists, true);
    assert.equal(status.sessionFileExists, false);
    assert.equal(status.repositories[0].state, "ok");
    assert.equal(status.repositories[0].untouched, true);
    assert.equal(status.repositories[0].dirty?.clean, true);
  });

  it("工作区目录缺失时标为 missing", async () => {
    const repo = await fixture.repo("ws-missing");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["branch", "pi/ws/b", base]);
    const manifest = await makeManifest({
      source: repo,
      workspaceRoot: join(fixture.root, "does-not-exist"),
      branch: "pi/ws/b",
      baseCommit: base,
    });
    const status = await inspectWorkspace(nodeExec, manifest);
    assert.equal(status.workspaceRootExists, false);
    assert.equal(status.repositories[0].state, "missing");
  });

  it("分支被删后标为 branch-missing", async () => {
    const repo = await fixture.repo("ws-nobranch");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "ws-nobranch-wt");
    await git(nodeExec, repo, ["worktree", "add", "--no-track", "-b", "pi/ws/c", wt, base]);
    await git(nodeExec, repo, ["worktree", "remove", wt]);
    await git(nodeExec, repo, ["branch", "-D", "pi/ws/c"]);

    const manifest = await makeManifest({ source: repo, workspaceRoot: wt, branch: "pi/ws/c", baseCommit: base });
    const status = await inspectWorkspace(nodeExec, manifest);
    assert.equal(status.repositories[0].state, "missing");
  });

  it("有新提交时 untouched=false，并判定是否并入目标", async () => {
    const repo = await fixture.repo("ws-ahead");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["branch", "dev"]);
    const wt = join(fixture.root, "ws-ahead-wt");
    await git(nodeExec, repo, ["worktree", "add", "--no-track", "-b", "pi/ws/d", wt, base]);
    writeFileSync(join(wt, "work.txt"), "w\n");
    await git(nodeExec, wt, ["add", "-A"]);
    await git(nodeExec, wt, ["commit", "-qm", "work"]);

    const manifest = await makeManifest({
      source: repo,
      workspaceRoot: wt,
      branch: "pi/ws/d",
      baseCommit: base,
      integrationRef: "refs/heads/dev",
    });
    const status = await inspectWorkspace(nodeExec, manifest);
    assert.equal(status.repositories[0].untouched, false);
    assert.equal(status.repositories[0].merged, false);
  });

  it("未配置 integrationRef 时 merged 为 null", async () => {
    const repo = await fixture.repo("ws-noref");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "ws-noref-wt");
    await git(nodeExec, repo, ["worktree", "add", "--no-track", "-b", "pi/ws/e", wt, base]);
    writeFileSync(join(wt, "x.txt"), "x\n");
    await git(nodeExec, wt, ["add", "-A"]);
    await git(nodeExec, wt, ["commit", "-qm", "x"]);

    const manifest = await makeManifest({ source: repo, workspaceRoot: wt, branch: "pi/ws/e", baseCommit: base });
    const status = await inspectWorkspace(nodeExec, manifest);
    assert.equal(status.repositories[0].merged, null);
  });
});

describe("formatStatus", () => {
  it("输出包含 id、阶段、分支与工作树摘要", async () => {
    const repo = await fixture.repo("fmt-status");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const wt = join(fixture.root, "fmt-status-wt");
    await git(nodeExec, repo, ["worktree", "add", "--no-track", "-b", "pi/ws/f", wt, base]);
    writeFileSync(join(wt, "dirty.txt"), "d\n");

    const manifest = await makeManifest({ source: repo, workspaceRoot: wt, branch: "pi/ws/f", baseCommit: base });
    const lines = formatStatus(await inspectWorkspace(nodeExec, manifest)).join("\n");

    assert.match(lines, /工作区 ws-1/);
    assert.match(lines, /阶段\s+ready/);
    assert.match(lines, /pi\/ws\/f/);
    assert.match(lines, /无新提交/);
    assert.match(lines, /未跟踪 1/);
  });

  it("目录缺失时给出标记", async () => {
    const repo = await fixture.repo("fmt-missing");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["branch", "pi/ws/g", base]);
    const manifest = await makeManifest({
      source: repo,
      workspaceRoot: join(fixture.root, "nope"),
      branch: "pi/ws/g",
      baseCommit: base,
    });
    const lines = formatStatus(await inspectWorkspace(nodeExec, manifest)).join("\n");
    assert.match(lines, /目录缺失/);
  });
});

describe("assertRepoLayout", () => {
  it("独立仓库通过", async () => {
    const repo = await fixture.repo("layout-ok");
    const rel = repo.slice(fixture.root.length + 1).replaceAll("\\", "/");
    const problems = await assertRepoLayout(nodeExec, fixture.root, [rel]);
    assert.deepEqual(problems, []);
  });

  it("普通目录被报出", async () => {
    mkdirSync(join(fixture.root, "layout-plain"), { recursive: true });
    const problems = await assertRepoLayout(nodeExec, fixture.root, ["layout-plain"]);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /不是独立仓库根/);
  });

  it("不存在的目录被报出", async () => {
    const problems = await assertRepoLayout(nodeExec, fixture.root, ["nope-dir"]);
    assert.match(problems[0], /目录不存在/);
  });

  it("子目录不是仓库根也被报出", async () => {
    const repo = await fixture.repo("layout-sub");
    mkdirSync(join(repo, "inner"), { recursive: true });
    const rel = repo.slice(fixture.root.length + 1).replaceAll("\\", "/");
    const problems = await assertRepoLayout(nodeExec, fixture.root, [`${rel}/inner`]);
    assert.match(problems[0], /不是独立仓库根/);
  });

  it("path 为 . 时跳过", async () => {
    const problems = await assertRepoLayout(nodeExec, fixture.root, ["."]);
    assert.deepEqual(problems, []);
  });
});

void SHA;
