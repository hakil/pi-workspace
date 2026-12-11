import { existsSync } from "node:fs";
import { join } from "node:path";

import {
  branchTip,
  inspectDirty,
  isAncestor,
  isRepoRoot,
  resolveRef,
  runGit,
  type DirtyReport,
  type Exec,
} from "../core/git.ts";
import type { ManifestRepository, WorkspaceManifest } from "../core/manifest.ts";

export type RepoState =
  | "ok"
  | "missing"
  | "not-a-worktree"
  | "branch-missing"
  | "ref-missing";

export interface RepoStatus {
  id: string;
  path: string;
  expectedRoot: string;
  branch: string;
  baseCommit: string;
  state: RepoState;
  tip?: string;
  /** tip 与 baseCommit 是否相同（即未产生新提交） */
  untouched: boolean;
  /** tip 是否已并入 integrationRef */
  merged: boolean | null;
  dirty?: DirtyReport;
  note?: string;
}

export interface WorkspaceStatus {
  manifest: WorkspaceManifest;
  workspaceRootExists: boolean;
  repositories: RepoStatus[];
  /** 会话文件是否存在 */
  sessionFileExists: boolean;
}

/**
 * 逐仓库检查实际状态。只读：不建树、不删分支、不改清单。
 */
export async function inspectWorkspace(exec: Exec, manifest: WorkspaceManifest): Promise<WorkspaceStatus> {
  const repositories: RepoStatus[] = [];

  for (const repo of manifest.repositories) {
    repositories.push(await inspectRepo(exec, manifest, repo));
  }

  return {
    manifest,
    workspaceRootExists: existsSync(manifest.workspaceRoot),
    repositories,
    sessionFileExists: manifest.sessionFile ? existsSync(manifest.sessionFile) : false,
  };
}

async function inspectRepo(
  exec: Exec,
  manifest: WorkspaceManifest,
  repo: ManifestRepository,
): Promise<RepoStatus> {
  const expectedRoot =
    repo.path === "." ? manifest.workspaceRoot : join(manifest.workspaceRoot, ...repo.path.split("/"));

  const base: RepoStatus = {
    id: repo.id,
    path: repo.path,
    expectedRoot,
    branch: repo.branch,
    baseCommit: repo.baseCommit,
    state: "ok",
    untouched: false,
    merged: null,
  };

  if (!existsSync(expectedRoot)) {
    return { ...base, state: "missing", note: "工作区目录已不存在" };
  }

  const tip = await branchTip(exec, repo.source, repo.branch);
  if (tip === undefined) {
    return { ...base, state: "branch-missing", note: `分支 ${repo.branch} 已不存在` };
  }

  const untouched = tip === repo.baseCommit;
  let merged: boolean | null = null;
  if (!untouched && repo.integrationRef) {
    const target = await resolveRef(exec, repo.source, repo.integrationRef).catch(() => undefined);
    merged = target ? await isAncestor(exec, repo.source, tip, target) : null;
  }

  const registered = await isRegisteredWorktree(exec, repo.source, expectedRoot);
  if (!registered) {
    return {
      ...base,
      state: "not-a-worktree",
      tip,
      untouched,
      merged,
      note: "路径存在但未登记为工作树",
    };
  }

  const dirty = await inspectDirty(exec, expectedRoot);

  return { ...base, tip, untouched, merged, dirty };
}

async function isRegisteredWorktree(exec: Exec, repo: string, path: string): Promise<boolean> {
  const result = await runGit(exec, repo, ["worktree", "list", "--porcelain"]);
  if (result.code !== 0) {
    return false;
  }
  const target = normalize(path);
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .some((line) => normalize(line.slice("worktree ".length)) === target);
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export function formatStatus(status: WorkspaceStatus): string[] {
  const { manifest } = status;
  const lines: string[] = [
    `工作区 ${manifest.id}`,
    `  名称   ${manifest.label}`,
    `  阶段   ${manifest.phase}${status.workspaceRootExists ? "" : "  ← 目录缺失"}`,
    `  根目录 ${manifest.workspaceRoot}`,
    `  会话   ${manifest.sessionFile ?? "<尚未创建>"}${status.sessionFileExists ? "" : "  ← 文件不存在"}`,
  ];
  if (manifest.operation) {
    lines.push(`  进行中 ${manifest.operation.kind}`);
  }
  lines.push("");
  for (const repo of status.repositories) {
    lines.push(`[${repo.id}] ${repo.path}`);
    if (repo.state !== "ok") {
      lines.push(`  状态   ${describeState(repo.state)}${repo.note ? ` — ${repo.note}` : ""}`);
      continue;
    }
    const ahead = repo.untouched ? "无新提交" : "有新提交";
    const mergedText =
      repo.merged === null ? "" : repo.merged ? "（已并入目标）" : "（未并入目标）";
    lines.push(`  分支   ${repo.branch} → ${repo.tip?.slice(0, 8) ?? "?"} ${ahead}${mergedText}`);
    lines.push(`  基线   ${repo.baseCommit.slice(0, 8)}`);
    if (repo.dirty) {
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
        for (const path of repo.dirty.ignored.slice(0, 10)) {
          lines.push(`    ! ${path}`);
        }
      }
    }
  }
  return lines;
}

function describeState(state: RepoState): string {
  switch (state) {
    case "ok":
      return "正常";
    case "missing":
      return "目录缺失";
    case "not-a-worktree":
      return "未登记为工作树";
    case "branch-missing":
      return "分支缺失";
    case "ref-missing":
      return "ref 无法解析";
  }
}

/** 检查每个子仓库目录确实是独立仓库根，用于 create 前的布局预检。 */
export async function assertRepoLayout(exec: Exec, sourceRoot: string, paths: string[]): Promise<string[]> {
  const problems: string[] = [];
  for (const path of paths) {
    if (path === ".") {
      continue;
    }
    const dir = join(sourceRoot, ...path.split("/"));
    if (!existsSync(dir)) {
      problems.push(`${path}：目录不存在`);
      continue;
    }
    if (!(await isRepoRoot(exec, dir))) {
      problems.push(`${path}：不是独立仓库根`);
    }
  }
  return problems;
}
