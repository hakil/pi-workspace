import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  GitError,
  branchTip,
  deleteBranch,
  hasUpstream,
  inspectDirty,
  isAncestor,
  removeWorktree,
  resolveRef,
  type DirtyReport,
  type Exec,
} from "../core/git.ts";
import {
  archiveDirFor,
  manifestFileFor,
  saveManifest,
  type ManifestRepository,
  type ReleaseRecord,
  type WorkspaceManifest,
} from "../core/manifest.ts";
import { isSwitchablePhase } from "../core/manifest.ts";
import { leaseFileFor, readLease } from "../lease/run-lease.ts";
import { repoPathFor } from "./repo.ts";

export type AbandonErrorCode =
  | "ABANDON_NOT_READY"
  | "ABANDON_IN_OWN_WORKSPACE"
  | "ABANDON_LEASE_HELD"
  | "ABANDON_DIRTY"
  | "ABANDON_BRANCH_UNMERGED"
  | "ABANDON_BRANCH_MOVED"
  | "ABANDON_FAILED";

export class AbandonError extends Error {
  readonly code: AbandonErrorCode;
  readonly subject: string;

  constructor(code: AbandonErrorCode, subject: string, message: string) {
    super(message);
    this.name = "AbandonError";
    this.code = code;
    this.subject = subject;
  }
}

export interface AbandonDeps {
  exec: Exec;
  agentDir: string;
  /** 发起命令时所在的目录，用于拒绝“在自己的工作区里回收自己” */
  currentCwd: string;
  log?: (line: string) => void;
}

export interface RepoAbandonPlan {
  repository: ManifestRepository;
  targetPath: string;
  /** 分支结局：删除 / 保留（reason 说明为什么） */
  branchOutcome:
    | { kind: "delete" }
    | { kind: "delete-merged"; mergeRef: string }
    | { kind: "keep"; reason: string };
  dirty?: DirtyReport;
}

export interface AbandonOptions {
  /** 保留分支（对应 --keep-branches） */
  keepBranches?: boolean;
  /**
   * 连被忽略的文件一起删（对应 --discard-ignored）。
   * 只对「被忽略」放行；未提交改动与未跟踪文件仍然阻止回收——
   * 那些是真人的工作，不是构建产物。
   */
  discardIgnored?: boolean;
}

export interface IgnoredToDelete {
  repoId: string;
  targetPath: string;
  files: string[];
}

export interface AbandonPlan {
  manifest: WorkspaceManifest;
  repositories: RepoAbandonPlan[];
  /** 删除顺序：子仓库在前，根仓库最后 */
  removalOrder: RepoAbandonPlan[];
  archiveFile: string;
  problems: string[];
  /** 各仓库里的被忽略文件；带 --discard-ignored 时会被一并删掉 */
  ignoredToDelete: IgnoredToDelete[];
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 只读预检：决定每个仓库能不能删、分支怎么处理、按什么顺序删。
 * 任何一项不通过就整体报告，不动任何东西。
 */
export async function planAbandon(
  deps: AbandonDeps,
  manifest: WorkspaceManifest,
  options?: AbandonOptions,
): Promise<AbandonPlan> {
  const problems: string[] = [];
  const plans: RepoAbandonPlan[] = [];
  const ignoredToDelete: IgnoredToDelete[] = [];

  if (!isSwitchablePhase(manifest.phase)) {
    problems.push(`工作区处于 ${manifest.phase} 阶段，只有 ready 可以回收`);
  }
  if (normalize(manifest.workspaceRoot) === normalize(deps.currentCwd)) {
    problems.push(`当前就停在该工作区内，请先 /workspace leave 再回收`);
  }

  const lease = readLease(leaseFileFor(deps.agentDir, manifest.id));
  if (lease.kind === "held") {
    problems.push(
      `工作区仍被进程 ${lease.pid} 持有租约${lease.self ? "（就是本进程，请先 leave）" : ""}`,
    );
  }
  if (manifest.operation !== null && manifest.operation.kind === "release") {
    problems.push(
      `工作区有未完成的合并（release）操作，请先 /workspace recover 结束它，再回收`,
    );
  }

  const nonRootPaths = manifest.repositories
    .filter((repo) => repo.path !== ".")
    .map((repo) => repo.path);

  for (const repo of manifest.repositories) {
    const targetPath = repoPathFor(manifest, repo);
    const plan: RepoAbandonPlan = { repository: repo, targetPath, branchOutcome: { kind: "keep", reason: "" } };

    if (existsSync(targetPath)) {
      const dirty = await inspectDirty(deps.exec, targetPath, {
        // 根 worktree 里的子仓库目录是被 excludesFile 忽略的，不算脏
        ignorePaths: repo.path === "." ? nonRootPaths : undefined,
      });
      plan.dirty = dirty;
      if (dirty.ignored.length > 0) {
        ignoredToDelete.push({ repoId: repo.id, targetPath, files: dirty.ignored });
      }
      const blocking = options?.discardIgnored
        ? dirty.modified.length > 0 || dirty.untracked.length > 0
        : !dirty.clean;
      if (blocking) {
        problems.push(describeDirty(repo.id, targetPath, dirty, Boolean(options?.discardIgnored)));
      }
    }

    plan.branchOutcome = await decideBranch(deps.exec, repo, problems, manifest.releases);
    plans.push(plan);
  }

  // 先子后根：根 worktree 里包含子仓库目录，反过来会删不掉
  const removalOrder = [
    ...plans.filter((plan) => plan.repository.path !== "."),
    ...plans.filter((plan) => plan.repository.path === "."),
  ];

  return {
    manifest,
    repositories: plans,
    removalOrder,
    archiveFile: join(archiveDirFor(deps.agentDir, manifest.id), "session.jsonl"),
    problems,
    ignoredToDelete,
  };
}

async function decideBranch(
  exec: Exec,
  repo: ManifestRepository,
  problems: string[],
  releases: ReleaseRecord[],
): Promise<RepoAbandonPlan["branchOutcome"]> {
  const tip = await branchTip(exec, repo.source, repo.branch);
  if (tip === undefined) {
    return { kind: "keep", reason: "分支已不存在" };
  }

  if (await hasUpstream(exec, repo.source, repo.branch)) {
    problems.push(
      `仓库 ${repo.id} 的分支 ${repo.branch} 已被设置 upstream，不能安全自动删除。请先手工处理。`,
    );
    return { kind: "keep", reason: "已设置 upstream" };
  }

  // tip 等于创建基线：从未产生提交，直接删
  if (tip === repo.baseCommit) {
    return { kind: "delete" };
  }

  // 先看 release 记录：用户当时逐仓库选的目标分支才是真实目标，
  // 配置里的 integrationRef 只是建议值，不能当作“已合入”的证据。
  const releaseDecision = await decideByRelease(exec, repo, tip, problems, releases);
  if (releaseDecision !== undefined) {
    return releaseDecision;
  }

  if (!repo.integrationRef) {
    problems.push(
      `仓库 ${repo.id} 的分支 ${repo.branch} 有新提交且没有可用的目标分支记录，无法判断是否可安全删除。` +
        `请先执行 /workspace finish 合并，或用 --keep-branches 保留分支。`,
    );
    return { kind: "keep", reason: "有新提交且无目标分支" };
  }

  const target = await resolveRef(exec, repo.source, repo.integrationRef).catch(() => undefined);
  if (target === undefined) {
    problems.push(`仓库 ${repo.id} 的 integrationRef ${repo.integrationRef} 无法解析。`);
    return { kind: "keep", reason: "目标分支无法解析" };
  }
  if (!(await isAncestor(exec, repo.source, tip, target))) {
    problems.push(
      `仓库 ${repo.id} 的分支 ${repo.branch} 有新提交且未并入 ${repo.integrationRef}。` +
        `请先合并，或用 --keep-branches 保留分支。`,
    );
    return { kind: "keep", reason: `未并入 ${repo.integrationRef}` };
  }

  return { kind: "delete-merged", mergeRef: repo.integrationRef };
}

/**
 * 用合并记录判定。返回 undefined 表示“没有可用于该 tip 的记录”，交给后续逻辑。
 * 记录里有 tip 但目标分支已不包含它（回退/改写），直接拒绝删并报问题。
 */
async function decideByRelease(
  exec: Exec,
  repo: ManifestRepository,
  tip: string,
  problems: string[],
  releases: ReleaseRecord[],
): Promise<RepoAbandonPlan["branchOutcome"] | undefined> {
  for (let index = releases.length - 1; index >= 0; index -= 1) {
    const record = releases[index] as ReleaseRecord;
    const target = record.targets[repo.id];
    const result = record.results[repo.id];
    if (target === undefined || result?.status !== "merged") {
      continue;
    }
    if (record.tips[repo.id] !== tip) {
      // 记录对应的是旧 tip：之后又有了新提交，这条记录不能作为证据
      continue;
    }
    const targetCommit = await resolveRef(exec, repo.source, target).catch(() => undefined);
    if (targetCommit === undefined) {
      problems.push(`仓库 ${repo.id} 的合并目标 ${target} 已不存在，无法确认已合并。`);
      return { kind: "keep", reason: `合并目标 ${target} 已不存在` };
    }
    if (!(await isAncestor(exec, repo.source, tip, targetCommit))) {
      problems.push(
        `仓库 ${repo.id} 曾合并到 ${target}，但该分支已不再包含 ${tip.slice(0, 8)}（可能被回退或改写）。` +
          `请人工确认后再决定是否删分支。`,
      );
      return { kind: "keep", reason: `${target} 已不包含该 tip` };
    }
    return { kind: "delete-merged", mergeRef: target };
  }
  return undefined;
}

function describeDirty(
  repoId: string,
  targetPath: string,
  dirty: DirtyReport,
  discardIgnored = false,
): string {
  const parts: string[] = [];
  if (dirty.modified.length > 0) parts.push(`改动 ${dirty.modified.slice(0, 5).join(", ")}`);
  if (dirty.untracked.length > 0) parts.push(`未跟踪 ${dirty.untracked.slice(0, 5).join(", ")}`);
  // 已经选了 --discard-ignored 就不再把忽略文件列为阻止原因，否则会自相矛盾
  if (!discardIgnored && dirty.ignored.length > 0) {
    parts.push(`被忽略 ${dirty.ignored.slice(0, 5).join(", ")}`);
  }
  return `仓库 ${repoId} 存在未提交内容，拒绝回收：${targetPath}（${parts.join("；")}）`;
}

export interface AbandonOutcome {
  manifest: WorkspaceManifest;
  performed: string[];
  archiveFile?: string;
}

/**
 * 执行回收。调用前必须先通过 planAbandon 的预检（problems 为空）。
 *
 * 顺序：子仓库 worktree → 分支 → 根 worktree → 归档 JSONL → 清单 archived。
 * 全部用非强制命令：`git worktree remove` 不加 --force，`git branch -d` 不改 -D。
 */
export async function abandonWorkspace(
  deps: AbandonDeps,
  manifest: WorkspaceManifest,
  options?: AbandonOptions,
): Promise<AbandonOutcome> {
  const log = deps.log ?? (() => {});
  const plan = await planAbandon(deps, manifest, options);
  if (plan.problems.length > 0) {
    throw new AbandonError(
      "ABANDON_DIRTY",
      manifest.id,
      `无法回收 ${manifest.id}：\n${plan.problems.map((line) => `  - ${line}`).join("\n")}`,
    );
  }

  const file = manifestFileFor(deps.agentDir, manifest.id);
  const tips: Record<string, string> = {};
  for (const entry of plan.repositories) {
    const tip = await branchTip(deps.exec, entry.repository.source, entry.repository.branch);
    if (tip) {
      tips[entry.repository.id] = tip;
    }
  }

  // 写意图：中途失败时 recover 依据它继续
  saveManifest(file, {
    ...manifest,
    phase: "removing",
    operation: {
      kind: "abandon",
      keepBranches: Boolean(options?.keepBranches),
      discardIgnored: Boolean(options?.discardIgnored),
      tips,
    },
  });
  log(`abandon: intent written (${Object.keys(tips).length} branches tracked)`);

  const performed: string[] = [];

  try {
    for (const entry of plan.removalOrder) {
      const repo = entry.repository;
      if (existsSync(entry.targetPath)) {
        await removeWorktree(deps.exec, repo.source, entry.targetPath);
        performed.push(`removed worktree ${repo.id}`);
        log(`abandon: worktree removed ${entry.targetPath}`);
      }
      if (options?.keepBranches) {
        performed.push(`kept branch ${repo.branch} (${repo.id})`);
        continue;
      }
      const tip = await branchTip(deps.exec, repo.source, repo.branch);
      if (tip === undefined) {
        continue;
      }
      if (tips[repo.id] !== undefined && tip !== tips[repo.id]) {
        throw new AbandonError(
          "ABANDON_BRANCH_MOVED",
          repo.id,
          `仓库 ${repo.id} 的分支 ${repo.branch} 在回收过程中被移动（计划 ${tips[repo.id]?.slice(0, 8)}，实际 ${tip.slice(0, 8)}）。已停止。`,
        );
      }
      const outcome = entry.branchOutcome;
      if (outcome.kind === "keep") {
        performed.push(`kept branch ${repo.branch} (${repo.id}: ${outcome.reason})`);
        continue;
      }
      try {
        if (outcome.kind === "delete-merged") {
          await deleteBranch(deps.exec, repo.source, repo.branch, outcome.mergeRef);
        } else {
          await deleteBranch(deps.exec, repo.source, repo.branch);
        }
        performed.push(`deleted branch ${repo.branch} (${repo.id})`);
        log(`abandon: branch deleted ${repo.branch}`);
      } catch (error) {
        if (error instanceof GitError) {
          // -d 被拒：保留分支，不改 -D
          performed.push(`kept branch ${repo.branch} (${repo.id}: ${error.message.split("\n")[0]})`);
          log(`abandon: branch kept ${repo.branch}: ${error.message}`);
          continue;
        }
        throw error;
      }
    }

    let archiveFile: string | undefined;
    if (manifest.sessionFile && existsSync(manifest.sessionFile)) {
      mkdirSync(dirname(plan.archiveFile), { recursive: true });
      renameSync(manifest.sessionFile, plan.archiveFile);
      archiveFile = plan.archiveFile;
      performed.push(`archived session → ${plan.archiveFile}`);
      log(`abandon: session archived`);
    }

    const archived: WorkspaceManifest = {
      ...manifest,
      phase: "archived",
      operation: null,
      sessionFile: archiveFile ?? manifest.sessionFile,
    };
    saveManifest(file, archived);
    performed.push("manifest → archived");

    return { manifest: archived, performed, archiveFile };
  } catch (error) {
    // 保留 removing 现场，recover 可以继续
    log(`abandon failed mid-way: ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof AbandonError) {
      throw error;
    }
    throw new AbandonError(
      "ABANDON_FAILED",
      manifest.id,
      `回收中途失败：${error instanceof Error ? error.message : String(error)}。清单保留在 removing，可用 /workspace recover 继续。`,
    );
  }
}

/**
 * 回收后如果工作区目录已空，把空目录删掉。
 * 只在目录里真的什么都没有时删；清单、忽略文件都在 agent 目录下，不影响这里。
 */
export function removeEmptyWorkspaceDir(workspaceRoot: string): boolean {
  if (!existsSync(workspaceRoot)) {
    return true;
  }
  const entries = readdirSync(workspaceRoot);
  if (entries.length > 0) {
    return false;
  }
  rmSync(workspaceRoot, { recursive: false, force: true });
  return !existsSync(workspaceRoot);
}
