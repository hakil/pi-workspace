import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { FsError, exclusiveCreate } from "../core/fsx.ts";
import { processStartedAt } from "./run-lease.ts";

export type LockErrorCode = "LOCK_BUSY" | "LOCK_BROKEN" | "LOCK_NOT_OWNER";

export class LockError extends Error {
  readonly code: LockErrorCode;
  readonly file: string;
  readonly holderPid?: number;

  constructor(code: LockErrorCode, file: string, message: string, holderPid?: number) {
    super(message);
    this.name = "LockError";
    this.code = code;
    this.file = file;
    this.holderPid = holderPid;
  }
}

interface LockRecord {
  pid: number;
  token: string;
  startedAt: number;
  purpose: string;
}

export function projectLockFileFor(agentDir: string, projectId: string): string {
  return join(agentDir, "workspace-manager", "locks", `${projectId}.lock`);
}

/**
 * 短超时获取项目锁。失败即报告占用者，不做重试循环——
 * 重试会把「另一个 Pi 正在改同一项目」伪装成卡顿。
 */
export function acquireProjectLock(agentDir: string, projectId: string, purpose: string): LockHandle {
  const file = projectLockFileFor(agentDir, projectId);
  const token = `${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const record: LockRecord = {
    pid: process.pid,
    token,
    startedAt: processStartedAt(),
    purpose,
  };
  try {
    exclusiveCreate(file, `${JSON.stringify(record, null, 2)}\n`);
    return { file, token, projectId };
  } catch (error) {
    if (!(error instanceof FsError) || error.code !== "EXISTS") {
      throw error;
    }
  }
  const holder = readLock(file);
  if (holder.kind === "broken") {
    throw new LockError("LOCK_BROKEN", file, `项目锁状态异常：${holder.reason}`);
  }
  if (holder.kind === "free") {
    // 刚排他创建失败，但读的时候文件已经没了：别的进程恰好释放。
    // 不递归重试，交给调用方再发一次命令——重试循环会把“另一个 Pi 在改同一项目”伪装成卡顿。
    throw new LockError(
      "LOCK_BUSY",
      file,
      `项目 ${projectId} 的锁刚被释放，请重试。`,
    );
  }
  if (holder.kind === "held") {
    throw new LockError(
      "LOCK_BUSY",
      file,
      `项目 ${projectId} 正被另一个操作占用（PID ${holder.pid}，${holder.purpose}），请稍后重试。`,
      holder.pid,
    );
  }
  throw new LockError(
    "LOCK_BUSY",
    file,
    `项目 ${projectId} 的项目锁属于已退出的进程（PID ${holder.pid}）。不自动抢占，请用 recover 核实。`,
    holder.pid,
  );
}

export interface LockHandle {
  file: string;
  token: string;
  projectId: string;
}

export function releaseProjectLock(handle: LockHandle): boolean {
  const holder = readLock(handle.file);
  if (holder.kind === "free") {
    return true;
  }
  if (holder.kind !== "held" && holder.kind !== "stale") {
    return false;
  }
  if (holder.token !== handle.token) {
    throw new LockError(
      "LOCK_NOT_OWNER",
      handle.file,
      `当前进程不持有项目 ${handle.projectId} 的锁，拒绝释放。`,
    );
  }
  rmSync(handle.file, { force: true });
  return !existsSync(handle.file);
}

/** 在锁内执行。无论成功失败都释放；失败时保留原始错误。 */
export function withProjectLock<T>(
  agentDir: string,
  projectId: string,
  purpose: string,
  fn: () => T,
): T {
  const handle = acquireProjectLock(agentDir, projectId, purpose);
  try {
    return fn();
  } finally {
    releaseProjectLock(handle);
  }
}

type LockState =
  | { kind: "free" }
  | { kind: "held"; pid: number; token: string; purpose: string }
  | { kind: "stale"; pid: number; token: string; purpose: string }
  | { kind: "broken"; reason: string };

function readLock(file: string): LockState {
  if (!existsSync(file)) {
    return { kind: "free" };
  }
  let raw: string;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch (error) {
    return { kind: "broken", reason: errorMessage(error) };
  }
  if (raw.length === 0) {
    return { kind: "broken", reason: "锁文件为空" };
  }
  let record: Partial<LockRecord>;
  try {
    record = JSON.parse(raw) as Partial<LockRecord>;
  } catch {
    return { kind: "broken", reason: `锁文件不是合法 JSON：${raw.slice(0, 80)}` };
  }
  if (
    typeof record.pid !== "number" ||
    typeof record.token !== "string" ||
    typeof record.purpose !== "string"
  ) {
    return { kind: "broken", reason: "锁文件缺少 pid / token / purpose" };
  }
  const sameProcess = record.pid === process.pid;
  if (sameProcess) {
    return { kind: "held", pid: record.pid, token: record.token, purpose: record.purpose };
  }
  if (isProcessAlive(record.pid)) {
    return { kind: "held", pid: record.pid, token: record.token, purpose: record.purpose };
  }
  return { kind: "stale", pid: record.pid, token: record.token, purpose: record.purpose };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
