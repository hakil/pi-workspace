import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { readGitRepoName } from "../src/core/discover.ts";
import { createFixture, git, type Fixture } from "./helpers/fixture.ts";
import { nodeExec } from "./helpers/node-exec.ts";

let fixture: Fixture;

before(() => {
  fixture = createFixture();
});

after(() => {
  fixture.cleanup();
});

async function repoWithRemote(name: string, url: string): Promise<string> {
  const repo = await fixture.repo(name);
  await git(nodeExec, repo, ["remote", "add", "origin", url]);
  return repo;
}

describe("readGitRepoName", () => {
  it("https URL 取最后一段并去掉 .git", async () => {
    const repo = await repoWithRemote("rn-https", "https://git.example.com/javaers/caidailian-risk.git");
    assert.equal(await readGitRepoName(nodeExec, repo), "caidailian-risk");
  });

  it("ssh URL 同样处理", async () => {
    const repo = await repoWithRemote("rn-ssh", "git@github.com:hakil/caidailian-material.git");
    assert.equal(await readGitRepoName(nodeExec, repo), "caidailian-material");
  });

  it("无 .git 后缀也能解析", async () => {
    const repo = await repoWithRemote("rn-nosuffix", "https://git.example.com/group/repo-name");
    assert.equal(await readGitRepoName(nodeExec, repo), "repo-name");
  });

  it("git 名与目录名不一致时以 git 名为准", async () => {
    const repo = await repoWithRemote(
      "rn-mismatch",
      "https://git.example.com/acuwitchain/project-bj-fuhuagongyinglian-dataapi.git",
    );
    assert.equal(
      await readGitRepoName(nodeExec, repo),
      "project-bj-fuhuagongyinglian-dataapi",
    );
  });

  it("没有 remote 时返回 undefined", async () => {
    const repo = await fixture.repo("rn-noremote");
    assert.equal(await readGitRepoName(nodeExec, repo), undefined);
  });

  it("非仓库目录返回 undefined", async () => {
    const plain = join(fixture.root, "rn-plain");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, "x.txt"), "x");
    assert.equal(await readGitRepoName(nodeExec, plain), undefined);
  });
});
