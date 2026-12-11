import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  GitError,
  addWorktree,
  branchTip,
  currentBranch,
  deleteBranch,
  hasUpstream,
  inspectDirty,
  isAncestor,
  isRepoRoot,
  refExists,
  removeWorktree,
  resolveRef,
  rootTracksPath,
  runGit,
  worktreeList,
} from "../src/core/git.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

let fixture: Fixture;

before(() => {
  fixture = createFixture();
});

after(() => {
  fixture.cleanup();
});

describe("isRepoRoot", () => {
  it("仓库根返回 true", async () => {
    const repo = await fixture.repo("root-check");
    assert.equal(await isRepoRoot(nodeExec, repo), true);
  });

  it("子目录返回 false", async () => {
    const repo = await fixture.repo("root-check-sub");
    mkdirSync(join(repo, "sub"), { recursive: true });
    assert.equal(await isRepoRoot(nodeExec, join(repo, "sub")), false);
  });

  it("非仓库目录返回 false", async () => {
    const dir = join(fixture.root, "not-a-repo");
    mkdirSync(dir, { recursive: true });
    assert.equal(await isRepoRoot(nodeExec, dir), false);
  });
});

describe("resolveRef", () => {
  it("HEAD 解析为 40 位 SHA", async () => {
    const repo = await fixture.repo("resolve-head");
    const sha = await resolveRef(nodeExec, repo, "HEAD");
    assert.match(sha, /^[0-9a-f]{40}$/);
  });

  it("不存在的 ref 抛 GIT_REF_NOT_FOUND", async () => {
    const repo = await fixture.repo("resolve-missing");
    await assert.rejects(
      () => resolveRef(nodeExec, repo, "nope"),
      (error: unknown) => error instanceof GitError && error.code === "GIT_REF_NOT_FOUND",
    );
  });
});

describe("branchTip / refExists", () => {
  it("分支 tip 可读", async () => {
    const repo = await fixture.repo("tip");
    const sha = await branchTip(nodeExec, repo, "main");
    assert.match(sha ?? "", /^[0-9a-f]{40}$/);
  });

  it("分支不存在返回 undefined", async () => {
    const repo = await fixture.repo("tip-missing");
    assert.equal(await branchTip(nodeExec, repo, "nope"), undefined);
  });

  it("refExists 区分存在与不存在", async () => {
    const repo = await fixture.repo("ref-exists");
    assert.equal(await refExists(nodeExec, repo, "refs/heads/main"), true);
    assert.equal(await refExists(nodeExec, repo, "refs/heads/nope"), false);
  });
});

describe("isAncestor", () => {
  it("同一提交互为祖先", async () => {
    const repo = await fixture.repo("ancestor-same");
    const sha = await resolveRef(nodeExec, repo, "HEAD");
    assert.equal(await isAncestor(nodeExec, repo, sha, sha), true);
  });

  it("分叉后不再互为祖先", async () => {
    const repo = await fixture.repo("ancestor-fork");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(repo, "b.txt"), "b\n");
    await git(nodeExec, repo, ["add", "-A"]);
    await git(nodeExec, repo, ["commit", "-qm", "feat"]);
    const feature = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["checkout", "-q", "main"]);
    writeFileSync(join(repo, "c.txt"), "c\n");
    await git(nodeExec, repo, ["add", "-A"]);
    await git(nodeExec, repo, ["commit", "-qm", "main2"]);
    const mainTip = await resolveRef(nodeExec, repo, "HEAD");

    assert.equal(await isAncestor(nodeExec, repo, base, mainTip), true);
    assert.equal(await isAncestor(nodeExec, repo, feature, mainTip), false);
  });
});

describe("inspectDirty", () => {
  it("干净仓库返回 clean", async () => {
    const repo = await fixture.repo("dirty-clean");
    const report = await inspectDirty(nodeExec, repo);
    assert.equal(report.clean, true);
  });

  it("已跟踪文件改动被识别", async () => {
    const repo = await fixture.repo("dirty-modified");
    writeFileSync(join(repo, "a.txt"), "changed\n");
    const report = await inspectDirty(nodeExec, repo);
    assert.equal(report.clean, false);
    assert.ok(report.modified.some((path) => path.endsWith("a.txt")));
  });

  it("未跟踪文件被识别", async () => {
    const repo = await fixture.repo("dirty-untracked");
    writeFileSync(join(repo, "new.txt"), "x\n");
    const report = await inspectDirty(nodeExec, repo);
    assert.ok(report.untracked.some((path) => path.endsWith("new.txt")));
  });

  it("被忽略文件单独列出——status 看不到但 remove 会删", async () => {
    const repo = await fixture.repo("dirty-ignored", { gitignore: ["target/"] });
    mkdirSync(join(repo, "target"), { recursive: true });
    writeFileSync(join(repo, "target", "valuable.txt"), "keep me\n");
    const report = await inspectDirty(nodeExec, repo);
    assert.equal(report.ignored.length > 0, true);
    assert.equal(report.clean, false);
  });
});

describe("worktree 生命周期", () => {
  it("add → list → remove", async () => {
    const repo = await fixture.repo("wt-cycle");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const path = join(fixture.root, "wt-cycle-out");

    await addWorktree(nodeExec, { repo, path, branch: "pi/ws/x", baseCommit: base });
    const entries = await worktreeList(nodeExec, repo);
    assert.equal(entries.length, 2);
    assert.ok(entries.some((entry) => entry.path.endsWith("wt-cycle-out")));

    assert.equal(await branchTip(nodeExec, repo, "pi/ws/x"), base);

    await removeWorktree(nodeExec, repo, path);
    const after = await worktreeList(nodeExec, repo);
    assert.equal(after.length, 1);
  });

  it("删除 worktree 后分支仍在", async () => {
    const repo = await fixture.repo("wt-branch-kept");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    const path = join(fixture.root, "wt-branch-kept-out");
    await addWorktree(nodeExec, { repo, path, branch: "pi/ws/keep", baseCommit: base });
    await removeWorktree(nodeExec, repo, path);
    assert.equal(await branchTip(nodeExec, repo, "pi/ws/keep"), base);
  });

  it("分支已存在时 add 失败", async () => {
    const repo = await fixture.repo("wt-dup-branch");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await addWorktree(nodeExec, {
      repo,
      path: join(fixture.root, "wt-dup-1"),
      branch: "pi/ws/dup",
      baseCommit: base,
    });
    await assert.rejects(
      () =>
        addWorktree(nodeExec, {
          repo,
          path: join(fixture.root, "wt-dup-2"),
          branch: "pi/ws/dup",
          baseCommit: base,
        }),
      (error: unknown) => error instanceof GitError,
    );
  });
});

describe("deleteBranch", () => {
  it("tip 等于基线时普通 -d 成功", async () => {
    const repo = await fixture.repo("del-branch-eq");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["branch", "pi/ws/eq", base]);
    await deleteBranch(nodeExec, repo, "pi/ws/eq");
    assert.equal(await branchTip(nodeExec, repo, "pi/ws/eq"), undefined);
  });

  it("已并入目标 ref 时用 -c 指定 merge 可删，且不留 upstream", async () => {
    const repo = await fixture.repo("del-branch-merged");
    await git(nodeExec, repo, ["branch", "dev"]);
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["checkout", "-q", "-b", "pi/ws/merged"]);
    writeFileSync(join(repo, "m.txt"), "m\n");
    await git(nodeExec, repo, ["add", "-A"]);
    await git(nodeExec, repo, ["commit", "-qm", "work"]);
    await git(nodeExec, repo, ["checkout", "-q", "dev"]);
    await git(nodeExec, repo, ["merge", "--no-ff", "-m", "merge", "pi/ws/merged"]);

    await deleteBranch(nodeExec, repo, "pi/ws/merged", "refs/heads/dev");
    assert.equal(await branchTip(nodeExec, repo, "pi/ws/merged"), undefined);
    assert.equal(await hasUpstream(nodeExec, repo, base), false);
  });

  it("未并入时 -d 被拒并抛错，不改 -D", async () => {
    const repo = await fixture.repo("del-branch-unmerged");
    const base = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["checkout", "-q", "-b", "pi/ws/unmerged"]);
    writeFileSync(join(repo, "u.txt"), "u\n");
    await git(nodeExec, repo, ["add", "-A"]);
    await git(nodeExec, repo, ["commit", "-qm", "work"]);
    const tip = await resolveRef(nodeExec, repo, "HEAD");
    await git(nodeExec, repo, ["checkout", "-q", "main"]);

    await assert.rejects(
      () => deleteBranch(nodeExec, repo, "pi/ws/unmerged", "refs/heads/main"),
      (error: unknown) => error instanceof GitError,
    );
    assert.equal(await branchTip(nodeExec, repo, "pi/ws/unmerged"), tip);
    assert.notEqual(base, tip);
  });
});

describe("hasUpstream", () => {
  it("未设 upstream 返回 false", async () => {
    const repo = await fixture.repo("upstream-none");
    assert.equal(await hasUpstream(nodeExec, repo, "main"), false);
  });
});

describe("rootTracksPath", () => {
  it("跟踪的路径返回 true", async () => {
    const repo = await fixture.repo("tracks-yes");
    assert.equal(await rootTracksPath(nodeExec, repo, "a.txt"), true);
  });

  it("未跟踪的嵌套目录返回 false", async () => {
    const repo = await fixture.repo("tracks-no");
    mkdirSync(join(repo, "untracked-child"), { recursive: true });
    writeFileSync(join(repo, "untracked-child", "n.txt"), "n\n");
    assert.equal(await rootTracksPath(nodeExec, repo, "untracked-child"), false);
  });

  it("已提交的嵌套目录返回 true", async () => {
    const repo = await fixture.repo("tracks-nested", { nested: ["child"] });
    assert.equal(await rootTracksPath(nodeExec, repo, "child"), true);
  });
});

describe("currentBranch", () => {
  it("返回当前分支名", async () => {
    const repo = await fixture.repo("cur-branch");
    assert.equal(await currentBranch(nodeExec, repo), "main");
  });
});

describe("runGit 错误处理", () => {
  it("非仓库目录返回非零码而不抛错", async () => {
    const dir = join(fixture.root, "plain-dir");
    mkdirSync(dir, { recursive: true });
    const result = await runGit(nodeExec, dir, ["status"]);
    assert.notEqual(result.code, 0);
  });

  it("cwd 不存在时抛 GIT_CWD_MISSING", async () => {
    await assert.rejects(
      () => runGit(nodeExec, join(fixture.root, "missing-dir"), ["status"]),
      (error: unknown) => error instanceof GitError && error.code === "GIT_CWD_MISSING",
    );
  });
});
