import { existsSync } from "node:fs";

import { branchTip, inspectDirty, isAncestor, resolveRef, runGit, type DirtyReport, type Exec } from "../core/git.ts";
import type { ManifestRepository, WorkspaceManifest } from "../core/manifest.ts";
import { repoPathFor } from "./repo.ts";

export interface RepoReport {
  id: string;
  path: string;
  targetPath: string;
  branch: string;
  baseCommit: string;
  tip?: string;
  /** 相对基线的提交数 */
  ahead: number;
  /** 是否有未提交内容 */
  dirty: DirtyReport;
  /** 是否已并入 integrationRef */
  merged: boolean | null;
  /** 相对基线的改动统计 */
  diffStat?: string;
  problems: string[];
}

export interface FinishReport {
  manifest: WorkspaceManifest;
  repositories: RepoReport[];
  /** 全部仓库都无新提交且干净 */
  clean: boolean;
}

/**
 * 交付报告：只读。不 commit、不 merge、不 push。
 * 一项都不能动——它的价值就在于给用户一份可信的现状。
 */
export async function buildFinishReport(exec: Exec, manifest: WorkspaceManifest): Promise<FinishReport> {
  const repositories: RepoReport[] = [];
  for (const repo of manifest.repositories) {
    repositories.push(await inspectRepo(exec, manifest, repo));
  }
  const clean = repositories.every(
    (repo) => repo.ahead === 0 && repo.dirty.clean && repo.problems.length === 0,
  );
  return { manifest, repositories, clean };
}

async function inspectRepo(
  exec: Exec,
  manifest: WorkspaceManifest,
  repo: ManifestRepository,
): Promise<RepoReport> {
  const targetPath = repoPathFor(manifest, repo);
  const problems: string[] = [];
  const report: RepoReport = {
    id: repo.id,
    path: repo.path,
    targetPath,
    branch: repo.branch,
    baseCommit: repo.baseCommit,
    ahead: 0,
    dirty: { modified: [], untracked: [], ignored: [], clean: true },
    merged: null,
    problems,
  };

  if (!existsSync(targetPath)) {
    problems.push("工作区目录不存在");
    return report;
  }

  const tip = await branchTip(exec, repo.source, repo.branch);
  if (!tip) {
    problems.push(`分支 ${repo.branch} 不存在`);
    return report;
  }
  report.tip = tip;

  const countResult = await runGit(exec, repo.source, ["rev-list", "--count", `${repo.baseCommit}..${tip}`]);
  report.ahead = countResult.code === 0 ? Number.parseInt(countResult.stdout.trim(), 10) || 0 : 0;

  if (repo.integrationRef) {
    const target = await resolveRef(exec, repo.source, repo.integrationRef).catch(() => undefined);
    report.merged = target ? await isAncestor(exec, repo.source, tip, target) : null;
    if (target === undefined) {
      problems.push(`integrationRef ${repo.integrationRef} 无法解析`);
    }
  }

  report.dirty = await inspectDirty(exec, targetPath, {
    // 根 worktree 里的子仓库目录是被 excludesFile 忽略的噪音，不算脏
    ignorePaths:
      repo.path === "."
        ? manifest.repositories.filter((entry) => entry.path !== ".").map((entry) => entry.path)
        : undefined,
  });

  if (report.ahead > 0) {
    const stat = await runGit(exec, repo.source, [
      "diff",
      "--stat",
      `${repo.baseCommit}..${tip}`,
    ]);
    if (stat.code === 0) {
      report.diffStat = stat.stdout.trim();
    }
  }

  return report;
}

export function formatFinishReport(report: FinishReport): string[] {
  const lines: string[] = [
    `工作区 ${report.manifest.id}（${report.manifest.label}）`,
    `根目录 ${report.manifest.workspaceRoot}`,
    "",
  ];

  for (const repo of report.repositories) {
    lines.push(`[${repo.id}] ${repo.path}`);
    if (repo.problems.length > 0) {
      for (const problem of repo.problems) {
        lines.push(`  ! ${problem}`);
      }
      continue;
    }
    const mergedText =
      repo.merged === null ? "（未配置目标分支）" : repo.merged ? "（已并入目标）" : "（未并入目标）";
    if (repo.ahead === 0) {
      lines.push(`  分支 ${repo.branch}（${short(repo.baseCommit)}）：无新提交`);
    } else {
      lines.push(
        `  分支 ${repo.branch}（基线 ${short(repo.baseCommit)}）：${repo.ahead} 个新提交 ${mergedText}`,
      );
      if (repo.diffStat) {
        for (const line of repo.diffStat.split(/\r?\n/)) {
          lines.push(`    ${line}`);
        }
      }
    }
    if (repo.dirty.clean) {
      lines.push("  工作树 干净");
    } else {
      lines.push(
        `  工作树 改动 ${repo.dirty.modified.length} / 未跟踪 ${repo.dirty.untracked.length} / 被忽略 ${repo.dirty.ignored.length}`,
      );
      for (const path of repo.dirty.modified.slice(0, 10)) {
        lines.push(`    M ${path}`);
      }
      for (const path of repo.dirty.untracked.slice(0, 10)) {
        lines.push(`    ? ${path}`);
      }
    }
  }

  lines.push("");
  lines.push("以上为只读报告：报告本身不提交、不合并、不推送。");
  if (report.clean) {
    lines.push("结论：所有仓库都没有新提交，工作树干净。");
  } else {
    lines.push("结论：存在未提交内容或有新提交。");
  }
  return lines;
}

function short(sha: string): string {
  return sha.slice(0, 8);
}
