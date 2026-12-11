import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { makeWorkspaceConfig } from "../src/core/config.ts";
import {
  DiscoverError,
  discoverRepositories,
  findRepoConfig,
  resolveRepositories,
} from "../src/core/discover.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

let fixture: Fixture;

before(() => {
  fixture = createFixture();
});

after(() => {
  fixture.cleanup();
});

/** 建一个 sourceRoot，下面放若干子目录（部分是仓库，部分不是）。 */
async function makeSource(
  name: string,
  children: Array<{ dir: string; repo: boolean }>,
): Promise<string> {
  const root = await fixture.repo(name, { gitignore: [".pi/"] });
  for (const child of children) {
    const dir = join(root, child.dir);
    mkdirSync(dir, { recursive: true });
    if (!child.repo) {
      writeFileSync(join(dir, "plain.txt"), "x\n");
      continue;
    }
    await git(nodeExec, dir, ["init", "-q", "-b", "main"]);
    await git(nodeExec, dir, ["config", "user.email", "t@e.com"]);
    await git(nodeExec, dir, ["config", "user.name", "t"]);
    writeFileSync(join(dir, "f.txt"), "f\n");
    await git(nodeExec, dir, ["add", "-A"]);
    await git(nodeExec, dir, ["commit", "-qm", "init"]);
  }
  return root;
}

describe("discoverRepositories", () => {
  it("只识别独立仓库，跳过普通目录", async () => {
    const root = await makeSource("disc-basic", [
      { dir: "alpha", repo: true },
      { dir: "beta", repo: true },
      { dir: "docs", repo: false },
    ]);
    const found = await discoverRepositories(nodeExec, root);
    assert.deepEqual(found.map((entry) => entry.path), ["alpha", "beta"]);
  });

  it("跳过点开头目录与 node_modules", async () => {
    const root = await makeSource("disc-skip", [
      { dir: "alpha", repo: true },
      { dir: "node_modules", repo: true },
      { dir: ".hidden", repo: true },
    ]);
    const found = await discoverRepositories(nodeExec, root);
    assert.deepEqual(found.map((entry) => entry.path), ["alpha"]);
  });

  it("目录里有 .git 但不是仓库根时跳过", async () => {
    const root = await makeSource("disc-nested", [{ dir: "alpha", repo: true }]);
    // 在 alpha 里造一个子目录，克隆式的 .git 文件会让它看起来像仓库
    const inner = join(root, "alpha", "inner");
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(inner, ".git"), "gitdir: ../../.git/worktrees/fake\n");
    const found = await discoverRepositories(nodeExec, root);
    assert.deepEqual(found.map((entry) => entry.path), ["alpha"], "inner 不是仓库根，应被跳过");
  });

  it("sourceRoot 不存在时报 DISCOVER_FAILED", async () => {
    await assert.rejects(
      () => discoverRepositories(nodeExec, join(fixture.root, "no-such-root")),
      (error: unknown) => error instanceof DiscoverError && error.code === "DISCOVER_FAILED",
    );
  });

  it("结果按名称排序", async () => {
    const root = await makeSource("disc-sort", [
      { dir: "zeta", repo: true },
      { dir: "alpha", repo: true },
    ]);
    const found = await discoverRepositories(nodeExec, root);
    assert.deepEqual(found.map((entry) => entry.path), ["alpha", "zeta"]);
  });
});

describe("resolveRepositories", () => {
  it("自动发现 + 默认值合成", async () => {
    const root = await makeSource("res-defaults", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root, defaults: { baseRef: "HEAD", integrationRef: "dev" } });
    const repos = await resolveRepositories(nodeExec, config);
    // 项目根本身是 Git 仓库 → 自动包含根仓库，排在首位
    assert.deepEqual(repos.map((repo) => repo.path), [".", "alpha"]);
    assert.equal(repos[0]?.baseRef, "HEAD");
    assert.equal(repos[1]?.integrationRef, "dev");
  });

  it("未写 defaults 时 integrationRef 为 null", async () => {
    const root = await makeSource("res-nodefaults", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root });
    const repos = await resolveRepositories(nodeExec, config);
    assert.equal(
      repos.every((repo) => repo.integrationRef === null),
      true,
      "未写 defaults 时每个仓库的 integrationRef 都应为 null",
    );
  });

  it("根仓库自动包含，无需写配置", async () => {
    const root = await makeSource("res-root-auto", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root });
    const repos = await resolveRepositories(nodeExec, config);
    assert.equal(repos.length, 2);
    assert.equal(repos[0]?.path, ".");
    assert.equal(repos[1]?.path, "alpha");
  });

  it("配置里写 path:\".\" 可以覆盖根仓库的 id", async () => {
    const root = await makeSource("res-root-override", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({
      projectRoot: root,
      repositories: [{ id: "aggregator", path: "." }],
    });
    const repos = await resolveRepositories(nodeExec, config);
    assert.equal(repos[0]?.id, "aggregator");
    assert.equal(repos[0]?.path, ".");
  });

  it("可以排除根仓库", async () => {
    const root = await makeSource("res-root-exclude", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({
      projectRoot: root,
      repositories: [{ id: "whatever", path: ".", exclude: true }],
    });
    const repos = await resolveRepositories(nodeExec, config);
    assert.deepEqual(repos.map((repo) => repo.path), ["alpha"]);
  });

  it("仓库条目覆盖默认值", async () => {
    const root = await makeSource("res-override", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root, defaults: { baseRef: "HEAD", integrationRef: "dev" },
          repositories: [{ id: "alpha", baseRef: "main", integrationRef: "release" }] });
    const repos = await resolveRepositories(nodeExec, config);
    const alpha = repos.find((repo) => repo.path === "alpha");
    assert.equal(alpha?.baseRef, "main");
    assert.equal(alpha?.integrationRef, "release");
  });

  it("id 可以与目录名不同（path 显式指定）", async () => {
    const root = await makeSource("res-alias", [{ dir: "caidailian-risk", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root, repositories: [{ id: "risk", path: "caidailian-risk" }] });
    const repos = await resolveRepositories(nodeExec, config);
    assert.deepEqual(
      repos.filter((repo) => repo.path !== ".").map((repo) => [repo.id, repo.path]),
      [["risk", "caidailian-risk"]],
    );
  });

  it("exclude 把发现的仓库踢掉", async () => {
    const root = await makeSource("res-exclude", [
      { dir: "alpha", repo: true },
      { dir: "external", repo: true },
    ]);
    const config = makeWorkspaceConfig({ projectRoot: root, repositories: [{ id: "external", exclude: true }] });
    const repos = await resolveRepositories(nodeExec, config);
    assert.deepEqual(repos.map((repo) => repo.path), [".", "alpha"]);
  });

  it("exclude 可以指向不存在的目录而不报错", async () => {
    const root = await makeSource("res-exclude-ghost", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root, repositories: [{ id: "ghost", exclude: true }] });
    const repos = await resolveRepositories(nodeExec, config);
    assert.deepEqual(repos.map((repo) => repo.path), [".", "alpha"]);
  });

  it("配置里的仓库找不到对应目录时报错", async () => {
    const root = await makeSource("res-unmatched", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root, repositories: [{ id: "typo", path: "typo" }] });
    await assert.rejects(
      () => resolveRepositories(nodeExec, config),
      (error: unknown) =>
        error instanceof DiscoverError && error.code === "DISCOVER_OVERRIDE_UNMATCHED",
    );
  });

  it("一个子仓库都没发现时仍保留根仓库", async () => {
    const root = await makeSource("res-empty", [{ dir: "docs", repo: false }]);
    const config = makeWorkspaceConfig({ projectRoot: root });
    const repos = await resolveRepositories(nodeExec, config);
    assert.deepEqual(repos.map((repo) => repo.path), ["."]);
  });

  it("项目根不是 Git 仓库时不加根仓库，且无仓库时报错", async () => {
    // 临时目录不是仓库
    const plain = join(fixture.root, `res-plain-${Date.now()}`);
    mkdirSync(join(plain, "docs"), { recursive: true });
    const config = makeWorkspaceConfig({ projectRoot: plain });
    await assert.rejects(
      () => resolveRepositories(nodeExec, config),
      (error: unknown) => error instanceof DiscoverError && error.code === "DISCOVER_FAILED",
    );
  });

  it("复用已有发现结果，不重复扫描", async () => {
    const root = await makeSource("res-cached", [{ dir: "alpha", repo: true }]);
    const config = makeWorkspaceConfig({ projectRoot: root });
    const repos = await resolveRepositories(nodeExec, config, {
      discovered: [{ id: "alpha", path: "alpha" }],
    });
    assert.deepEqual(repos.map((repo) => repo.path), [".", "alpha"]);
  });
});

describe("findRepoConfig", () => {
  it("按 id 找到", () => {
    const repos = [
      { id: "a", path: "a", baseRef: "HEAD", integrationRef: null },
      { id: "b", path: "b", baseRef: "HEAD", integrationRef: null },
    ];
    assert.equal(findRepoConfig(repos, "b")?.path, "b");
  });

  it("找不到返回 undefined", () => {
    assert.equal(findRepoConfig([], "x"), undefined);
  });
});
