import { existsSync } from "node:fs";
import { join } from "node:path";

import type { RepoConfig, WorkspaceConfig } from "../core/config.ts";
import {
  GitError,
  addWorktree,
  branchTip,
  currentBranch,
  enableWorktreeConfig,
  isRepoRoot,
  refExists,
  resolveRef,
  rootTracksPath,
  runGit,
  setWorktreeExcludesFile,
  worktreeConfigEnabled,
  type Exec,
} from "../core/git.ts";
import { ignoreFileFor, refreshIgnoreFile } from "../core/ignore.ts";
import {
  manifestFileFor,
  saveManifest,
  type ManifestRepository,
  type WorkspaceManifest,
} from "../core/manifest.ts";
import { workspacesBaseFor, workspaceRootFor } from "../core/paths.ts";

export type CreateErrorCode =
  | "CREATE_TARGET_EXISTS"
  | "CREATE_BRANCH_EXISTS"
  | "CREATE_PATH_OCCUPIED"
  | "CREATE_NOT_REPO"
  | "CREATE_ROOT_TRACKS_SUBREPO"
  | "CREATE_GITIGNORE_NOT_IGNORING"
  | "CREATE_WORKTREE_CONFIG_DECLINED"
  | "CREATE_SESSION_FAILED"
  | "CREATE_REF_NOT_FOUND";

export class CreateError extends Error {
  readonly code: CreateErrorCode;
  readonly subject: string;

  constructor(code: CreateErrorCode, subject: string, message: string) {
    super(message);
    this.name = "CreateError";
    this.code = code;
    this.subject = subject;
  }
}

export interface CreatePlan {
  config: WorkspaceConfig;
  label: string;
  /**
   * 已合成的仓库表（自动发现 + 覆盖 + 默认值）。
   * 由调用方先解析一次，避免 create 内部重复扫描目录。
   */
  repositories: RepoConfig[];
  /** 未指定（undefined）时取全部仓库；空数组表示只要根仓库 */
  repoIds?: string[];
  /** 本次创建统一使用的基线，覆盖每个仓库的 baseRef（对应 --base） */
  baseRefOverride?: string;
  /** 新 Pi session id，同时用作目录名与分支后缀 */
  newSessionId: string;
  configDirName?: string;
}

export interface CreateDeps {
  exec: Exec;
  agentDir: string;
  /**
   * 由 Pi 层实现：在 workspaceRoot 准备一个只含 header 的新会话文件，**不切过去**。
   * 切换由调用方在清单落盘后单独执行，避免在切换后才写 ready——
   * 否则中途失败会出现“已切换但清单还停在 creating”。
   */
  allocateSession: (workspaceRoot: string, sessionId: string) => Promise<{ sessionFile: string }>;
  /** 首次启用 worktreeConfig 前确认；返回 false 则中止。 */
  confirmWorktreeConfig?: (repo: string, current: string | undefined) => Promise<boolean>;
  /** 不阻断创建但用户必须知道的事实（如某仓库没有集成分支） */
  warn?: (line: string) => void;
  log?: (line: string) => void;
}

export interface PreflightResult {
  repositories: Array<{
    config: RepoConfig;
    source: string;
    baseCommit: string;
    /** 实际可用的集成分支；配置里写了但解析不出时为 null */
    integrationRef: string | null;
  }>;
  workspaceRoot: string;
  /** 不阻断创建、但必须告知用户的事实 */
  warnings: string[];
}

export function branchNameFor(sessionId: string): string {
  return `pi/ws/${sessionId}`;
}

/**
 * 预检：任何一项不通过就整体中止，一个 worktree 都不建。
 * 所有检查在写盘之前完成。
 */
export async function preflight(deps: CreateDeps, plan: CreatePlan): Promise<PreflightResult> {
  const { exec } = deps;
  const configDirName = plan.configDirName ?? ".pi";
  const workspaceRoot = workspaceRootFor(plan.config.projectRoot, plan.newSessionId, configDirName);

  if (existsSync(workspaceRoot)) {
    throw new CreateError(
      "CREATE_TARGET_EXISTS",
      plan.newSessionId,
      `工作区目录已存在：${workspaceRoot}`,
    );
  }

  const selected = selectRepos(plan);
  const repositories: PreflightResult["repositories"] = [];
  const warnings: string[] = [];

  const rootRepo = selected.find((repo) => repo.path === ".");
  if (rootRepo) {
    await assertGitignoreIgnoresConfigDir(exec, plan.config.projectRoot, configDirName);
  }

  for (const repo of selected) {
    const source =
      repo.path === "." ? plan.config.projectRoot : join(plan.config.projectRoot, ...repo.path.split("/"));
    if (!existsSync(source)) {
      throw new CreateError("CREATE_NOT_REPO", repo.id, `仓库目录不存在：${source}`);
    }
    if (!(await isRepoRoot(exec, source))) {
      throw new CreateError(
        "CREATE_NOT_REPO",
        repo.id,
        `${repo.path} 不是独立仓库根（期望 ${source}）`,
      );
    }
    if (await branchTip(exec, source, branchNameFor(plan.newSessionId))) {
      throw new CreateError(
        "CREATE_BRANCH_EXISTS",
        repo.id,
        `分支 ${branchNameFor(plan.newSessionId)} 已存在于 ${repo.path}`,
      );
    }
    let baseCommit: string;
    try {
      baseCommit = await resolveRef(exec, source, repo.baseRef);
    } catch (error) {
      if (error instanceof GitError) {
        throw new CreateError(
          "CREATE_REF_NOT_FOUND",
          repo.id,
          `无法解析 ${repo.path} 的基线 ${repo.baseRef}`,
        );
      }
      throw error;
    }
    // integrationRef 只用于 finish 的默认目标与回收时的保守判断，
    // 不参与建 worktree。因此它解析不出时**不能**阻断创建——
    // 而是降为「未配置」（回收时该仓库的新分支只会被保留，不会被误删），并明确告知。
    let integrationRef: string | null = repo.integrationRef ?? null;
    if (integrationRef !== null && !(await refExists(exec, source, integrationRef))) {
      warnings.push(
        `仓库 ${repo.id} 没有分支 ${integrationRef}，已按「未配置集成分支」处理：` +
          `finish 时需手动选目标，回收时它的新分支会被保留而不自动删除。`,
      );
      integrationRef = null;
    }
    repositories.push({ config: repo, source, baseCommit, integrationRef });
  }

  // 根源仓库不得已跟踪子仓库路径，否则根 worktree 的内容不干净
  if (rootRepo) {
    for (const repo of selected) {
      if (repo.path === ".") {
        continue;
      }
      if (await rootTracksPath(exec, plan.config.projectRoot, repo.path)) {
        throw new CreateError(
          "CREATE_ROOT_TRACKS_SUBREPO",
          repo.id,
          `根仓库已跟踪 ${repo.path}，无法在该结构上创建工作区。请先从根仓库索引移除该路径。`,
        );
      }
    }
  }

  return { repositories, workspaceRoot, warnings };
}

function selectRepos(plan: CreatePlan): RepoConfig[] {
  const applyOverride = (repo: RepoConfig): RepoConfig =>
    plan.baseRefOverride ? { ...repo, baseRef: plan.baseRefOverride } : repo;

  if (plan.repoIds === undefined) {
    return plan.repositories.map(applyOverride);
  }
  if (plan.repoIds.length === 0) {
    // 空数组 = 只要根仓库（根没有提交会退化为空，由后续流程报错）
    return plan.repositories.filter((repo) => repo.path === ".").map(applyOverride);
  }
  const wanted = new Set(plan.repoIds);
  const selected = plan.repositories.filter(
    (repo) => wanted.has(repo.id) || repo.path === ".",
  );
  const missing = [...wanted].filter((id) => !plan.repositories.some((repo) => repo.id === id));
  if (missing.length > 0) {
    throw new CreateError(
      "CREATE_NOT_REPO",
      missing.join(","),
      `配置里没有这些仓库：${missing.join(", ")}。可用：${plan.repositories.map((repo) => repo.id).join(", ")}`,
    );
  }
  return selected.map(applyOverride);
}

async function assertGitignoreIgnoresConfigDir(exec: Exec, sourceRoot: string, configDirName: string): Promise<void> {
  const result = await runGit(exec, sourceRoot, ["check-ignore", "-q", `${configDirName}/`]);
  if (result.code !== 0) {
    throw new CreateError(
      "CREATE_GITIGNORE_NOT_IGNORING",
      sourceRoot,
      `根仓库的 .gitignore 未忽略 ${configDirName}/。请先加入该规则，否则工作区会出现在 git status 中。`,
    );
  }
}

/**
 * 建工作区：根 worktree 先建并设独立忽略规则，再建子仓库。
 * 中途失败保留 creating 清单，由 recover 续做。
 */
export async function createWorkspace(deps: CreateDeps, plan: CreatePlan): Promise<WorkspaceManifest> {
  const { exec, log } = deps;
  const configDirName = plan.configDirName ?? ".pi";
  const logLine = log ?? (() => {});
  const pre = await preflight(deps, plan);
  const branch = branchNameFor(plan.newSessionId);
  for (const warning of pre.warnings) {
    logLine(`warning: ${warning}`);
    deps.warn?.(warning);
  }

  const rootEntry = pre.repositories.find((entry) => entry.config.path === ".");
  if (rootEntry) {
    const enabled = await worktreeConfigEnabled(exec, rootEntry.source);
    if (!enabled && deps.confirmWorktreeConfig) {
      const current = await currentBranch(exec, rootEntry.source);
      const ok = await deps.confirmWorktreeConfig(rootEntry.source, current);
      if (!ok) {
        throw new CreateError(
          "CREATE_WORKTREE_CONFIG_DECLINED",
          rootEntry.config.id,
          "未确认启用 extensions.worktreeConfig，已中止创建工作区。",
        );
      }
    }
    if (!enabled) {
      await enableWorktreeConfig(exec, rootEntry.source);
      logLine(`enabled extensions.worktreeConfig in ${rootEntry.source}`);
    }
  }

  const manifest: WorkspaceManifest = {
    version: 1,
    id: plan.newSessionId,
    projectId: projectIdOf(plan.config.projectRoot),
    label: plan.label,
    phase: "creating",
    workspaceRoot: pre.workspaceRoot,
    sourceRoot: plan.config.projectRoot,
    sessionFile: null,
    operation: null,
    repositories: pre.repositories.map(toManifestRepo(plan, branch)),
    releases: [],
  };
  const manifestFile = manifestFileFor(deps.agentDir, plan.newSessionId);
  saveManifest(manifestFile, manifest);
  logLine(`manifest created at ${manifestFile}`);

  try {
    // 根仓库优先：子仓库目录会被放进它的工作树里
    const ordered = [
      ...pre.repositories.filter((entry) => entry.config.path === "."),
      ...pre.repositories.filter((entry) => entry.config.path !== "."),
    ];

    for (const entry of ordered) {
      const targetPath =
        entry.config.path === "."
          ? pre.workspaceRoot
          : join(pre.workspaceRoot, ...entry.config.path.split("/"));
      await addWorktree(exec, {
        repo: entry.source,
        path: targetPath,
        branch,
        baseCommit: entry.baseCommit,
      });
      logLine(`worktree added ${entry.config.id} → ${targetPath}`);
    }

    if (rootEntry) {
      const refreshed = refreshIgnoreFile(
        deps.agentDir,
        plan.newSessionId,
        pre.repositories.map((entry) => entry.config.path),
      );
      await setWorktreeExcludesFile(exec, pre.workspaceRoot, refreshed.file);
      logLine(`root worktree configured to ignore subrepos via ${refreshed.file}`);
    }
  } catch (error) {
    // 保留 creating 清单：recover 依据实际 Git 状态续做或回退
    logLine(`create failed mid-way: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }

  const manifestFile2 = manifestFileFor(deps.agentDir, plan.newSessionId);
  const ready: WorkspaceManifest = { ...manifest, phase: "ready" };
  try {
    const session = await deps.allocateSession(pre.workspaceRoot, plan.newSessionId);
    const problems = checkSessionFilePlacement(session.sessionFile, pre.workspaceRoot);
    if (problems) {
      throw new Error(problems);
    }
    ready.sessionFile = session.sessionFile;
    saveManifest(manifestFile2, ready);
    logLine(`session allocated: ${session.sessionFile}`);
    return ready;
  } catch (error) {
    saveManifest(manifestFile2, { ...ready, phase: "creating", sessionFile: null });
    throw new CreateError(
      "CREATE_SESSION_FAILED",
      plan.newSessionId,
      `工作树已建好，但创建会话失败：${error instanceof Error ? error.message : String(error)}。用 /workspace recover ${plan.newSessionId.slice(0, 8)} 续做。`,
    );
  }
}

/**
 * 会话文件不能落在工作区内：它会被根 worktree 当成未跟踪文件，
 * 导致 status 不干净、abandon 时 `worktree remove` 被拒。
 */
export function checkSessionFilePlacement(sessionFile: string, workspaceRoot: string): string | undefined {
  const file = sessionFile.replaceAll("\\", "/").toLowerCase();
  const root = workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  if (file === root || file.startsWith(`${root}/`)) {
    return `会话文件不能放在工作区内：${sessionFile}\nPi 的 session 目录应在 agent 的 sessions 下，请检查 --session-dir 或 sessionDir 设置。`;
  }
  return undefined;
}

function toManifestRepo(plan: CreatePlan, branch: string) {
  return (entry: {
    config: RepoConfig;
    source: string;
    baseCommit: string;
    integrationRef: string | null;
  }): ManifestRepository => ({
    id: entry.config.id,
    source: entry.source,
    path: entry.config.path,
    baseCommit: entry.baseCommit,
    integrationRef: entry.integrationRef,
    branch,
  });
}

/** 供 create 的失败提示使用：把 id 映射到可读的短标识。 */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** 工作区基目录是否已存在，用于判断能否直接建。 */
export function workspaceBaseExists(sourceRoot: string, configDirName = ".pi"): boolean {
  return existsSync(workspacesBaseFor(sourceRoot, configDirName));
}

/** 忽略文件路径，供 status 报告滞后。 */
export function ignoreFileForSession(agentDir: string, sessionId: string): string {
  return ignoreFileFor(agentDir, sessionId);
}

/** 项目标识：用根目录名，仅用于清单展示与日志，不参与路径推导。 */
export function projectIdOf(projectRoot: string): string {
  const normalized = projectRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const segments = normalized.split("/").filter((part) => part.length > 0);
  return segments.at(-1) ?? normalized;
}