import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { ensureDir } from "./fsx.ts";

/**
 * 根 worktree 的忽略清单：只列受管子仓库路径。
 * 源根仓库自己的 .gitignore 仍然生效，两者叠加，不重复搬运规则。
 */
export function renderIgnoreFile(relativeRepoPaths: string[]): string {
  const lines = [
    "# pi-workspace：根工作树内嵌套的独立仓库目录",
    "# 由插件生成，请勿手工编辑；内容在每次受管 Git 变更前刷新。",
    ...relativeRepoPaths
      .filter((path) => path !== ".")
      .map((path) => path.replaceAll("\\", "/"))
      .sort(),
    "",
  ];
  return lines.join("\n");
}

export function ignoreFileFor(agentDir: string, sessionId: string): string {
  return join(agentDir, "workspace-manager", "ignore", `${sessionId}.gitignore`);
}

export interface RefreshResult {
  file: string;
  changed: boolean;
}

/**
 * 写入（必要时重写）忽略文件。内容未变时不写盘，避免每次命令都改 mtime。
 */
export function refreshIgnoreFile(
  agentDir: string,
  sessionId: string,
  relativeRepoPaths: string[],
): RefreshResult {
  const file = ignoreFileFor(agentDir, sessionId);
  const content = renderIgnoreFile(relativeRepoPaths);
  const changed = !existsSync(file) || readFileSync(file, "utf8") !== content;
  if (changed) {
    ensureDir(dirname(file));
    writeFileSync(file, content, "utf8");
  }
  return { file, changed };
}

/**
 * 忽略文件与清单是否已不一致（例如新增了仓库但还没刷新）。
 * status 用它报告滞后，只读不修。
 */
export function isIgnoreFileStale(
  agentDir: string,
  sessionId: string,
  relativeRepoPaths: string[],
): boolean {
  const file = ignoreFileFor(agentDir, sessionId);
  if (!existsSync(file)) {
    return true;
  }
  return readFileSync(file, "utf8") !== renderIgnoreFile(relativeRepoPaths);
}
