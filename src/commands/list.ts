import { existsSync } from "node:fs";

import { listManifestFiles, parseManifest, type ManifestPhase, type WorkspaceManifest } from "../core/manifest.ts";
import { readFileSync } from "node:fs";

export interface WorkspaceSummary {
  id: string;
  label: string;
  phase: ManifestPhase;
  projectId: string;
  repoCount: number;
  workspaceRoot: string;
  sessionFile: string | null;
  sessionFileExists: boolean;
  /** 清单存在但工作区目录已消失 */
  broken: boolean;
  /** 读取或校验失败的清单，只出现在 list 里 */
  error?: string;
}

function toSummary(manifest: WorkspaceManifest): WorkspaceSummary {
  return {
    id: manifest.id,
    label: manifest.label,
    phase: manifest.phase,
    projectId: manifest.projectId,
    repoCount: manifest.repositories.length,
    workspaceRoot: manifest.workspaceRoot,
    sessionFile: manifest.sessionFile,
    sessionFileExists: manifest.sessionFile ? existsSync(manifest.sessionFile) : false,
    broken: !existsSync(manifest.workspaceRoot),
  };
}

/**
 * 列出全部工作区。不读 Git，不碰锁——只反映清单与目录存在性。
 * 单个清单损坏不影响其他清单的展示。
 */
export function listWorkspaces(agentDir: string, options?: { includeArchived?: boolean }): WorkspaceSummary[] {
  const includeArchived = options?.includeArchived ?? false;
  const summaries: WorkspaceSummary[] = [];
  for (const file of listManifestFiles(agentDir)) {
    try {
      const manifest = parseManifest(JSON.parse(readFileSync(file, "utf8")), file);
      if (!includeArchived && manifest.phase === "archived") {
        continue;
      }
      summaries.push(toSummary(manifest));
    } catch (error) {
      summaries.push({
        id: file.replace(/^.*[\\/]/, "").replace(/\.json$/, ""),
        label: "<无法读取>",
        phase: "ready",
        projectId: "?",
        repoCount: 0,
        workspaceRoot: "?",
        sessionFile: null,
        sessionFileExists: false,
        broken: true,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return summaries.sort((a, b) => a.id.localeCompare(b.id));
}

export function formatList(summaries: WorkspaceSummary[]): string[] {
  if (summaries.length === 0) {
    return ["没有工作区。用 /workspace create <名称> 创建。"];
  }
  const header = ["ID", "阶段", "仓库", "会话文件", "名称"];
  const rows = summaries.map((summary) => [
    summary.id.slice(0, 8),
    summary.broken ? `${summary.phase} (目录缺失)` : summary.phase,
    summary.repoCount.toString(),
    summary.sessionFileExists ? "有" : "无",
    summary.label,
  ]);
  const widths = header.map((cell, index) =>
    Math.max(cell.length, ...rows.map((row) => row[index].length)),
  );
  const pad = (cells: string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index])).join("  ");
  const lines = [pad(header), widths.map((width) => "-".repeat(width)).join("  ")];
  for (const row of rows) {
    lines.push(pad(row));
  }
  const broken = summaries.filter((summary) => summary.broken);
  if (broken.length > 0) {
    lines.push("", `目录缺失（清单仍在）：${broken.map((summary) => summary.id.slice(0, 8)).join(", ")}`);
  }
  const failed = summaries.filter((summary) => summary.error);
  if (failed.length > 0) {
    lines.push("", "无法读取的清单：");
    for (const summary of failed) {
      lines.push(`  ${summary.id}: ${summary.error}`);
    }
  }
  return lines;
}
