import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  LockError,
  acquireProjectLock,
  projectLockFileFor,
  releaseProjectLock,
  withProjectLock,
} from "../src/lease/project-lock.ts";

const PROJECT = "caidailian";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-lock-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof LockError) {
      return error.code;
    }
    throw error;
  }
  return "NO_THROW";
}

describe("projectLockFileFor", () => {
  it("落在 workspace-manager/locks 下", () => {
    assert.equal(
      projectLockFileFor(dir, PROJECT),
      join(dir, "workspace-manager", "locks", `${PROJECT}.lock`),
    );
  });
});

describe("acquireProjectLock", () => {
  it("首次获取成功", () => {
    const handle = acquireProjectLock(dir, PROJECT, "create");
    assert.equal(handle.projectId, PROJECT);
    assert.ok(handle.token.length > 0);
  });

  it("同进程重复获取报 LOCK_BUSY", () => {
    acquireProjectLock(dir, PROJECT, "create");
    assert.equal(codeOf(() => acquireProjectLock(dir, PROJECT, "create")), "LOCK_BUSY");
  });

  it("他人持有时报 LOCK_BUSY 并说明用途", () => {
    const file = projectLockFileFor(dir, PROJECT);
    mkdirSync(join(dir, "workspace-manager", "locks"), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ pid: process.ppid, token: "t", startedAt: 1, purpose: "abandon" }),
    );
    try {
      acquireProjectLock(dir, PROJECT, "create");
      assert.fail("应当抛错");
    } catch (error) {
      assert.ok(error instanceof LockError);
      assert.equal(error.code, "LOCK_BUSY");
      assert.match(error.message, /abandon/);
    }
  });

  it("锁文件损坏报 LOCK_BROKEN", () => {
    const file = projectLockFileFor(dir, PROJECT);
    mkdirSync(join(dir, "workspace-manager", "locks"), { recursive: true });
    writeFileSync(file, "{");
    assert.equal(codeOf(() => acquireProjectLock(dir, PROJECT, "x")), "LOCK_BROKEN");
  });

  it("不同项目互不影响", () => {
    acquireProjectLock(dir, "a", "create");
    const other = acquireProjectLock(dir, "b", "create");
    assert.equal(other.projectId, "b");
  });
});

describe("releaseProjectLock", () => {
  it("持有者释放成功", () => {
    const handle = acquireProjectLock(dir, PROJECT, "create");
    assert.equal(releaseProjectLock(handle), true);
    // 释放后可再次获取
    const again = acquireProjectLock(dir, PROJECT, "create");
    assert.equal(again.projectId, PROJECT);
  });

  it("token 不符时抛 LOCK_NOT_OWNER", () => {
    const handle = acquireProjectLock(dir, PROJECT, "create");
    assert.equal(
      codeOf(() => releaseProjectLock({ ...handle, token: "wrong" })),
      "LOCK_NOT_OWNER",
    );
  });
});

describe("withProjectLock", () => {
  it("成功时返回值并释放锁", () => {
    const result = withProjectLock(dir, PROJECT, "create", () => 42);
    assert.equal(result, 42);
    const handle = acquireProjectLock(dir, PROJECT, "create");
    assert.equal(handle.projectId, PROJECT);
  });

  it("抛错时仍释放锁并保留原始错误", () => {
    assert.throws(
      () =>
        withProjectLock(dir, PROJECT, "create", () => {
          throw new Error("inner failure");
        }),
      /inner failure/,
    );
    const handle = acquireProjectLock(dir, PROJECT, "create");
    assert.equal(handle.projectId, PROJECT);
  });
});
