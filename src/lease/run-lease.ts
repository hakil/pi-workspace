import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { FsError, exclusiveCreate } from "../core/fsx.ts";

export type LeaseErrorCode =
  | "LEASE_HELD"
  | "LEASE_NOT_OWNER"
  | "LEASE_BROKEN"
  | "LEASE_ALREADY_HELD";

export class LeaseError extends Error {
  readonly code: LeaseErrorCode;
  readonly file: string;
  readonly holderPid?: number;

  constructor(code: LeaseErrorCode, file: string, message: string, holderPid?: number) {
    super(message);
    this.name = "LeaseError";
    this.code = code;
    this.file = file;
    this.holderPid = holderPid;
  }
}

export type LeaseState =
  | { kind: "free" }
  | { kind: "held"; pid: number; token: string; startedAt: number; self: boolean }
  | { kind: "stale"; pid: number; token: string; startedAt: number }
  | { kind: "broken"; reason: string };

interface LeaseRecord {
  pid: number;
  token: string;
  startedAt: number;
  acquiredAt: number;
}

export function leaseFileFor(agentDir: string, sessionId: string): string {
  return join(agentDir, "workspace-manager", "leases", `${sessionId}.lock`);
}

/** 本进程启动时刻（毫秒）。用于判定持锁者是同一个进程还是 PID 复用。 */
export function processStartedAt(): number {
  return Date.now() - Math.round(process.uptime() * 1000);
}

export function readLease(file: string): LeaseState {
  if (!existsSync(file)) {
    return { kind: "free" };
  }
  let raw: string;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch (error) {
    return { kind: "broken", reason: `无法读取锁文件：${errorMessage(error)}` };
  }
  if (raw.length === 0) {
    return { kind: "broken", reason: "锁文件为空" };
  }
  let record: Partial<LeaseRecord>;
  try {
    record = JSON.parse(raw) as Partial<LeaseRecord>;
  } catch {
    return { kind: "broken", reason: `锁文件不是合法 JSON：${raw.slice(0, 80)}` };
  }
  if (
    typeof record.pid !== "number" ||
    typeof record.token !== "string" ||
    typeof record.startedAt !== "number"
  ) {
    return { kind: "broken", reason: "锁文件缺少 pid / token / startedAt" };
  }
  const alive = isProcessAlive(record.pid);
  const sameProcess =
    record.pid === process.pid && Math.abs(record.startedAt - processStartedAt()) < 2000;
  if (alive && sameProcess) {
    return { kind: "held", pid: record.pid, token: record.token, startedAt: record.startedAt, self: true };
  }
  if (alive) {
    return { kind: "held", pid: record.pid, token: record.token, startedAt: record.startedAt, self: false };
  }
  return { kind: "stale", pid: record.pid, token: record.token, startedAt: record.startedAt };
}

/**
 * 排他获取租约。成功返回 token。
 * 已存在时按持有者状态分别报错；不自动抢占 stale 锁——那是 recover 的职责。
 */
export function acquireLease(file: string, now = Date.now()): string {
  const token = randomUUID();
  const record: LeaseRecord = {
    pid: process.pid,
    token,
    startedAt: processStartedAt(),
    acquiredAt: now,
  };
  try {
    exclusiveCreate(file, `${JSON.stringify(record, null, 2)}\n`);
    return token;
  } catch (error) {
    if (!(error instanceof FsError) || error.code !== "EXISTS") {
      throw error;
    }
  }
  const state = readLease(file);
  if (state.kind === "held" && state.self) {
    throw new LeaseError("LEASE_ALREADY_HELD", file, `本进程已持有该租约：${file}`);
  }
  if (state.kind === "held") {
    throw new LeaseError(
      "LEASE_HELD",
      file,
      `该会话正被另一个 Pi 进程使用（PID ${state.pid}），本进程不会写入。`,
      state.pid,
    );
  }
  if (state.kind === "stale") {
    throw new LeaseError(
      "LEASE_HELD",
      file,
      `该会话的租约属于已退出的进程（PID ${state.pid}）。不自动抢占，请用 recover 核实。`,
      state.pid,
    );
  }
  if (state.kind === "free") {
    // 排他创建失败但文件已消失：持有者恰好释放的竞态，让调用方重试
    throw new LeaseError(
      "LEASE_HELD",
      file,
      `该会话的租约刚被释放，请重试。`,
    );
  }
  throw new LeaseError("LEASE_BROKEN", file, `锁文件状态异常：${state.reason}`);
}

/** 只有持 token 者可释放。竞态下删不掉也不报错，交由调用方决定是否提示。 */
export function releaseLease(file: string, token: string): boolean {
  const state = readLease(file);
  if (state.kind === "free") {
    return true;
  }
  if (state.kind !== "held" && state.kind !== "stale") {
    return false;
  }
  if (state.token !== token) {
    return false;
  }
  rmSync(file, { force: true });
  return !existsSync(file);
}

export function assertOwnedBy(file: string, token: string): void {
  const state = readLease(file);
  const owned =
    (state.kind === "held" || state.kind === "stale") && state.token === token;
  if (!owned) {
    throw new LeaseError("LEASE_NOT_OWNER", file, `当前进程不持有该租约：${file}`);
  }
}

export function leaseMtime(file: string): number | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  return statSync(file).mtimeMs;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    // EPERM 表示进程存在但无权发信号，仍算活着
    return code === "EPERM";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
