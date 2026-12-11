/**
 * Git 语义封装。不 import 宿主包：调用方注入 exec。
 * 所有函数显式传 cwd——不传会落到 session cwd，而不是目标仓库。
 */

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type Exec = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
) => Promise<ExecResult>;

export type GitErrorCode =
  | "GIT_NOT_REPO"
  | "GIT_REF_NOT_FOUND"
  | "GIT_COMMAND_FAILED"
  | "GIT_CWD_MISSING";

export class GitError extends Error {
  readonly code: GitErrorCode;
  readonly cwd: string;
  readonly args: string[];

  constructor(code: GitErrorCode, cwd: string, args: string[], message: string) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.cwd = cwd;
    this.args = args;
  }
}

const TIMEOUT = 30_000;

/**
 * 执行 git 并返回原始结果。不抛错——是否算失败由调用方按 code 判断。
 */
export async function runGit(exec: Exec, cwd: string, args: string[]): Promise<ExecResult> {
  const result = await exec("git", args, { cwd, timeout: TIMEOUT });
  const diagnostic = `${result.stderr}\n${result.stdout}`;
  if (
    result.code !== 0 &&
    /ENOENT|no such file or directory|not a directory/i.test(diagnostic) &&
    !/not a git repository/i.test(diagnostic)
  ) {
    // pi.exec 在 cwd 不存在时返回 spawn ENOENT，看上去像 git 缺失
    throw new GitError("GIT_CWD_MISSING", cwd, args, `目录不存在或不可访问：${cwd}`);
  }
  return result;
}

async function mustRun(exec: Exec, cwd: string, args: string[]): Promise<string> {
  const result = await runGit(exec, cwd, args);
  if (result.code !== 0) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      cwd,
      args,
      `git ${args.join(" ")} 失败（code ${result.code}）：${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
  return result.stdout;
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
}

export async function worktreeList(exec: Exec, repo: string): Promise<WorktreeEntry[]> {
  const out = await mustRun(exec, repo, ["worktree", "list", "--porcelain"]);
  const entries: WorktreeEntry[] = [];
  let current: Partial<WorktreeEntry> | undefined;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current?.path) {
        entries.push(finalize(current));
      }
      current = { path: line.slice("worktree ".length), bare: false, detached: false };
    } else if (current) {
      if (line.startsWith("HEAD ")) {
        current.head = line.slice(5);
      } else if (line.startsWith("branch ")) {
        current.branch = line.slice(7);
      } else if (line === "bare") {
        current.bare = true;
      } else if (line === "detached") {
        current.detached = true;
      }
    }
  }
  if (current?.path) {
    entries.push(finalize(current));
  }
  return entries;
}

function finalize(entry: Partial<WorktreeEntry>): WorktreeEntry {
  return {
    path: entry.path ?? "",
    head: entry.head,
    branch: entry.branch,
    bare: entry.bare ?? false,
    detached: entry.detached ?? false,
  };
}

/** 是否为独立仓库根（有 .git 且 rev-parse 指向自己）。 */
export async function isRepoRoot(exec: Exec, dir: string): Promise<boolean> {
  const result = await runGit(exec, dir, ["rev-parse", "--show-toplevel"]);
  if (result.code !== 0) {
    return false;
  }
  const top = result.stdout.trim().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const self = dir.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return top === self;
}

/** 解析 ref 为 40 位 SHA；解析不出抛 GIT_REF_NOT_FOUND。 */
export async function resolveRef(exec: Exec, repo: string, ref: string): Promise<string> {
  const result = await runGit(exec, repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
  const sha = result.stdout.trim();
  if (result.code !== 0 || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new GitError(
      "GIT_REF_NOT_FOUND",
      repo,
      ["rev-parse", ref],
      `无法解析 ref ${ref}（仓库 ${repo}）`,
    );
  }
  return sha.toLowerCase();
}

/** 分支 tip；分支不存在返回 undefined（用于「已删除」判定，不算错误）。 */
export async function branchTip(exec: Exec, repo: string, branch: string): Promise<string | undefined> {
  const result = await runGit(exec, repo, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  const sha = result.stdout.trim();
  return result.code === 0 && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : undefined;
}

export async function refExists(exec: Exec, repo: string, ref: string): Promise<boolean> {
  const result = await runGit(exec, repo, ["rev-parse", "--verify", "--quiet", ref]);
  return result.code === 0;
}

/** a 是否为 b 的祖先（a 已并入 b）。 */
export async function isAncestor(exec: Exec, repo: string, a: string, b: string): Promise<boolean> {
  const result = await runGit(exec, repo, ["merge-base", "--is-ancestor", a, b]);
  return result.code === 0;
}

export interface DirtyReport {
  modified: string[];
  untracked: string[];
  ignored: string[];
  clean: boolean;
}

export interface DirtyOptions {
  /**
   * 不算作“脏”的相对路径前缀。
   * 根 worktree 里嵌的子仓库目录就是被 excludesFile 忽略的，它们不是用户改动，
   * 不应让根仓库永远显示为脏。
   */
  ignorePaths?: string[];
}

/**
 * 删除前预检。ignored 必须单独查：status 不列被忽略文件，
 * 但 worktree remove 会真的删掉它们。
 */
export async function inspectDirty(
  exec: Exec,
  dir: string,
  options?: DirtyOptions,
): Promise<DirtyReport> {
  const ignoredPrefixes = (options?.ignorePaths ?? [])
    .map((path) => path.replaceAll("\\", "/").replace(/\/+$/, ""))
    .filter((path) => path.length > 0 && path !== ".");
  const isNoise = (path: string): boolean => {
    const normalized = path.replaceAll("\\", "/");
    return ignoredPrefixes.some(
      (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
    );
  };

  const status = await runGit(exec, dir, ["status", "--porcelain", "-z"]);
  const modified: string[] = [];
  const untracked: string[] = [];
  if (status.code !== 0) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      dir,
      ["status"],
      `读取工作树状态失败：${status.stderr.trim()}`,
    );
  }
  for (const record of status.stdout.split("\0")) {
    if (record.length < 4) {
      continue;
    }
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (isNoise(path)) {
      continue;
    }
    if (code === "??") {
      untracked.push(path);
    } else {
      modified.push(path);
    }
  }

  const ignoredResult = await runGit(exec, dir, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
  ]);
  const ignored =
    ignoredResult.code === 0
      ? ignoredResult.stdout.split("\0").filter((path) => path.length > 0 && !isNoise(path))
      : [];

  return {
    modified,
    untracked,
    ignored,
    clean: modified.length === 0 && untracked.length === 0 && ignored.length === 0,
  };
}

export interface AddWorktreeOptions {
  repo: string;
  path: string;
  branch: string;
  baseCommit: string;
}

/** 建 worktree。<分支> <路径> <基线>，不设 upstream。 */
export async function addWorktree(exec: Exec, options: AddWorktreeOptions): Promise<void> {
  const result = await runGit(exec, options.repo, [
    "worktree",
    "add",
    "--no-track",
    "-b",
    options.branch,
    options.path,
    options.baseCommit,
  ]);
  if (result.code !== 0) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      options.repo,
      ["worktree", "add", options.path],
      `创建工作树失败：${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
}

/** 非强制移除。被忽略的文件也会被删，调用方必须先 inspectDirty。 */
export async function removeWorktree(exec: Exec, repo: string, path: string): Promise<void> {
  const result = await runGit(exec, repo, ["worktree", "remove", path]);
  if (result.code !== 0) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      repo,
      ["worktree", "remove", path],
      `移除工作树失败：${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
}

/**
 * 强制移除。**只能用于我们自己建的临时工作树**：调用方已确认路径归本插件所有，
 * 且失败场景（如合并冲突后无法 abort）下也必须把临时目录清掉。
 * 用户工作区一律走 `removeWorktree`（不带 --force）。
 */
export async function removeWorktreeForce(exec: Exec, repo: string, path: string): Promise<void> {
  await runGit(exec, repo, ["worktree", "remove", "--force", path]);
  await runGit(exec, repo, ["worktree", "prune"]);
}

/**
 * 在指定路径 checkout **已存在的分支**（不新建）。
 * 分支已在其他工作树 checkout 时 Git 自己会拒绝——这是我们要的保护，不是错误。
 */
export async function addWorktreeOnBranch(
  exec: Exec,
  options: { repo: string; path: string; branch: string },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const result = await runGit(exec, options.repo, ["worktree", "add", options.path, options.branch]);
  if (result.code === 0) {
    return { ok: true };
  }
  return { ok: false, reason: (result.stderr || result.stdout).trim() };
}

/** 两点的提交数（`a..b`）。解析失败返回 0。 */
export async function revListCount(exec: Exec, repo: string, from: string, to: string): Promise<number> {
  const result = await runGit(exec, repo, ["rev-list", "--count", `${from}..${to}`]);
  if (result.code !== 0) {
    return 0;
  }
  return Number.parseInt(result.stdout.trim(), 10) || 0;
}

/** 列出本地分支名（不含远程）。 */
export async function listLocalBranches(exec: Exec, repo: string): Promise<string[]> {
  const result = await runGit(exec, repo, [
    "for-each-ref",
    "--format=%(refname:short)",
    "--sort=refname",
    "refs/heads",
  ]);
  if (result.code !== 0) {
    return [];
  }
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 在 dir 里执行合并；不抛错，由调用方根据 code 决定后续。 */
export async function mergeBranch(
  exec: Exec,
  dir: string,
  branch: string,
): Promise<{ ok: boolean; output: string }> {
  const result = await runGit(exec, dir, ["merge", "--no-edit", branch]);
  return { ok: result.code === 0, output: (result.stdout + result.stderr).trim() };
}

/** 冲突后回退，保证临时的树回到可移除状态。 */
export async function abortMerge(exec: Exec, dir: string): Promise<void> {
  await runGit(exec, dir, ["merge", "--abort"]);
}

/** HEAD 的 SHA；失败返回 undefined。 */
export async function headCommit(exec: Exec, dir: string): Promise<string | undefined> {
  const result = await runGit(exec, dir, ["rev-parse", "HEAD"]);
  const sha = result.stdout.trim();
  return result.code === 0 && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : undefined;
}

/** 当前出错的路径列表（合并冲突时给用户看）。 */
export async function conflictedPaths(exec: Exec, dir: string): Promise<string[]> {
  const result = await runGit(exec, dir, ["diff", "--name-only", "--diff-filter=U"]);
  if (result.code !== 0) {
    return [];
  }
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 只用于已确认并入的分支；拒绝时抛错，不改 -D。 */
export async function deleteBranch(
  exec: Exec,
  repo: string,
  branch: string,
  mergeRef?: string,
): Promise<void> {
  const args = mergeRef
    ? [
        "-c",
        `branch.${branch}.remote=.`,
        "-c",
        `branch.${branch}.merge=${mergeRef}`,
        "branch",
        "-d",
        branch,
      ]
    : ["branch", "-d", branch];
  const result = await runGit(exec, repo, args);
  if (result.code !== 0) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      repo,
      ["branch", "-d", branch],
      `删除分支失败（不自动改用 -D）：${result.stderr.trim() || result.stdout.trim()}`,
    );
  }
}

/** 分支是否设了 upstream。已并入但被外部设 upstream 时应停止自动删。 */
export async function hasUpstream(exec: Exec, repo: string, branch: string): Promise<boolean> {
  const result = await runGit(exec, repo, [
    "for-each-ref",
    "--format=%(upstream)",
    `refs/heads/${branch}`,
  ]);
  return result.code === 0 && result.stdout.trim().length > 0;
}

export async function worktreeConfigEnabled(exec: Exec, repo: string): Promise<boolean> {
  const result = await runGit(exec, repo, ["config", "--local", "--get", "extensions.worktreeConfig"]);
  return result.code === 0 && result.stdout.trim() === "true";
}

export async function enableWorktreeConfig(exec: Exec, repo: string): Promise<void> {
  const result = await runGit(exec, repo, ["config", "--local", "extensions.worktreeConfig", "true"]);
  if (result.code !== 0) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      repo,
      ["config", "extensions.worktreeConfig"],
      `启用 worktreeConfig 失败：${result.stderr.trim()}`,
    );
  }
}

export async function setWorktreeExcludesFile(
  exec: Exec,
  worktreeRoot: string,
  ignoreFile: string,
): Promise<void> {
  const result = await runGit(exec, worktreeRoot, [
    "config",
    "--worktree",
    "core.excludesFile",
    ignoreFile,
  ]);
  if (result.code !== 0) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      worktreeRoot,
      ["config", "--worktree", "core.excludesFile"],
      `设置 worktree 忽略文件失败：${result.stderr.trim()}`,
    );
  }
}

/** 根仓库是否已跟踪某个子仓库路径（会把子仓库内容当自己的文件）。 */
export async function rootTracksPath(exec: Exec, repo: string, relativePath: string): Promise<boolean> {
  const result = await runGit(exec, repo, ["ls-files", "--", relativePath]);
  return result.code === 0 && result.stdout.trim().length > 0;
}

export async function currentBranch(exec: Exec, repo: string): Promise<string | undefined> {
  const result = await runGit(exec, repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const name = result.stdout.trim();
  return result.code === 0 && name.length > 0 && name !== "HEAD" ? name : undefined;
}
