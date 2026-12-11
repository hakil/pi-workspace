import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  FsError,
  atomicWrite,
  exclusiveCreate,
  isNonEmptyDir,
  readJson,
  writeJson,
} from "../src/core/fsx.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-fsx-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("exclusiveCreate", () => {
  it("首次创建成功并写入内容", () => {
    const file = join(dir, "lock");
    exclusiveCreate(file, "token-1");
    assert.equal(readFileSync(file, "utf8"), "token-1");
  });

  it("目标已存在时抛 EXISTS，且不覆盖原内容", () => {
    const file = join(dir, "lock");
    exclusiveCreate(file, "first");
    assert.throws(
      () => exclusiveCreate(file, "second"),
      (error: unknown) => error instanceof FsError && error.code === "EXISTS",
    );
    assert.equal(readFileSync(file, "utf8"), "first");
  });

  it("父目录不存在时自动创建", () => {
    const file = join(dir, "a", "b", "lock");
    exclusiveCreate(file, "x");
    assert.equal(readFileSync(file, "utf8"), "x");
  });
});

describe("atomicWrite", () => {
  it("覆盖已有文件", () => {
    const file = join(dir, "manifest.json");
    writeFileSync(file, "old");
    atomicWrite(file, "new");
    assert.equal(readFileSync(file, "utf8"), "new");
  });

  it("成功后不留下临时文件", () => {
    const file = join(dir, "manifest.json");
    atomicWrite(file, "payload");
    assert.deepEqual(readdirSync(dir), ["manifest.json"]);
  });
});

describe("readJson / writeJson", () => {
  it("文件不存在返回 undefined", () => {
    assert.equal(readJson(join(dir, "missing.json")), undefined);
  });

  it("读写往返", () => {
    const file = join(dir, "data.json");
    writeJson(file, { version: 1, values: [1, 2] });
    assert.deepEqual(readJson(file), { version: 1, values: [1, 2] });
  });

  it("非法 JSON 抛 JSON_INVALID 并带上文件路径", () => {
    const file = join(dir, "broken.json");
    writeFileSync(file, "{ not json");
    assert.throws(
      () => readJson(file),
      (error: unknown) =>
        error instanceof FsError &&
        error.code === "JSON_INVALID" &&
        error.message.includes(file),
    );
  });
});

describe("isNonEmptyDir", () => {
  it("不存在返回 false", () => {
    assert.equal(isNonEmptyDir(join(dir, "nope")), false);
  });

  it("空目录返回 false", () => {
    const empty = join(dir, "empty");
    atomicWrite(join(empty, ".keep"), "");
    rmSync(join(empty, ".keep"));
    assert.equal(isNonEmptyDir(empty), false);
  });

  it("有内容返回 true", () => {
    atomicWrite(join(dir, "full", "file"), "x");
    assert.equal(isNonEmptyDir(join(dir, "full")), true);
  });
});
