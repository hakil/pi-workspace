import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Exec } from "../../src/core/git.ts";
import { nodeExec } from "./node-exec.ts";

/** 一次性测试仓库集合，结束必须清理。 */
export interface Fixture {
  root: string;
  repo(name: string, options?: { gitignore?: string[]; nested?: string[] }): Promise<string>;
  cleanup(): void;
}

export function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "pi-workspace-git-"));
  const created: string[] = [];
  let counter = 0;

  return {
    root,
    async repo(name, options) {
      // 同一测试文件内多次调用可能重名：加序号保证目录唯一
      const unique = `${name}-${++counter}`;
      const dir = join(root, unique);
      mkdirSync(dir, { recursive: true });
      created.push(dir);
      await git(nodeExec, dir, ["init", "-q", "-b", "main"]);
      await git(nodeExec, dir, ["config", "user.email", "test@example.com"]);
      await git(nodeExec, dir, ["config", "user.name", "test"]);
      writeFileSync(join(dir, "a.txt"), "a\n");
      if (options?.gitignore) {
        writeFileSync(join(dir, ".gitignore"), `${options.gitignore.join("\n")}\n`);
      }
      for (const nested of options?.nested ?? []) {
        mkdirSync(join(dir, nested), { recursive: true });
        writeFileSync(join(dir, nested, "n.txt"), "n\n");
      }
      await git(nodeExec, dir, ["add", "-A"]);
      await git(nodeExec, dir, ["commit", "-qm", "init"]);
      return dir;
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function git(exec: Exec, cwd: string, args: string[]): Promise<string> {
  const result = await exec("git", args, { cwd });
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} 失败：${result.stderr}`);
  }
  return result.stdout;
}

export function abs(p: string): string {
  return resolve(p).replaceAll("\\", "/");
}
