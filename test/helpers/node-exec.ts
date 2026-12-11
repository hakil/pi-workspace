import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Exec } from "../../src/core/git.ts";

const run = promisify(execFile);

/**
 * 测试用的 exec 实现：与 pi.exec 语义对齐（不进 shell、返回 code 而不抛错）。
 * 生产路径必须用 pi.exec，不要用这个。
 */
export const nodeExec: Exec = async (command, args, options) => {
  try {
    const { stdout, stderr } = await run(command, args, {
      cwd: options?.cwd,
      timeout: options?.timeout,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
    });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: failed.stdout ?? "",
      stderr: failed.stderr || String(error),
      code: typeof failed.code === "number" ? failed.code : 1,
    };
  }
};
