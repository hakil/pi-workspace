import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { loadWorkspaceConfig, type RepoConfig, type WorkspaceConfig } from "../core/config.ts";
import { runConfigCommand } from "./config.ts";
import { findRepoConfig, resolveRepositories } from "../core/discover.ts";
import type { Exec } from "../core/git.ts";
import type { ManifestRepository } from "../core/manifest.ts";
import { formatList, listWorkspaces, type WorkspaceSummary } from "./list.ts";
import { formatStatus, inspectWorkspace } from "./status.ts";
import { boolFlag, firstFlag, listFlag, parseArgs } from "./args.ts";
import { createWorkspace, CreateError, shortId } from "./create.ts";
import { RepoError, addRepo, removeRepo } from "./repo.ts";
import { buildFinishReport, formatFinishReport } from "./finish.ts";
import { AbandonError, abandonWorkspace, planAbandon, removeEmptyWorkspaceDir } from "./abandon.ts";
import {
  ReleaseError,
  checkTargets,
  executeRelease,
  planRelease,
  type ReleaseCandidate,
} from "./release.ts";
import { RepoPickerComponent, RepoPickerState, type PickerTheme, type RepoPickItem } from "./repo-picker.ts";
import { SwitchError, switchWorkspace } from "./switch.ts";
import { LeaveError, leaveWorkspace } from "./leave.ts";
import { recoverWorkspace, loadForRecovery } from "./recover.ts";
import { listManifestFiles, loadManifest, manifestFileFor, type WorkspaceManifest } from "../core/manifest.ts";

/** 由 Pi 层实现：在指定 cwd 准备一个只含 header 的新会话文件，不切。 */
export type AllocateSession = (
  ctx: ExtensionCommandContext,
  cwd: string,
  sessionId: string,
) => Promise<{ sessionFile: string }>;

/**
 * 由 Pi 层实现：切换会话。
 * 必须用 `ctx.switchSession(file, { withSession })` 实现——
 * switch 之后旧 ctx 不可再用，后续工作必须在 afterSwitch 里做。
 */
export type SwitchSession = (
  ctx: ExtensionCommandContext,
  sessionFile: string,
  afterSwitch?: (fresh: ExtensionCommandContext) => void,
) => Promise<{ cancelled: boolean; reason?: string }>;

/** 由 Pi 层实现：按清单记录建一个 worktree（recover 用）。 */
export type AddWorktree = (ctx: ExtensionCommandContext, repo: ManifestRepository, targetPath: string) => Promise<void>;

export interface RegisterOptions {
  agentDir: string;
  exec: Exec;
  /** 配置目录名（默认 .pi），由 CONFIG_DIR_NAME 注入 */
  configDirName: string;
  allocateSession: AllocateSession;
  switchSession: SwitchSession;
  addWorktree: AddWorktree;
  /** 诊断日志；不传则丢弃。 */
  log?: (line: string) => void;
}

interface CommandDeps {
  agentDir: string;
  exec: Exec;
  cwd: string;
  /** 配置目录名（默认 .pi），由 CONFIG_DIR_NAME 注入 */
  configDirName: string;
  log: (line: string) => void;
  notify: (line: string) => void;
  confirm: (title: string, message: string) => Promise<boolean>;
  input: (title: string, placeholder?: string) => Promise<string | undefined>;
  select: (title: string, options: string[]) => Promise<string | undefined>;
  /** 仓库多选；不可用（非 TUI）时返回 undefined，调用方转降级路径 */
  pickRepos: (items: RepoPickItem[], preselected: string[]) => Promise<string[] | undefined>;
  allocateSession: (cwd: string, sessionId: string) => Promise<{ sessionFile: string }>;
  switchSession: (
    sessionFile: string,
    afterSwitch?: (fresh: ExtensionCommandContext) => void,
  ) => Promise<{ cancelled: boolean; reason?: string }>;
  addWorktree: (repo: ManifestRepository, targetPath: string) => Promise<void>;
}

function requireConfig(cwd: string, configDirName: string): WorkspaceConfig {
  const config = loadWorkspaceConfig(cwd, configDirName);
  if (!config) {
    throw new Error(
      `找不到配置文件：${cwd} 及其上级都没有 ${configDirName}/workspace.json\n` +
        `运行 /workspace config 自动初始化（项目根取当前目录）。`,
    );
  }
  return config;
}

/** 清单里只存了 sourceRoot，add-repo 用它反查配置。 */
function requireConfigForRoot(sourceRoot: string, configDirName: string): WorkspaceConfig {
  const config = loadWorkspaceConfig(sourceRoot, configDirName);
  if (!config) {
    throw new Error(
      `工作区源根 ${sourceRoot} 下已找不到 ${configDirName}/workspace.json。` +
        `新增仓库需要配置；读取、切换与回收不受影响。`,
    );
  }
  return config;
}


export function registerWorkspaceCommands(pi: ExtensionAPI, options: RegisterOptions): void {
  pi.registerCommand("workspace", {
    description: "多仓库工作区：create / list / status / switch / leave / recover",
    getArgumentCompletions: (prefix: string) => {
      const subs = [
        "create",
        "list",
        "status",
        "switch",
        "leave",
        "recover",
        "add-repo",
        "remove-repo",
        "finish",
        "abandon",
        "config",
      ];
      const matches = subs.filter((sub) => sub.startsWith(prefix));
      return matches.length > 0 ? matches.map((sub) => ({ value: sub, label: sub })) : null;
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const deps: CommandDeps = {
        agentDir: options.agentDir,
        exec: options.exec,
        cwd: ctx.cwd,
        configDirName: options.configDirName,
        log: options.log ?? (() => {}),
        notify: (line) => ctx.ui.notify(line, "info"),
        confirm: (title, message) => ctx.ui.confirm(title, message),
        input: (title, placeholder) => ctx.ui.input(title, placeholder),
        select: (title, options) => ctx.ui.select(title, options),
        pickRepos: async (items, preselected) => {
          if (ctx.mode !== "tui") {
            return undefined;
          }
          return await ctx.ui.custom<string[] | undefined>(
            (_tui, piTheme, _kb, done) =>
              new RepoPickerComponent(new RepoPickerState(items, preselected), done, {
                // Pi 的 Theme.fg 参数是更窄的 ThemeColor 联合，结构上不兼容 string
                fg: (color, text) => piTheme.fg(color as Parameters<typeof piTheme.fg>[0], text),
              }),
            { overlay: true },
          );
        },
        allocateSession: (cwd, sessionId) => options.allocateSession(ctx, cwd, sessionId),
        switchSession: (sessionFile, afterSwitch) =>
          options.switchSession(ctx, sessionFile, afterSwitch),
        addWorktree: (repo, targetPath) => options.addWorktree(ctx, repo, targetPath),
      };
      const { positional, flags } = parseArgs(args);
      const sub = positional[0];
      try {
        if (sub === "list") {
          for (const line of formatList(
            listWorkspaces(deps.agentDir, { includeArchived: boolFlag(flags, "archived") }),
          )) {
            deps.notify(line);
          }
          return;
        }
        if (sub === "status") {
          await showStatus(deps, positional[1]);
          return;
        }
        if (sub === "create") {
          await runCreate(deps, positional.slice(1).join(" "), flags);
          return;
        }
        if (sub === "switch") {
          await runSwitch(deps, positional[1]);
          return;
        }
        if (sub === "leave") {
          await runLeave(deps);
          return;
        }
        if (sub === "recover") {
          await runRecover(deps, positional[1]);
          return;
        }
        if (sub === "add-repo") {
          await runAddRepo(deps, positional[1], flags);
          return;
        }
        if (sub === "remove-repo") {
          await runRemoveRepo(deps, positional[1]);
          return;
        }
        if (sub === "finish") {
          await runFinish(deps);
          return;
        }
        if (sub === "abandon") {
          await runAbandon(deps, positional[1], flags);
          return;
        }
        if (sub === "config") {
          await runConfigCommand({
            cwd: deps.cwd,
            configDirName: deps.configDirName,
            notify: deps.notify,
            confirm: deps.confirm,
            input: deps.input,
            select: deps.select,
            log: deps.log,
          });
          return;
        }
        deps.notify(
          sub
            ? `未知子命令：${sub}`
            : "用法：/workspace <create|list|status|switch|leave|recover> [参数]",
        );
      } catch (error) {
        deps.notify(formatError(error));
      }
    },
  });
}

async function showStatus(deps: CommandDeps, idOrUndefined: string | undefined): Promise<void> {
  const id = idOrUndefined ?? currentWorkspaceId(deps);
  if (!id) {
    deps.notify("不在工作区内。用法：/workspace status <id>");
    return;
  }
  const manifest = loadManifest(manifestFileFor(deps.agentDir, id));
  if (!manifest) {
    deps.notify(`找不到工作区清单：${id}`);
    return;
  }
  const status = await inspectWorkspace(deps.exec, manifest);
  for (const line of formatStatus(status)) {
    deps.notify(line);
  }
}

function currentWorkspaceId(deps: CommandDeps): string | undefined {
  for (const file of listManifestFiles(deps.agentDir)) {
    try {
      const manifest = loadManifest(file);
      if (manifest && normalize(manifest.workspaceRoot) === normalize(deps.cwd)) {
        return manifest.id;
      }
    } catch {
      // 损坏的清单不影响查找
    }
  }
  return undefined;
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

async function runCreate(
  deps: CommandDeps,
  label: string,
  flags: Record<string, string[]>,
): Promise<void> {
  if (!label) {
    deps.notify("用法：/workspace create <名称> [--repos risk,loan]");
    return;
  }
  const config = requireConfig(deps.cwd, deps.configDirName);
  const sessionId = randomUUID();
  // 先合成一次仓库表（自动发现 + 覆盖 + 默认值），create 内部不再重复扫描
  const repositories = await resolveRepositories(deps.exec, config, { log: deps.log });

  // --repos 未给时不默认全量：18 个仓库全建代价很大，且容易误带外部仓库。
  // 问一次比错一次便宜。
  let repoIds = listFlag(flags, "repo", "repos");
  if (repoIds === undefined) {
    const choice = await chooseRepos(deps, repositories);
    if (choice.kind === "cancel") {
      deps.notify("已取消创建。");
      return;
    }
    repoIds = choice.kind === "all" ? undefined : choice.kind === "root-only" ? [] : choice.ids;
  }

  const manifest = await createWorkspace(
    {
      exec: deps.exec,
      agentDir: deps.agentDir,
      confirmWorktreeConfig: async (repo, current) =>
        deps.confirm(
          "需要修改根源仓库的 Git 配置",
          `为隐藏工作区内嵌的子仓库目录，需要在 ${repo} 的本地 .git/config 启用 extensions.worktreeConfig。\n` +
            `当前在分支 ${current ?? "<detached>"}。这是持久改动，不影响提交历史。是否继续？`,
        ),
      allocateSession: (workspaceRoot, id) => deps.allocateSession(workspaceRoot, id),
      warn: (line) => deps.notify(`注意：${line}`),
      log: deps.log,
    },
    {
      config,
      label,
      repositories,
      repoIds,
      baseRefOverride: firstFlag(flags, "base"),
      newSessionId: sessionId,
    },
  );

  // 清单已 ready。切换必须在清单落盘之后，且切换之后旧 ctx 不可再用，
  // 所以提示要在切换前发完。
  deps.notify(`工作区 ${shortId(manifest.id)} 已创建：${manifest.workspaceRoot}`);
  deps.notify("正在切换会话…");
  const switched = await deps.switchSession(manifest.sessionFile as string, (fresh) => {
    fresh.ui.notify(`已进入工作区 ${shortId(manifest.id)}`, "info");
  });
  if (switched.cancelled) {
    deps.log(`create: switch cancelled, workspace stays ready: ${manifest.id}`);
  }
}

type RepoChoice =
  | { kind: "all" }
  | { kind: "root-only" }
  | { kind: "picked"; ids: string[] }
  | { kind: "cancel" };

/**
 * 不带 `--repos` 时先问一次。默认**不是**全量：
 * 本项目 18 个仓库全建要几分钟，而且容易误带外部仓库。
 * 选「自选」后进多选器，可以看到 id 与目录名的对应关系。
 */
async function chooseRepos(deps: CommandDeps, repositories: RepoConfig[]): Promise<RepoChoice> {
  const selectable = repositories.filter((repo) => repo.path !== ".");
  if (selectable.length === 0) {
    return { kind: "root-only" };
  }

  const pickLabel = `自选（列表多选，可选 ${selectable.length} 个）`;
  const allLabel = `全部（含根，共 ${repositories.length} 个）`;
  const rootLabel = "只根仓库";

  const choice = await deps.select("新建工作区：包含哪些仓库？", [pickLabel, allLabel, rootLabel]);
  if (choice === undefined) {
    return { kind: "cancel" };
  }
  if (choice === allLabel) {
    return { kind: "all" };
  }
  if (choice === rootLabel) {
    return { kind: "root-only" };
  }

  const items: RepoPickItem[] = selectable.map((repo) => ({ id: repo.id, path: repo.path }));
  const picked = await deps.pickRepos(items, []);
  if (picked !== undefined) {
    return { kind: "picked", ids: picked };
  }

  // 非 TUI（print / RPC）没有自定义组件，降级为手写 id
  const typed = await deps.input("输入仓库 id，逗号分隔（回车确认，Esc 取消）");
  if (typed === undefined) {
    return { kind: "cancel" };
  }
  const ids = typed
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return { kind: "picked", ids };
}

/**
 * 无参数时让用户选工作区，而不要求记 8 位 id。
 * 只有一个候选就直接用，不问。
 */
async function pickWorkspace(
  deps: CommandDeps,
  title: string,
  candidates: WorkspaceSummary[],
): Promise<string | undefined> {
  if (candidates.length === 0) {
    return undefined;
  }
  if (candidates.length === 1) {
    return candidates[0]?.id;
  }
  const labelOf = (summary: WorkspaceSummary) =>
    `${summary.id.slice(0, 8)}  ${summary.label}  (${summary.phase}, ${summary.repoCount} 仓库)`;
  const picked = await deps.select(title, candidates.map(labelOf));
  if (picked === undefined) {
    return undefined;
  }
  return candidates.find((summary) => labelOf(summary) === picked)?.id;
}

function workspacesWhere(deps: CommandDeps, filter: (s: WorkspaceSummary) => boolean): WorkspaceSummary[] {
  return listWorkspaces(deps.agentDir).filter(filter);
}

function formatError(error: unknown): string {
  if (
    error instanceof CreateError ||
    error instanceof SwitchError ||
    error instanceof LeaveError ||
    error instanceof RepoError ||
    error instanceof ReleaseError ||
    error instanceof AbandonError
  ) {
    return `${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function requireCurrentManifest(deps: CommandDeps): import("../core/manifest.ts").WorkspaceManifest {
  const id = currentWorkspaceId(deps);
  if (!id) {
    throw new Error("当前目录不是工作区。请先 cd 到工作区，或在参数里指定 id。");
  }
  const manifest = loadManifest(manifestFileFor(deps.agentDir, id));
  if (!manifest) {
    throw new Error(`找不到工作区清单：${id}`);
  }
  return manifest;
}

async function runAddRepo(
  deps: CommandDeps,
  repoId: string | undefined,
  flags: Record<string, string[]>,
): Promise<void> {
  const manifest = requireCurrentManifest(deps);
  const config = requireConfigForRoot(manifest.sourceRoot, deps.configDirName);
  const repositories = await resolveRepositories(deps.exec, config, { log: deps.log });

  const base = firstFlag(flags, "base");
  let ids: string[];
  if (repoId) {
    ids = [repoId];
  } else {
    // 不带参数就选，不要求手打 id
    const present = new Set(manifest.repositories.map((entry) => entry.id));
    const available = repositories.filter((entry) => entry.path !== "." && !present.has(entry.id));
    if (available.length === 0) {
      deps.notify("当前工作区已包含全部可加入的仓库。");
      return;
    }
    const picked = await deps.pickRepos(
      available.map((entry) => ({ id: entry.id, path: entry.path })),
      [],
    );
    if (picked === undefined) {
      deps.notify("已取消。");
      return;
    }
    if (picked.length === 0) {
      deps.notify("没有选择任何仓库。");
      return;
    }
    ids = picked;
  }

  let current = manifest;
  for (const id of ids) {
    const repo = findRepoConfig(repositories, id);
    if (!repo) {
      deps.notify(
        `配置里没有仓库 ${id}。可用：${repositories.map((entry) => entry.id).join(", ")}`,
      );
      return;
    }
    const outcome = await addRepo(
      { exec: deps.exec, agentDir: deps.agentDir, log: deps.log },
      current,
      repo,
      { baseRefOverride: base },
    );
    current = outcome.manifest;
    deps.notify(
      `已加入 ${id}：${outcome.targetPath}（分支 ${outcome.repository.branch}，基线 ${outcome.repository.baseCommit.slice(0, 8)}）`,
    );
  }
}

async function runRemoveRepo(deps: CommandDeps, repoId: string | undefined): Promise<void> {
  const manifest = requireCurrentManifest(deps);

  let target = repoId;
  if (!target) {
    const candidates = manifest.repositories.filter((repo) => repo.path !== ".");
    if (candidates.length === 0) {
      deps.notify("当前工作区没有可移除的子仓库。根仓库请用 /workspace abandon 整体回收。");
      return;
    }
    const labelOf = (repo: { id: string; path: string }) =>
      repo.id === repo.path ? repo.id : `${repo.id}  (${repo.path})`;
    const picked = await deps.select(
      "移除哪个仓库？（目录会删，分支保留，可重新加入）",
      candidates.map(labelOf),
    );
    if (picked === undefined) {
      deps.notify("已取消。");
      return;
    }
    target = candidates.find((repo) => labelOf(repo) === picked)?.id;
    if (!target) {
      deps.notify("选择无效，已取消。");
      return;
    }
  }

  const outcome = await removeRepo(
    { exec: deps.exec, agentDir: deps.agentDir, log: deps.log },
    manifest,
    target,
  );
  deps.notify(`已移除 ${target}：${outcome.targetPath}`);
  deps.notify(`分支 ${outcome.branchKept} 已保留，供后续合并或重新加入。`);
}

async function runReport(deps: CommandDeps): Promise<void> {
  const manifest = requireCurrentManifest(deps);
  const report = await buildFinishReport(deps.exec, manifest);
  for (const line of formatFinishReport(report)) {
    deps.notify(line);
  }
  deps.notify("只读报告结束。要执行合并请用 /workspace finish。");
}

/**
 * 交付：报告 → 逐仓库选目标分支 → 整批预检 → 确认 → 逐仓库合并。
 * 合并目标不在配置里固定：每个仓库可能合到不同分支，由本次选择决定。
 */
async function runFinish(deps: CommandDeps): Promise<void> {
  const manifest = requireCurrentManifest(deps);

  // 上次没做完：直接续做，不重新问目标
  if (manifest.operation !== null && manifest.operation.kind === "release") {
    deps.notify("检测到未完成的合并，继续执行。");
    await resumeRelease(deps, manifest);
    return;
  }

  const report = await buildFinishReport(deps.exec, manifest);
  for (const line of formatFinishReport(report)) {
    deps.notify(line);
  }

  const plan = await planRelease(deps.exec, manifest);
  if (plan.problems.length > 0) {
    deps.notify("无法开始合并：");
    for (const problem of plan.problems) {
      deps.notify(`  - ${problem}`);
    }
    return;
  }
  if (plan.candidates.length === 0) {
    deps.notify("没有需要合并的新提交。");
    return;
  }

  const targets: Record<string, string> = {};
  for (const candidate of plan.candidates) {
    const options = orderTargets(candidate);
    const picked = await deps.select(
      `[${candidate.repository.id}] ${candidate.ahead} 个新提交 → 合并到哪个分支？`,
      options,
    );
    if (picked === undefined) {
      deps.notify("已取消，未做任何合并。");
      return;
    }
    targets[candidate.repository.id] = picked;
  }

  // 整批预检：任何一项不可用就一个都不合并
  const checks = await checkTargets(deps.exec, manifest, targets);
  const blocking = checks.filter((check) => check.problem !== null);
  if (blocking.length > 0) {
    deps.notify("合并目标不可用，未做任何合并：");
    for (const check of blocking) {
      deps.notify(`  - ${check.repoId} → ${check.target}：${check.problem}`);
    }
    return;
  }

  const approved = await deps.confirm(
    "执行合并",
    [
      "将执行以下合并：",
      ...plan.candidates.map(
        (candidate) => `  ${candidate.repository.id}: ${candidate.repository.branch} → ${targets[candidate.repository.id]}（${candidate.ahead} 个提交）`,
      ),
      "",
      "合并逐个仓库进行，跨仓库没有原子性：中途某个仓库冲突会停止，已完成的不会回退。",
      "不推送：只更新本地目标分支。目标分支已在别的工作树时会在执行前被拒绝。",
    ].join("\n"),
  );
  if (!approved) {
    deps.notify("已取消，未做任何合并。");
    return;
  }

  const outcome = await executeRelease(releaseDeps(deps, manifest), manifest, { targets });
  reportRelease(deps, outcome);
}

async function resumeRelease(deps: CommandDeps, manifest: WorkspaceManifest): Promise<void> {
  const outcome = await executeRelease(releaseDeps(deps, manifest), manifest);
  reportRelease(deps, outcome);
}

function releaseDeps(deps: CommandDeps, manifest: WorkspaceManifest) {
  return {
    exec: deps.exec,
    agentDir: deps.agentDir,
    // 与源仓库同盘，避免跨盘 worktree；.pi 已被根仓库忽略
    tmpRoot: join(manifest.sourceRoot, deps.configDirName, "tmp"),
    log: deps.log,
  };
}

function reportRelease(deps: CommandDeps, outcome: Awaited<ReturnType<typeof executeRelease>>): void {
  for (const line of outcome.performed) {
    deps.notify(`  ${line}`);
  }
  if (outcome.complete) {
    deps.notify("全部仓库合并完成，记录已保存。下一步：/workspace abandon 回收。");
  } else {
    deps.notify("合并未全部完成：意图已保留，修复后用 /workspace recover 继续。");
  }
}

/** 建议目标排在最前，便于直接选中。 */
function orderTargets(candidate: ReleaseCandidate): string[] {
  if (candidate.suggestedTarget === null) {
    return candidate.availableTargets;
  }
  return [
    candidate.suggestedTarget,
    ...candidate.availableTargets.filter((branch) => branch !== candidate.suggestedTarget),
  ];
}

async function runAbandon(
  deps: CommandDeps,
  idOrUndefined: string | undefined,
  flags: Record<string, string[]>,
): Promise<void> {
  let id = idOrUndefined;
  if (!id) {
    // 当前就在工作区里时不把它置顶：回收自己必须先 leave，
    // 直接列出来只会得到一个“请先 leave”的错误。
    const current = currentWorkspaceId(deps);
    const candidates = workspacesWhere(deps, (s) => s.phase === "ready" && s.id !== current);
    if (candidates.length === 0) {
      deps.notify(
        current
          ? "当前工作区要先 /workspace leave 才能回收；也没有其他可回收的工作区。"
          : "没有可回收的工作区。",
      );
      return;
    }
    id = await pickWorkspace(deps, "回收哪个工作区？", candidates);
    if (!id) {
      deps.notify("已取消。");
      return;
    }
  }
  const manifest = loadForRecovery(deps.agentDir, id);
  if (!manifest) {
    deps.notify(`找不到工作区：${id}`);
    return;
  }
  const keepBranches = boolFlag(flags, "keep-branches");
  const discardIgnored = boolFlag(flags, "discard-ignored");

  // 先做只读预检：有问题就列出来，不弹确认框
  const plan = await planAbandon(
    { exec: deps.exec, agentDir: deps.agentDir, currentCwd: deps.cwd, log: deps.log },
    manifest,
    { discardIgnored },
  );
  if (plan.problems.length > 0) {
    deps.notify(`无法回收 ${manifest.id.slice(0, 8)}：`);
    for (const problem of plan.problems) {
      deps.notify(`  - ${problem}`);
    }
    // 忽略文件是唯一可以通过加参数绕过的阻塞
    const onlyIgnored =
      !discardIgnored &&
      plan.ignoredToDelete.length > 0 &&
      plan.problems.every((problem) => problem.includes("被忽略"));
    if (onlyIgnored) {
      deps.notify("如果这些是构建产物（target/ 等），可加 --discard-ignored 连它们一起删。");
    }
    return;
  }

  // 列出将要删除的所有目录（不只是“无脏文件”的，那样会显示为空）
  const dirs = plan.removalOrder.map((entry) => entry.targetPath);
  const branches = plan.repositories
    .filter((entry) => entry.branchOutcome.kind !== "keep")
    .map((entry) => `${entry.repository.branch}（${entry.repository.id}）`);

  const confirmed = await deps.confirm(
    `回收工作区 ${manifest.id.slice(0, 8)}`,
    [
      `将删除以下目录：`,
      ...dirs.map((dir) => `  ${dir}`),
      "",
      keepBranches
        ? "分支：全部保留（--keep-branches）"
        : `将删除以下分支：${branches.length > 0 ? "" : "无"}`,
      ...(keepBranches ? [] : branches.map((branch) => `  ${branch}`)),
      "",
      ...(discardIgnored && plan.ignoredToDelete.length > 0
        ? [
            `将一并删除以下被忽略文件（--discard-ignored）：`,
            ...plan.ignoredToDelete.flatMap((entry) => [
              `  ${entry.repoId}（${entry.files.length} 个）`,
              ...entry.files.slice(0, 8).map((file) => `    ${file}`),
              ...(entry.files.length > 8 ? [`    … 共 ${entry.files.length} 个`] : []),
            ]),
            "",
          ]
        : []),
      `会话文件将被移到归档目录：${plan.archiveFile}`,
      "使用非强制命令：worktree remove 不加 --force，branch -d 不改 -D。",
    ].join("\n"),
  );
  if (!confirmed) {
    deps.notify("已取消回收。");
    return;
  }

  const outcome = await abandonWorkspace(
    { exec: deps.exec, agentDir: deps.agentDir, currentCwd: deps.cwd, log: deps.log },
    manifest,
    { keepBranches, discardIgnored },
  );
  deps.notify(`已归档 ${manifest.id.slice(0, 8)}：${outcome.archiveFile ?? "<无会话文件>"}`);
  for (const line of outcome.performed) {
    deps.notify(`  ${line}`);
  }

  if (removeEmptyWorkspaceDir(manifest.workspaceRoot)) {
    deps.notify(`已删除空目录：${manifest.workspaceRoot}`);
  }
}

async function runSwitch(deps: CommandDeps, idOrUndefined: string | undefined): Promise<void> {
  const current = currentWorkspaceId(deps);
  let id = idOrUndefined;
  if (!id) {
    // 无参数时不能把「当前工作区」当候选项——那只会得到“已在该工作区”。
    const others = workspacesWhere(deps, (s) => s.phase === "ready" && s.id !== current);
    if (others.length === 0) {
      deps.notify(
        current
          ? "没有其他可切换的工作区。用 /workspace create 再建一个。"
          : "还没有可切换的工作区。先用 /workspace create 建一个。",
      );
      return;
    }
    id = await pickWorkspace(deps, "切换到哪个工作区？", others);
    if (!id) {
      deps.notify("已取消。");
      return;
    }
  }
  try {
    const manifest = findManifestForSwitch(deps.agentDir, id);
    deps.notify(`正在切换到 ${id.slice(0, 8)}…`);
    const outcome = await switchWorkspace(
      {
        agentDir: deps.agentDir,
        currentCwd: deps.cwd,
        switchSession: deps.switchSession,
        log: deps.log,
      },
      id,
    );
    // 切换已发生，旧 ctx 失效；后续提示只能写日志
    deps.log(`switch: now at ${outcome.manifest.workspaceRoot} (was ${manifest?.workspaceRoot})`);
  } catch (error) {
    if (error instanceof SwitchError && error.code === "SWITCH_SAME_WORKSPACE") {
      deps.notify("已在该工作区，无需切换。");
      return;
    }
    throw error;
  }
}

function findManifestForSwitch(agentDir: string, id: string) {
  return loadManifest(manifestFileFor(agentDir, id));
}

async function runLeave(deps: CommandDeps): Promise<void> {
  const outcome = await leaveWorkspace(
    {
      agentDir: deps.agentDir,
      currentCwd: deps.cwd,
      newSessionAt: (cwd, sessionId) => deps.allocateSession(cwd, sessionId),
      switchSession: (sessionFile) => deps.switchSession(sessionFile),
      log: deps.log,
    },
    randomUUID(),
  );
  // leaveWorkspace 内部已完成切换，此时旧 ctx 失效，不再发提示。
  deps.log(`leave: back to ${outcome.sourceRoot}`);
}

async function runRecover(deps: CommandDeps, idOrUndefined: string | undefined): Promise<void> {
  let id = idOrUndefined ?? currentWorkspaceId(deps);
  if (!id) {
    const candidates = workspacesWhere(deps, (s) => s.phase !== "archived");
    if (candidates.length === 0) {
      deps.notify("没有可恢复的工作区。");
      return;
    }
    id = await pickWorkspace(deps, "恢复哪个工作区？", candidates);
    if (!id) {
      deps.notify("已取消。");
      return;
    }
  }
  const manifest = loadForRecovery(deps.agentDir, id);
  if (!manifest) {
    deps.notify(`找不到工作区：${id}`);
    return;
  }
  const outcome = await recoverWorkspace(
    {
      exec: deps.exec,
      agentDir: deps.agentDir,
      addWorktree: deps.addWorktree,
      log: deps.log,
    },
    manifest,
  );
  if (outcome.performed.length > 0) {
    deps.notify(`已完成 ${outcome.performed.length} 步：${outcome.performed.join("; ")}`);
  }
  if (outcome.blocked) {
    deps.notify(`停在：${outcome.blocked}`);
  } else if (outcome.performed.length === 0) {
    deps.notify("没有需要补做的步骤。");
  }
}

void manifestFileFor;
void ({} as WorkspaceManifest);
