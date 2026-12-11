import { execFile } from "node:child_process";

import type { Exec } from "./core/git.ts";

/**
 * 与 pi.exec 语义对齐的实现：不进 shell、返回退出码而不抛错。
 * 之所以不用 pi.exec：core/ 的命令层需要能脱离 Pi 单测。
 * 需要在 Pi 内运行时，把 index.ts 里的注入换成 pi.exec 即可。
 */
export const nodeExec: Exec = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options?.cwd,
        timeout: options?.timeout,
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : error
              ? 1
              : 0;
        resolve({
          stdout: stdout ?? "",
          stderr: stderr || (error ? String(error) : ""),
          code,
        });
      },
    );
  });
