import { isAbsolute, join, relative, sep } from "node:path";

/** 项目内配置文件名，位于 `<项目根>/<configDir>/workspace.json`。 */
export const CONFIG_FILENAME = "workspace.json";

export type PathErrorCode =
  | "PATH_ABSOLUTE"
  | "PATH_ESCAPE"
  | "PATH_EMPTY"
  | "PATH_OVERLAP"
  | "PATH_DUPLICATE"
  | "ROOT_PATH_INVALID"
  | "REPO_ID_DUPLICATE"
  | "SESSION_ID_INVALID";

export class PathError extends Error {
  readonly code: PathErrorCode;
  readonly subject: string;

  constructor(code: PathErrorCode, subject: string, message: string) {
    super(message);
    this.name = "PathError";
    this.code = code;
    this.subject = subject;
  }
}

/**
 * 工作区根的唯一推导规则：<sourceRoot>/<configDir>/workspaces/<sessionId>。
 * 不接受外部传入的绝对路径，避免配置漂移。
 */
export function workspaceRootFor(
  sourceRoot: string,
  sessionId: string,
  configDirName = ".pi",
): string {
  assertSessionId(sessionId);
  return join(sourceRoot, configDirName, "workspaces", sessionId);
}

export function workspacesBaseFor(sourceRoot: string, configDirName = ".pi"): string {
  return join(sourceRoot, configDirName, "workspaces");
}

/**
 * session id 直接当目录名，必须排除路径分隔符、保留名与控制字符。
 * Pi 的 session id 是 UUID；这里放宽到安全文件名但不允许任何分隔符。
 */
export function assertSessionId(sessionId: string): void {
  const invalid =
    sessionId.length === 0 ||
    sessionId.length > 128 ||
    sessionId === "." ||
    sessionId === ".." ||
    /[\\/:*?"<>|\u0000-\u001f]/.test(sessionId) ||
    /[. ]$/.test(sessionId);
  if (invalid) {
    throw new PathError(
      "SESSION_ID_INVALID",
      sessionId,
      `session id 不能用作目录名：${JSON.stringify(sessionId)}`,
    );
  }
}

/**
 * 仓库在配置里写的相对路径归一化。只接受仓库内相对路径。
 * "." 表示工作区根自身，只有 root 仓库可以这样写。
 */
export function normalizeRepoPath(raw: string, repoId: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new PathError("PATH_EMPTY", repoId, `仓库 ${repoId} 的 path 为空`);
  }
  const slashed = trimmed.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (slashed.length === 0 || slashed === ".") {
    return ".";
  }
  if (isAbsolute(trimmed) || /^[a-zA-Z]:/.test(slashed) || slashed.startsWith("/")) {
    throw new PathError("PATH_ABSOLUTE", repoId, `仓库 ${repoId} 的 path 必须是相对路径：${raw}`);
  }
  const segments = slashed.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new PathError("PATH_ESCAPE", repoId, `仓库 ${repoId} 的 path 不能包含 ..：${raw}`);
  }
  if (segments.some((segment) => segment.length === 0 || segment === ".")) {
    throw new PathError("PATH_EMPTY", repoId, `仓库 ${repoId} 的 path 含空段：${raw}`);
  }
  return segments.join("/");
}

/** child 是否严格位于 parent 之下（不含相等）。 */
export function isStrictlyInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  if (rel.length === 0 || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
    return false;
  }
  return true;
}

export interface RepoPathEntry {
  id: string;
  path: string;
}

/**
 * 校验仓库布局，返回规范化后的条目。校验项：
 * - id 唯一
 * - 非 root 的 path 唯一，且互不嵌套
 * - 最多一个 root，其 path 必须是 "."
 *
 * root 是否跟踪子仓库需要读 Git 索引，不在本层判断。
 */
export function validateRepoLayout(entries: RepoPathEntry[]): RepoPathEntry[] {
  if (entries.length === 0) {
    throw new PathError("PATH_EMPTY", "repositories", "repositories 不能为空");
  }
  const seenIds = new Set<string>();
  const normalized: RepoPathEntry[] = [];
  let rootCount = 0;

  for (const entry of entries) {
    if (seenIds.has(entry.id)) {
      throw new PathError("REPO_ID_DUPLICATE", entry.id, `仓库 id 重复：${entry.id}`);
    }
    seenIds.add(entry.id);
    const path = normalizeRepoPath(entry.path, entry.id);
    if (path === ".") {
      rootCount += 1;
      if (rootCount > 1) {
        throw new PathError("ROOT_PATH_INVALID", entry.id, "只能有一个仓库使用 path \".\"");
      }
    }
    normalized.push({ id: entry.id, path });
  }

  const nonRoot = normalized.filter((entry) => entry.path !== ".");
  const seenPaths = new Map<string, string>();
  for (const entry of nonRoot) {
    const existing = seenPaths.get(entry.path);
    if (existing !== undefined) {
      throw new PathError(
        "PATH_DUPLICATE",
        entry.id,
        `仓库 ${existing} 与 ${entry.id} 使用同一 path：${entry.path}`,
      );
    }
    seenPaths.set(entry.path, entry.id);
  }
  for (const a of nonRoot) {
    for (const b of nonRoot) {
      if (a.id === b.id) {
        continue;
      }
      if (isStrictlyInside(a.path, b.path)) {
        throw new PathError(
          "PATH_OVERLAP",
          a.id,
          `仓库 ${a.id} 的 path 位于 ${b.id} 之内：${a.path} ⊂ ${b.path}`,
        );
      }
    }
  }

  return normalized;
}
