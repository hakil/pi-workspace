import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  abortMerge,
  addWorktreeOnBranch,
  branchTip,
  conflictedPaths,
  headCommit,
  inspectDirty,
  isAncestor,
  listLocalBranches,
  mergeBranch,
  removeWorktreeForce,
  resolveRef,
  revListCount,
  worktreeList,
  type Exec,
} from "../core/git.ts";
import {
  manifestFileFor,
  saveManifest,
  type ManifestRepository,
  type ReleaseIntent,
  type ReleaseRecord,
  type ReleaseResult,
  type WorkspaceManifest,
} from "../core/manifest.ts";
import { repoPathFor } from "./repo.ts";

export type ReleaseErrorCode =
  | "RELEASE_NOT_READY"
  | "RELEASE_NOTHING_TO_DO"
  | "RELEASE_DIRTY"
  | "RELEASE_TARGET_MISSING"
  | "RELEASE_TARGET_OCCUPIED"
  | "RELEASE_TARGET_IS_SOURCE"
  | "RELEASE_IN_PROGRESS"
  | "RELEASE_BATCH_INVALID";

export class ReleaseError extends Error {
  readonly code: ReleaseErrorCode;
  readonly subject: string;

  constructor(code: ReleaseErrorCode, subject: string, message: string) {
    super(message);
    this.name = "ReleaseError";
    this.code = code;
    this.subject = subject;
  }
}

export interface ReleaseCandidate {
  repository: ManifestRepository;
  targetPath: string;
  tip: string;
  /** 相对创建基线的提交数 */
  ahead: number;
  /** 清单里记录的建议目标；不可用时为 null */
  suggestedTarget: string | null;
  /** 可选目标分支：该仓库的本地分支，排除工作区分支自身 */
  availableTargets: string[];
}

export interface ReleasePlan {
  manifest: WorkspaceManifest;
  /** 需要合并的仓库（有新提交的） */
  candidates: ReleaseCandidate[];
  /** 存在这些问题时不允许开始合并 */
  problems: string[];
}

/** 需要合并的仓库中，目标分支的可用性检查结果。 */
export interface TargetCheck {
  repoId: string;
  target: string;
  /** 检查不通过的原因；null 表示可用 */
  problem: string | null;
}

/**
 * 只读：找出需要合并的仓库，列出可选目标分支。
 * 不碰任何 ref，也不写清单——用户先看到清单再决定。
 */
export async function planRelease(exec: Exec, manifest: WorkspaceManifest): Promise<ReleasePlan> {
  const problems: string[] = [];
  const candidates: ReleaseCandidate[] = [];

  if (manifest.phase !== "ready") {
    problems.push(`工作区处于 ${manifest.phase} 阶段，只有 ready 可以合并`);
  }
  if (manifest.operation !== null) {
    problems.push(
      `工作区有未完成的 ${manifest.operation.kind} 操作，请先 /workspace recover 处理完再合并`,
    );
  }

  const nonRootPaths = manifest.repositories
    .filter((repo) => repo.path !== ".")
    .map((repo) => repo.path);

  for (const repo of manifest.repositories) {
    const targetPath = repoPathFor(manifest, repo);
    if (!existsSync(targetPath)) {
      problems.push(`仓库 ${repo.id} 的工作区目录不存在：${targetPath}`);
      continue;
    }
    const tip = await branchTip(exec, repo.source, repo.branch);
    if (tip === undefined) {
      problems.push(`仓库 ${repo.id} 的分支 ${repo.branch} 不存在`);
      continue;
    }
    const ahead = await revListCount(exec, repo.source, repo.baseCommit, tip);
    if (ahead === 0) {
      continue;
    }

    const dirty = await inspectDirty(exec, targetPath, {
      ignorePaths: repo.path === "." ? nonRootPaths : undefined,
    });
    if (!dirty.clean) {
      problems.push(
        `仓库 ${repo.id} 有新提交但工作树不干净（改动 ${dirty.modified.length} / 未跟踪 ${dirty.untracked.length} / 被忽略 ${dirty.ignored.length}），请先提交或清理`,
      );
    }

    const availableTargets = (await listLocalBranches(exec, repo.source)).filter(
      (branch) => branch !== repo.branch,
    );
    if (availableTargets.length === 0) {
      problems.push(`仓库 ${repo.id} 没有可用作目标的本地分支`);
    }
    const suggestedTarget =
      repo.integrationRef !== null && availableTargets.includes(repo.integrationRef)
        ? repo.integrationRef
        : null;

    candidates.push({
      repository: repo,
      targetPath,
      tip,
      ahead,
      suggestedTarget,
      availableTargets,
    });
  }

  return { manifest, candidates, problems };
}

/**
 * 只读：检查选定目标分支是否可用于合并。
 *
 * 不“先试试看”——目标分支已被别的工作树 checkout 时必须提前拒绝：
 * 在里面合并会改动用户正在编辑的工作树，而绕过去直接改 ref 会让那个工作树
 * 的文件与分支指针不一致。
 */
export async function checkTargets(
  exec: Exec,
  manifest: WorkspaceManifest,
  targets: Record<string, string>,
): Promise<TargetCheck[]> {
  const checks: TargetCheck[] = [];
  for (const repo of manifest.repositories) {
    const target = targets[repo.id];
    if (target === undefined) {
      continue;
    }
    checks.push({ repoId: repo.id, target, problem: await checkOne(exec, repo, target) });
  }
  return checks;
}

async function checkOne(exec: Exec, repo: ManifestRepository, target: string): Promise<string | null> {
  if (target === repo.branch) {
    return `目标分支不能是工作区分支自身（${target}）`;
  }
  const exists = await resolveRef(exec, repo.source, target).catch(() => undefined);
  if (exists === undefined) {
    return `目标分支 ${target} 不存在`;
  }
  const entries = await worktreeList(exec, repo.source);
  const expected = `refs/heads/${target}`;
  const occupied = entries.find((entry) => entry.branch === expected);
  if (occupied && !occupied.path.replaceAll("\\", "/").includes("/tmp/release-")) {
    return `目标分支 ${target} 正在 ${occupied.path} 使用中，请先在该工作树切到别的分支`;
  }
  return null;
}

export interface ReleaseDeps {
  exec: Exec;
  agentDir: string;
  /** 临时工作树根目录，必须与源仓库同盘以避免跨盘 worktree */
  tmpRoot: string;
  log?: (line: string) => void;
}

export interface ReleaseOutcome {
  manifest: WorkspaceManifest;
  results: Record<string, ReleaseResult>;
  performed: string[];
  /** 整批是否全部成功 */
  complete: boolean;
}

/**
 * 执行合并。可续做：
 * - 清单里已有 release 意图时，跳过已记录结果的仓库，只处理剩下的
 * - 每完成一个仓库立即回写清单
 *
 * 遇到第一个失败就停止并保留意图，用户修复后用 /workspace recover 继续。
 */
export async function executeRelease(
  deps: ReleaseDeps,
  manifest: WorkspaceManifest,
  options?: { targets?: Record<string, string> },
): Promise<ReleaseOutcome> {
  const log = deps.log ?? (() => {});
  if (manifest.phase !== "ready") {
    throw new ReleaseError(
      "RELEASE_NOT_READY",
      manifest.id,
      `工作区处于 ${manifest.phase} 阶段，只有 ready 可以合并。`,
    );
  }

  const file = manifestFileFor(deps.agentDir, manifest.id);
  const intent = await buildIntent(deps, manifest, options?.targets);
  if (Object.keys(intent.targets).length === 0) {
    throw new ReleaseError("RELEASE_NOTHING_TO_DO", manifest.id, "没有需要合并的新提交。");
  }

  const performed: string[] = [];
  let results: Record<string, ReleaseResult> = { ...intent.results };
  const isMerged = (repoId: string): boolean => results[repoId]?.status === "merged";

  // 尚未完成的仓库先做整批预检：任何一项不可用就一个都不合并。
  // failed 也算未完成——用户修复冲突后应该能继续，而不是被旧结果卡住。
  const pending = Object.keys(intent.targets).filter((repoId) => !isMerged(repoId));
  if (pending.length > 0) {
    const checks = await checkTargets(deps.exec, manifest, intent.targets);
    const blocking = checks.filter(
      (check) => check.problem !== null && pending.includes(check.repoId),
    );
    if (blocking.length > 0) {
      const first = blocking[0] as TargetCheck;
      throw new ReleaseError(
        first.problem?.includes("使用中") ? "RELEASE_TARGET_OCCUPIED" : "RELEASE_TARGET_MISSING",
        first.repoId,
        `合并前的检查未通过，未做任何合并：\n${blocking
          .map((check) => `  - 仓库 ${check.repoId}：${check.problem}`)
          .join("\n")}`,
      );
    }
  }

  // 写意图：第一个合并动作之前落盘
  let current: WorkspaceManifest = { ...manifest, operation: intent };
  saveManifest(file, current);
  log(`release: intent written for ${Object.keys(intent.targets).length} repos`);

  const order = orderRepositories(manifest);

  for (const repo of order) {
    const target = intent.targets[repo.id];
    if (target === undefined || isMerged(repo.id)) {
      continue;
    }

    const tip = await branchTip(deps.exec, repo.source, repo.branch);
    if (tip === undefined) {
      results = await recordResult(deps, file, current, results, repo.id, {
        status: "failed",
        reason: `分支 ${repo.branch} 在合并过程中消失`,
      });
      current = { ...current, operation: { ...intent, results } };
      performed.push(`failed ${repo.id}: 分支消失`);
      break;
    }
    if (intent.tips[repo.id] !== undefined && tip !== intent.tips[repo.id]) {
      results = await recordResult(deps, file, current, results, repo.id, {
        status: "failed",
        reason: `源分支 tip 已变化（计划 ${intent.tips[repo.id]?.slice(0, 8)}，实际 ${tip.slice(0, 8)}），请重新核对`,
      });
      current = { ...current, operation: { ...intent, results } };
      performed.push(`failed ${repo.id}: 源分支已变化`);
      break;
    }

    const targetCommit = await resolveRef(deps.exec, repo.source, target);

    // 已经包含：可能上次合并成功但结果没来得及回写
    if (await isAncestor(deps.exec, repo.source, tip, targetCommit)) {
      results = await recordResult(deps, file, current, results, repo.id, {
        status: "merged",
        mergeCommit: targetCommit,
      });
      current = { ...current, operation: { ...intent, results } };
      performed.push(`merged ${repo.id} → ${target}（已包含，未重复合并）`);
      log(`release: ${repo.id} already merged into ${target}`);
      continue;
    }

    const tmpPath = join(deps.tmpRoot, `release-${manifest.id.slice(0, 8)}-${repo.id}`);
    await clearTempPath(deps.exec, repo.source, tmpPath);

    const checkout = await addWorktreeOnBranch(deps.exec, {
      repo: repo.source,
      path: tmpPath,
      branch: target,
    });
    if (!checkout.ok) {
      results = await recordResult(deps, file, current, results, repo.id, {
        status: "failed",
        reason: `无法在临时工作树 checkout ${target}：${checkout.reason}`,
      });
      current = { ...current, operation: { ...intent, results } };
      performed.push(`failed ${repo.id}: 无法 checkout 目标分支`);
      break;
    }

    const merge = await mergeBranch(deps.exec, tmpPath, repo.branch);
    if (!merge.ok) {
      const conflicts = await conflictedPaths(deps.exec, tmpPath);
      const reason =
        conflicts.length > 0
          ? `合并冲突：${conflicts.slice(0, 10).join(", ")}`
          : `合并失败：${merge.output.split(/\r?\n/)[0] ?? "未知原因"}`;
      await abortMerge(deps.exec, tmpPath);
      await removeWorktreeForce(deps.exec, repo.source, tmpPath);
      results = await recordResult(deps, file, current, results, repo.id, {
        status: "failed",
        reason,
      });
      current = { ...current, operation: { ...intent, results } };
      performed.push(`failed ${repo.id} → ${target}：${reason}`);
      log(`release: merge failed for ${repo.id}: ${reason}`);
      // 停止整批：继续合并会让状态更难判断
      break;
    }

    const mergeCommit = (await headCommit(deps.exec, tmpPath)) ?? targetCommit;
    await removeWorktreeForce(deps.exec, repo.source, tmpPath);
    results = await recordResult(deps, file, current, results, repo.id, {
      status: "merged",
      mergeCommit,
    });
    current = { ...current, operation: { ...intent, results } };
    performed.push(`merged ${repo.id} → ${target}（${mergeCommit.slice(0, 8)}）`);
    log(`release: merged ${repo.id} into ${target}`);
  }

  const allDone = Object.keys(intent.targets).every(
    (repoId) => results[repoId]?.status === "merged",
  );

  if (allDone) {
    const record: ReleaseRecord = {
      at: new Date().toISOString(),
      targets: intent.targets,
      tips: intent.tips,
      results,
    };
    current = {
      ...current,
      operation: null,
      releases: [...manifest.releases, record],
    };
    saveManifest(file, current);
    log(`release: complete, record appended`);
  } else {
    current = { ...current, operation: { ...intent, results } };
    saveManifest(file, current);
    log(`release: incomplete, intent kept for recover`);
  }

  return { manifest: current, results, performed, complete: allDone };
}

async function buildIntent(
  deps: ReleaseDeps,
  manifest: WorkspaceManifest,
  targets: Record<string, string> | undefined,
): Promise<ReleaseIntent> {
  const existing = manifest.operation;
  if (existing !== null && existing.kind === "release") {
    return existing;
  }
  if (existing !== null) {
    throw new ReleaseError(
      "RELEASE_IN_PROGRESS",
      manifest.id,
      `工作区有未完成的 ${existing.kind} 操作，请先 /workspace recover。`,
    );
  }
  if (!targets || Object.keys(targets).length === 0) {
    throw new ReleaseError("RELEASE_NOTHING_TO_DO", manifest.id, "没有指定目标分支。");
  }

  const resolvedTargets: Record<string, string> = {};
  const tips: Record<string, string> = {};
  const targetBases: Record<string, string> = {};

  for (const repo of manifest.repositories) {
    const target = targets[repo.id];
    if (target === undefined) {
      continue;
    }
    if (target === repo.branch) {
      throw new ReleaseError(
        "RELEASE_TARGET_IS_SOURCE",
        repo.id,
        `仓库 ${repo.id} 的目标分支不能是工作区分支自身（${target}）。`,
      );
    }
    const tip = await branchTip(deps.exec, repo.source, repo.branch);
    if (tip === undefined) {
      throw new ReleaseError(
        "RELEASE_BATCH_INVALID",
        repo.id,
        `仓库 ${repo.id} 的分支 ${repo.branch} 不存在。`,
      );
    }
    const base = await resolveRef(deps.exec, repo.source, target).catch(() => undefined);
    if (base === undefined) {
      throw new ReleaseError(
        "RELEASE_TARGET_MISSING",
        repo.id,
        `仓库 ${repo.id} 的目标分支 ${target} 不存在。`,
      );
    }
    resolvedTargets[repo.id] = target;
    tips[repo.id] = tip;
    targetBases[repo.id] = base;
  }

  return { kind: "release", targets: resolvedTargets, tips, targetBases, results: {} };
}

async function recordResult(
  deps: ReleaseDeps,
  file: string,
  manifest: WorkspaceManifest,
  results: Record<string, ReleaseResult>,
  repoId: string,
  result: ReleaseResult,
): Promise<Record<string, ReleaseResult>> {
  const next = { ...results, [repoId]: result };
  const operation = manifest.operation;
  if (operation !== null && operation.kind === "release") {
    saveManifest(file, { ...manifest, operation: { ...operation, results: next } });
  }
  deps.log?.(`release: recorded ${repoId} = ${result.status}`);
  return next;
}

/** 子仓库先于根仓库，与回收顺序一致。 */
function orderRepositories(manifest: WorkspaceManifest): ManifestRepository[] {
  return [
    ...manifest.repositories.filter((repo) => repo.path !== "."),
    ...manifest.repositories.filter((repo) => repo.path === "."),
  ];
}

/**
 * 清掉上次崩溃留下的临时工作树：先让 git 忘记登记，再删残留目录。
 * 只操作 tmpRoot 下的路径——调用方已确认该路径归本插件所有。
 */
async function clearTempPath(exec: Exec, repo: string, path: string): Promise<void> {
  if (!existsSync(path)) {
    return;
  }
  await removeWorktreeForce(exec, repo, path);
  if (existsSync(path)) {
    rmSync(path, { recursive: true, force: true });
  }
}
