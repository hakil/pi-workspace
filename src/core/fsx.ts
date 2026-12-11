import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * 文件系统层错误。code 是调用方要分支处理的稳定标识，不要把 message 当判据。
 */
export class FsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FsError";
    this.code = code;
  }
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

/**
 * 排他创建：目标已存在时抛 FsError("EXISTS")，绝不覆盖。
 * 锁文件必须走这里，不能用默认写入模式（Windows 上会静默覆盖他人锁）。
 */
export function exclusiveCreate(file: string, content: string): void {
  ensureDir(dirname(file));
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      throw new FsError("EXISTS", `目标已存在：${file}`);
    }
    throw error;
  }
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/**
 * 原子写：同目录临时文件写完后 rename 覆盖目标。
 * rename 前任何失败都不会留下半截目标文件。
 */
export function atomicWrite(file: string, content: string): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(tmp, "wx");
    try {
      writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 临时文件清理失败不掩盖原始错误
    }
    throw error;
  }
}

export function readJson<T>(file: string): T | undefined {
  if (!existsSync(file)) {
    return undefined;
  }
  const raw = readFileSync(file, "utf8");
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new FsError("JSON_INVALID", `${file} 不是合法 JSON：${errorMessage(error)}`);
  }
}

export function writeJson(file: string, value: unknown): void {
  atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** 目录存在且非空。清空检查靠它，不要用 readdir 的返回值判断存在性。 */
export function isNonEmptyDir(dir: string): boolean {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return false;
  }
  return readdirSync(dir).length > 0;
}

export function isFile(file: string): boolean {
  return existsSync(file) && statSync(file).isFile();
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
