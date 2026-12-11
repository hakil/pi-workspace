import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  LeaseError,
  acquireLease,
  leaseFileFor,
  processStartedAt,
  readLease,
  releaseLease,
} from "../src/lease/run-lease.ts";

const SESSION = "01a2401a-8107-7530-9c3e-6710d8917e08";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-lease-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof LeaseError) {
      return error.code;
    }
    throw error;
  }
  return "NO_THROW";
}

describe("leaseFileFor", () => {
  it("落在 workspace-manager/leases 下", () => {
    assert.equal(
      leaseFileFor(dir, SESSION),
      join(dir, "workspace-manager", "leases", `${SESSION}.lock`),
    );
  });
});

describe("processStartedAt", () => {
  it("早于当前时间且不过分早", () => {
    const started = processStartedAt();
    const now = Date.now();
    assert.ok(started <= now);
    assert.ok(now - started < 60_000);
  });
});

describe("acquireLease", () => {
  it("首次获取成功并写入自身 pid", () => {
    const file = leaseFileFor(dir, SESSION);
    const token = acquireLease(file);
    const state = readLease(file);
    assert.equal(state.kind, "held");
    if (state.kind === "held") {
      assert.equal(state.token, token);
      assert.equal(state.pid, process.pid);
      assert.equal(state.self, true);
    }
  });

  it("本进程重复获取报 LEASE_ALREADY_HELD", () => {
    const file = leaseFileFor(dir, SESSION);
    acquireLease(file);
    assert.equal(codeOf(() => acquireLease(file)), "LEASE_ALREADY_HELD");
  });

  it("他人持有时报 LEASE_HELD 并带 pid", () => {
    const file = leaseFileFor(dir, SESSION);
    // 用一个确定存活的其他进程（父进程）冒充持有者
    const otherPid = process.ppid;
    const record = { pid: otherPid, token: "other-token", startedAt: 1, acquiredAt: 1 };
    mkdirSync(join(dir, "workspace-manager", "leases"), { recursive: true });
    writeFileSync(file, JSON.stringify(record));
    try {
      acquireLease(file);
      assert.fail("应当抛错");
    } catch (error) {
      assert.ok(error instanceof LeaseError);
      assert.equal(error.code, "LEASE_HELD");
      assert.equal(error.holderPid, otherPid);
    }
  });

  it("持有进程已退出时报 LEASE_HELD 且不自动抢占", () => {
    const file = leaseFileFor(dir, SESSION);
    mkdirSync(join(dir, "workspace-manager", "leases"), { recursive: true });
    writeFileSync(file, JSON.stringify({ pid: 999_999, token: "dead", startedAt: 1, acquiredAt: 1 }));
    try {
      acquireLease(file);
      assert.fail("应当抛错");
    } catch (error) {
      assert.ok(error instanceof LeaseError);
      assert.equal(error.code, "LEASE_HELD");
      assert.match(error.message, /recover/);
    }
  });

  it("锁文件损坏时报 LEASE_BROKEN", () => {
    const file = leaseFileFor(dir, SESSION);
    mkdirSync(join(dir, "workspace-manager", "leases"), { recursive: true });
    writeFileSync(file, "not json");
    assert.equal(codeOf(() => acquireLease(file)), "LEASE_BROKEN");
  });
});

describe("releaseLease", () => {
  it("持有者释放成功", () => {
    const file = leaseFileFor(dir, SESSION);
    const token = acquireLease(file);
    assert.equal(releaseLease(file, token), true);
    assert.equal(readLease(file).kind, "free");
  });

  it("token 不符时拒绝释放", () => {
    const file = leaseFileFor(dir, SESSION);
    acquireLease(file);
    assert.equal(releaseLease(file, "wrong-token"), false);
    assert.equal(readLease(file).kind, "held");
  });

  it("锁不存在时视为已释放", () => {
    assert.equal(releaseLease(leaseFileFor(dir, SESSION), "any"), true);
  });
});

describe("readLease", () => {
  it("文件不存在返回 free", () => {
    assert.equal(readLease(leaseFileFor(dir, SESSION)).kind, "free");
  });

  it("空文件返回 broken", () => {
    const file = leaseFileFor(dir, SESSION);
    mkdirSync(join(dir, "workspace-manager", "leases"), { recursive: true });
    writeFileSync(file, "  ");
    assert.equal(readLease(file).kind, "broken");
  });
});
