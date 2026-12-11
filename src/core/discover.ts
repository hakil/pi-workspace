import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import type { RepoConfig, RepoOverride, WorkspaceConfig } from "./config.ts";
import { isRepoRoot, runGit, type Exec } from "./git.ts";
import { PathError, validateRepoLayout } from "./paths.ts";

export type DiscoverErrorCode =
  | "DISCOVER_FAILED"
  | "DISCOVER_OVERRIDE_UNMATCHED"
  | "DISCOVER_ID_DUPLICATE";

export class DiscoverError extends Error {
  readonly code: DiscoverErrorCode;
  readonly subject: string;

  constructor(code: DiscoverErrorCode, subject: string, message: string) {
    super(message);
    this.name = "DiscoverError";
    this.code = code;
    this.subject = subject;
  }
}

export interface DiscoverOptions {
  /** 跳过的一级目录名，默认值已覆盖常见噪音 */
  excludeNames?: string[];
  log?: (line: string) => void;
}

const DEFAULT_EXCLUDES = ["node_modules", "target", "dist", "build", "logs", "plans"];

/** 自动发现到的一个仓库：id 来自 git remote，path 是目录名。 */
export interface DiscoveredRepo {
  id: string;
  path: string;
}

/**
 * 从 remote.origin.url 提取仓库名：
 *   https://host/group/name.git → name
 *   git@host:group/name.git     → name
 * 没有 remote 时回退到目录名——本地仓库也能用，只是 id 与目录同名。
 */
export async function readGitRepoName(exec: Exec, dir: string): Promise<string | undefined> {
  const result = await runGit(exec, dir, ["config", "--get", "remote.origin.url"]);
  if (result.code !== 0) {
    return undefined;
  }
  const url = result.stdout.trim();
  if (url.length === 0) {
    return undefined;
  }
  const trimmed = url.replace(/\.git$/i, "");
  const segments = trimmed.split(/[/:\\]/).filter((part) => part.length > 0);
  const last = segments.at(-1);
  return last && last.length > 0 ? last : undefined;
}

/**
 * 扫描项目根的一级子目录，找出独立 Git 仓库。
 *
 * 判据：「目录里有 .git，且 rev-parse --show-toplevel 等于该目录」。
 * 只扫一级：递归会在大仓库里变慢，而且这类项目的仓库都在同一层。
 */
export async function discoverRepositories(
  exec: Exec,
  projectRoot: string,
  options?: DiscoverOptions,
): Promise<DiscoveredRepo[]> {
  const log = options?.log ?? (() => {});
  if (!existsSync(projectRoot)) {
    throw new DiscoverError("DISCOVER_FAILED", projectRoot, `项目根不存在：${projectRoot}`);
  }
  const excluded = new Set([...(options?.excludeNames ?? []), ...DEFAULT_EXCLUDES]);

  const candidates: string[] = [];
  for (const entry of readdirSync(projectRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    // 点开头的是工具目录（.git / .idea / .mvn / .pi），不可能是业务仓库
    if (name.startsWith(".")) continue;
    if (excluded.has(name)) continue;
    const full = join(projectRoot, name);
    // 先用 .git 存在性过滤，避免对每个目录都起一次 git 进程
    if (!existsSync(join(full, ".git"))) continue;
    candidates.push(name);
  }

  const found: DiscoveredRepo[] = [];
  const seenIds = new Map<string, string>();
  for (const path of candidates.sort()) {
    const full = join(projectRoot, path);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!(await isRepoRoot(exec, full))) {
      log(`discover: ${path} 有 .git 但不是仓库根，跳过`);
      continue;
    }
    const gitName = await readGitRepoName(exec, full);
    const id = gitName ?? path;
    if (gitName && gitName !== path) {
      log(`discover: ${path} 的 git 名为 ${gitName}，用其作为 id`);
    }
    const previous = seenIds.get(id);
    if (previous !== undefined) {
      throw new DiscoverError(
        "DISCOVER_ID_DUPLICATE",
        id,
        `两个目录指向同一个 git 仓库 ${id}：${previous} 与 ${path}。` +
          `请在配置里用 path 别名区分，或移除其中一个。`,
      );
    }
    seenIds.set(id, path);
    found.push({ id, path });
  }

  log(`discover: ${found.length} 个仓库来自 ${candidates.length} 个候选目录`);
  return found;
}

export interface ResolveOptions {
  /** 自动发现的结果；不传则内部调用 discoverRepositories */
  discovered?: DiscoveredRepo[];
  log?: (line: string) => void;
}

/**
 * 合成最终仓库表：自动发现 + 配置覆盖 + 项目默认值。
 *
 * 优先级：仓库条目 > 项目 defaults > 内置默认。
 * 条目按 id（git 名）或 path（目录名）任一匹配，两种写法都能用来排除/覆盖。
 *
 * **根仓库自动包含**：项目根本身是 Git 仓库时就加入（path="."），不需要手写配置。
 * 理由：工作区建在 `<项目根>/.pi/workspaces/<id>`，没有根 worktree 就没有
 * pom.xml / mvnw / settings.xml，聚合构建无法进行；而“忘了写这一行”是真实的漏配来源。
 * 想排除它就在配置里写 `{ "path": ".", "exclude": true }`。
 */
export async function resolveRepositories(
  exec: Exec,
  config: WorkspaceConfig,
  options?: ResolveOptions,
): Promise<RepoConfig[]> {
  const log = options?.log ?? (() => {});
  const discovered = options?.discovered ?? (await discoverRepositories(exec, config.projectRoot, { log }));
  const candidates = await withRootRepo(exec, config.projectRoot, discovered, log);
  const result = expandOverrides(config, candidates, log);
  assertLayout(result);
  return result;
}

async function withRootRepo(
  exec: Exec,
  projectRoot: string,
  discovered: DiscoveredRepo[],
  log: (line: string) => void,
): Promise<DiscoveredRepo[]> {
  if (discovered.some((entry) => entry.path === ".")) {
    return discovered;
  }
  if (!(await isRepoRoot(exec, projectRoot))) {
    log("discover: 项目根不是 Git 仓库，不含根仓库");
    return discovered;
  }
  const rootId = (await readGitRepoName(exec, projectRoot)) ?? basename(projectRoot);
  log(`discover: 项目根本身是仓库，id=${rootId}`);
  return [{ id: rootId, path: "." }, ...discovered];
}

/**
 * 纯函数：把自动发现结果与配置覆盖合成仓库表。不调 Git，便于单测。
 * 条目按 id（git 名）或 path（目录名）任一匹配。
 */
export function expandOverrides(
  config: WorkspaceConfig,
  discovered: DiscoveredRepo[],
  log: (line: string) => void = () => {},
): RepoConfig[] {
  const claimed = new Set<RepoOverride>();
  const match = (entry: DiscoveredRepo): RepoOverride | undefined => {
    const found = config.repositories.find(
      (override) =>
        !claimed.has(override) && (override.id === entry.id || override.path === entry.path),
    );
    if (found) {
      claimed.add(found);
    }
    return found;
  };

  const result: RepoConfig[] = [];

  for (const entry of discovered) {
    const override = match(entry);
    if (override?.exclude) {
      log(`discover: ${entry.path} 被配置排除`);
      continue;
    }
    result.push({
      id: override?.id ?? entry.id,
      path: entry.path,
      baseRef: override?.baseRef ?? config.defaults.baseRef,
      integrationRef:
        override?.integrationRef !== undefined
          ? override.integrationRef
          : config.defaults.integrationRef,
    });
  }

  // 配了但没匹配上的条目：exclude 可以指向不存在的仓库，其余视为配错
  for (const override of config.repositories) {
    if (claimed.has(override) || override.exclude) continue;
    throw new DiscoverError(
      "DISCOVER_OVERRIDE_UNMATCHED",
      override.id,
      `配置里的仓库 ${override.id}${override.path ? `（path=${override.path}）` : ""} ` +
        `在 ${config.projectRoot} 下找不到对应仓库。` +
        `自动发现到：${discovered.map((entry) => `${entry.id}(${entry.path})`).join(", ") || "<无>"}`,
    );
  }

  if (result.length === 0) {
    throw new DiscoverError(
      "DISCOVER_FAILED",
      config.projectRoot,
      `${config.projectRoot} 下没有可用仓库：自动发现 0 个，配置里也没有条目。`,
    );
  }

  return result;
}

function assertLayout(repos: RepoConfig[]): void {
  try {
    validateRepoLayout(repos.map((repo) => ({ id: repo.id, path: repo.path })));
  } catch (error) {
    if (error instanceof PathError) {
      throw new DiscoverError("DISCOVER_FAILED", error.subject, `仓库布局非法：${error.message}`);
    }
    throw error;
  }
}

export function findRepoConfig(repos: RepoConfig[], idOrPath: string): RepoConfig | undefined {
  return repos.find((repo) => repo.id === idOrPath) ?? repos.find((repo) => repo.path === idOrPath);
}
