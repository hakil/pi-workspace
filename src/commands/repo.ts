import { existsSync } from "node:fs";
import { join } from "node:path";

import type { RepoConfig } from "../core/config.ts";
import {
  GitError,
  addWorktree,
  branchTip,
  inspectDirty,
  isAncestor,
  isRepoRoot,
  removeWorktree,
  resolveRef,
  type DirtyReport,
  type Exec,
} from "../core/git.ts";
import {
  manifestFileFor,
  saveManifest,
  type ManifestRepository,
  type WorkspaceManifest,
} from "../core/manifest.ts";
import { isSwitchablePhase } from "../core/manifest.ts";
import { refreshIgnoreFile } from "../core/ignore.ts";

export type RepoErrorCode =
  | "REPO_NOT_IN_WORKSPACE"
  | "REPO_PHASE_INVALID"
  | "REPO_UNKNOWN"
  | "REPO_ALREADY_PRESENT"
  | "REPO_NOT_PRESENT"
  | "REPO_ROOT_NOT_REMOVABLE"
  | "REPO_OPERATION_PENDING"
  | "REPO_SOURCE_INVALID"
  | "REPO_REF_NOT_FOUND"
  | "REPO_DIRTY"
  | "REPO_BRANCH_UNMERGED"
  | "REPO_PATH_OCCUPIED";

export class RepoError extends Error {
  readonly code: RepoErrorCode;
  readonly subject: string;

  constructor(code: RepoErrorCode, subject: string, message: string) {
    super(message);
    this.name = "RepoError";
    this.code = code;
    this.subject = subject;
  }
}

export interface RepoDeps {
  exec: Exec;
  agentDir: string;
  log?: (line: string) => void;
}

export function repoPathFor(manifest: WorkspaceManifest, repo: ManifestRepository): string {
  return repo.path === "."
    ? manifest.workspaceRoot
    : join(manifest.workspaceRoot, ...repo.path.split("/"));
}

function assertReady(manifest: WorkspaceManifest): void {
  if (!isSwitchablePhase(manifest.phase)) {
    throw new RepoError(
      "REPO_PHASE_INVALID",
      manifest.id,
      `工作区 ${manifest.id} 处于 ${manifest.phase} 阶段，只有 ready 可以增删仓库。`,
    );
  }
  if (manifest.operation && manifest.operation.kind !== "add-repo" && manifest.operation.kind !== "remove-repo") {
    throw new RepoError(
      "REPO_OPERATION_PENDING",
      manifest.id,
      `工作区有未完成的 ${manifest.operation.kind} 操作，请先 /workspace recover。`,
    );
  }
}

export interface AddRepoOutcome {
  manifest: WorkspaceManifest;
  repository: ManifestRepository;
  targetPath: string;
}

/**
 * 把一个配置里已有、但工作区尚未包含的仓库加进来。
 *
 * 顺序：写 operation 意图 → 建 worktree → 追加 repositories → 清空 operation。
 * 中途失败会留下 operation，recover 依据实际状态续做。
 */
export async function addRepo(
  deps: RepoDeps,
  manifest: WorkspaceManifest,
  repoConfig: RepoConfig,
  options?: { baseRefOverride?: string },
): Promise<AddRepoOutcome> {
  const log = deps.log ?? (() => {});
  assertReady(manifest);
  const repoId = repoConfig.id;

  // 先判根仓库：它即使在清单里也不应该走 add-repo 路径，
  // 否则会先报“已存在”，掩盖真正的原因。
  if (repoConfig.path === ".") {
    throw new RepoError(
      "REPO_ROOT_NOT_REMOVABLE",
      repoId,
      "根仓库不能在 add-repo 中加入，它在 create 时已建立。",
    );
  }
  if (manifest.repositories.some((repo) => repo.id === repoId)) {
    throw new RepoError("REPO_ALREADY_PRESENT", repoId, `仓库 ${repoId} 已在该工作区中。`);
  }

  const baseRef = options?.baseRefOverride ?? repoConfig.baseRef;
  const source = join(manifest.sourceRoot, ...repoConfig.path.split("/"));
  if (!existsSync(source) || !(await isRepoRoot(deps.exec, source))) {
    throw new RepoError("REPO_SOURCE_INVALID", repoId, `${repoConfig.path} 不是独立仓库根：${source}`);
  }

  let baseCommit: string;
  try {
    baseCommit = await resolveRef(deps.exec, source, baseRef);
  } catch (error) {
    if (error instanceof GitError) {
      throw new RepoError(
        "REPO_REF_NOT_FOUND",
        repoId,
        `${repoConfig.path} 的基线 ${baseRef} 无法解析。`,
      );
    }
    throw error;
  }

  const targetPath = join(manifest.workspaceRoot, ...repoConfig.path.split("/"));
  if (existsSync(targetPath)) {
    throw new RepoError(
      "REPO_PATH_OCCUPIED",
      repoId,
      `目标路径已存在：${targetPath}。请先清理该目录。`,
    );
  }

  const branch = manifest.repositories[0]?.branch ?? `pi/ws/${manifest.id}`;
  const repository: ManifestRepository = {
    id: repoConfig.id,
    source,
    path: repoConfig.path,
    baseCommit,
    integrationRef: repoConfig.integrationRef ?? null,
    branch,
  };

  const file = manifestFileFor(deps.agentDir, manifest.id);
  saveManifest(file, { ...manifest, operation: { kind: "add-repo", repository } });
  log(`add-repo: intent written for ${repoId}`);

  await addWorktree(deps.exec, { repo: source, path: targetPath, branch, baseCommit });
  log(`add-repo: worktree added ${targetPath}`);

  const updated: WorkspaceManifest = {
    ...manifest,
    operation: null,
    repositories: [...manifest.repositories, repository],
  };
  saveManifest(file, updated);
  // 根 worktree 的忽略规则要跟着更新，否则新子仓库会出现在根 status 里
  refreshIgnoreFile(deps.agentDir, manifest.id, updated.repositories.map((repo) => repo.path));
  log(`add-repo: manifest updated, ignore file refreshed`);

  return { manifest: updated, repository, targetPath };
}

export interface RemoveRepoOutcome {
  manifest: WorkspaceManifest;
  removed: ManifestRepository;
  targetPath: string;
  /** 分支保留，供后续合并 */
  branchKept: string;
}

/**
 * 移除一个子仓库的 worktree。分支不删——它可能还需要合并。
 * 删除前必须同时检查未提交/未跟踪与被忽略文件：status 看不到被忽略文件，
 * 但 worktree remove 会真的删掉它们。
 */
export async function removeRepo(
  deps: RepoDeps,
  manifest: WorkspaceManifest,
  repoId: string,
): Promise<RemoveRepoOutcome> {
  const log = deps.log ?? (() => {});
  assertReady(manifest);

  const repo = manifest.repositories.find((entry) => entry.id === repoId);
  if (!repo) {
    throw new RepoError("REPO_NOT_PRESENT", repoId, `仓库 ${repoId} 不在该工作区中。`);
  }
  if (repo.path === ".") {
    throw new RepoError("REPO_ROOT_NOT_REMOVABLE", repoId, "根仓库不能单独移除，请用 /workspace abandon。");
  }

  const targetPath = repoPathFor(manifest, repo);
  if (existsSync(targetPath)) {
    const dirty = await inspectDirty(deps.exec, targetPath);
    if (!dirty.clean) {
      throw new RepoError("REPO_DIRTY", repoId, describeDirty(repoId, targetPath, dirty));
    }
  }

  const tip = await branchTip(deps.exec, repo.source, repo.branch);
  if (tip && tip !== repo.baseCommit) {
    if (!repo.integrationRef) {
      throw new RepoError(
        "REPO_BRANCH_UNMERGED",
        repoId,
        `仓库 ${repoId} 的分支 ${repo.branch} 有新提交且未配置 integrationRef，无法判断是否可安全移除。`,
      );
    }
    const target = await resolveRef(deps.exec, repo.source, repo.integrationRef).catch(() => undefined);
    if (!target || !(await isAncestor(deps.exec, repo.source, tip, target))) {
      throw new RepoError(
        "REPO_BRANCH_UNMERGED",
        repoId,
        `仓库 ${repoId} 的分支 ${repo.branch} 有新提交且未并入 ${repo.integrationRef}。请先合并，或手工处理。`,
      );
    }
  }

  const file = manifestFileFor(deps.agentDir, manifest.id);
  saveManifest(file, { ...manifest, operation: { kind: "remove-repo", repoId } });
  log(`remove-repo: intent written for ${repoId}`);

  if (existsSync(targetPath)) {
    await removeWorktree(deps.exec, repo.source, targetPath);
    log(`remove-repo: worktree removed ${targetPath}`);
  }

  const updated: WorkspaceManifest = {
    ...manifest,
    operation: null,
    repositories: manifest.repositories.filter((entry) => entry.id !== repoId),
  };
  saveManifest(file, updated);
  refreshIgnoreFile(deps.agentDir, manifest.id, updated.repositories.map((entry) => entry.path));
  log(`remove-repo: manifest updated`);

  return { manifest: updated, removed: repo, targetPath, branchKept: repo.branch };
}

function describeDirty(repoId: string, targetPath: string, dirty: DirtyReport): string {
  const parts: string[] = [];
  if (dirty.modified.length > 0) {
    parts.push(`改动 ${dirty.modified.slice(0, 5).join(", ")}`);
  }
  if (dirty.untracked.length > 0) {
    parts.push(`未跟踪 ${dirty.untracked.slice(0, 5).join(", ")}`);
  }
  if (dirty.ignored.length > 0) {
    parts.push(`被忽略 ${dirty.ignored.slice(0, 5).join(", ")}`);
  }
  return (
    `仓库 ${repoId} 存在未提交内容，拒绝移除：${targetPath}\n` +
    `${parts.join("；")}\n` +
    `被忽略的文件同样会被 worktree remove 删除，因此一并列入检查。`
  );
}
