import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { boolFlag, firstFlag, listFlag, parseArgs } from "../src/commands/args.ts";

describe("parseArgs", () => {
  it("--flag=value 形式", () => {
    const { positional, flags } = parseArgs("create name --repos=risk,loan");
    assert.deepEqual(positional, ["create", "name"]);
    assert.deepEqual(flags.repos, ["risk,loan"]);
  });

  it("--flag value 形式（曾静默失效的写法）", () => {
    const { positional, flags } = parseArgs("create name --repos risk,loan");
    assert.deepEqual(positional, ["create", "name"], "risk,loan 不能被当成位置参数");
    assert.deepEqual(flags.repos, ["risk,loan"]);
  });

  it("布尔 flag 不带值", () => {
    const { positional, flags } = parseArgs("abandon abc --keep-branches");
    assert.deepEqual(positional, ["abandon", "abc"]);
    assert.deepEqual(flags["keep-branches"], [""]);
    assert.equal(boolFlag(flags, "keep-branches"), true);
  });

  it("连续两个布尔 flag", () => {
    const { flags } = parseArgs("list --archived --verbose");
    assert.equal(boolFlag(flags, "archived"), true);
    assert.equal(boolFlag(flags, "verbose"), true);
  });

  it("值后面跟另一个 flag", () => {
    const { positional, flags } = parseArgs("create name --base v1 --repos risk");
    assert.deepEqual(positional, ["create", "name"]);
    assert.deepEqual(flags.base, ["v1"]);
    assert.deepEqual(flags.repos, ["risk"]);
  });

  it("位置参数可以带空格分隔的多段", () => {
    const { positional } = parseArgs("create 我的 工作区");
    assert.deepEqual(positional, ["create", "我的", "工作区"]);
  });

  it("空串返回空结果", () => {
    const { positional, flags } = parseArgs("   ");
    assert.deepEqual(positional, []);
    assert.deepEqual(flags, {});
  });
});

describe("firstFlag", () => {
  it("返回第一个非空值", () => {
    assert.equal(firstFlag({ base: ["", "v1"] }, "base"), "v1");
  });

  it("未提供返回 undefined", () => {
    assert.equal(firstFlag({}, "base"), undefined);
  });

  it("只有空值返回 undefined", () => {
    assert.equal(firstFlag({ base: [""] }, "base"), undefined);
  });
});

describe("listFlag", () => {
  it("逗号分隔展开", () => {
    assert.deepEqual(listFlag({ repos: ["risk,loan"] }, "repos"), ["risk", "loan"]);
  });

  it("多个 flag 出现时合并", () => {
    assert.deepEqual(listFlag({ repos: ["risk", "loan"] }, "repos"), ["risk", "loan"]);
  });

  it("别名顺序优先", () => {
    assert.deepEqual(listFlag({ repo: ["a"], repos: ["b"] }, "repo", "repos"), ["a"]);
  });

  it("空值返回 undefined，不会退回全仓库", () => {
    assert.equal(listFlag({ repos: [""] }, "repos"), undefined);
  });

  it("未提供返回 undefined", () => {
    assert.equal(listFlag({}, "repos"), undefined);
  });
});

describe("boolFlag", () => {
  it("出现即 true", () => {
    assert.equal(boolFlag({ x: [""] }, "x"), true);
  });

  it("=true 也算 true", () => {
    assert.equal(boolFlag({ x: ["true"] }, "x"), true);
  });

  it("=false 不算", () => {
    assert.equal(boolFlag({ x: ["false"] }, "x"), false);
  });

  it("未出现为 false", () => {
    assert.equal(boolFlag({}, "x"), false);
  });
});
