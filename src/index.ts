import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  CONFIG_DIR_NAME,
  SessionManager,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { registerWorkspaceCommands } from "./commands/index.ts";
import { listManifestFiles, parseManifest } from "./core/manifest.ts";
import {
  installLeaseHook,
  releaseAllLeases,
  PiIncompatibleError,
  type HookHandle,
  type ManagedTarget,
} from "./lease/hook.ts";
import { LockError } from "./lease/project-lock.ts";
import { LeaseError, leaseFileFor, readLease } from "./lease/run-lease.ts";
import { nodeExec } from "./exec.ts";

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function defaultAgentDir(): string {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
  return process.env.PI_CODING_AGENT_DIR ?? `${home}/${CONFIG_DIR_NAME}/agent`;
}

function createResolver(
  agentDir: string,
  log: (line: string) => void,
): (file: string) => ManagedTarget | null {
  let index: Map<string, ManagedTarget> | null = null;
  let stamp = "";

  /** 清单文件列表 + 各自 mtime，用于判定缓存是否过期 */
  const currentStamp = (): string => {
    const parts: string[] = [];
    for (const file of listManifestFiles(agentDir).sort()) {
      try {
        parts.push(`${file}:${statSync(file).mtimeMs}`);
      } catch {
        parts.push(`${file}:missing`);
      }
    }
    return parts.join("|");
  };

  const build = (): Map<string, ManagedTarget> => {
    const map = new Map<string, ManagedTarget>();
    for (const file of listManifestFiles(agentDir)) {
      try {
        const manifest = parseManifest(JSON.parse(readFileSync(file, "utf8")), file);
        if (manifest.sessionFile) {
          map.set(normalize(manifest.sessionFile), {
            sessionId: manifest.id,
            workspaceRoot: manifest.workspaceRoot,
          });
        }
      } catch (error) {
        log(`resolver skip ${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    log(`resolver built ${map.size} entries`);
    return map;
  };

  return (file: string) => {
    // 缓存必须能失效：create 刚写完 sessionFile 时，若沿用旧索引会把新会话
    // 当成“不受管”，它的写入就不取租约——单写保证直接失效。
    const now = currentStamp();
    if (index === null || now !== stamp) {
      index = build();
      stamp = now;
    }
    return index.get(normalize(file)) ?? null;
  };
}

let handle: HookHandle | null = null;

function installCrashHandler(log: (line: string) => void): void {
  const handler = (error: Error): void => {
    if (error instanceof LeaseError || error instanceof LockError) {
      log(`fatal ${error.code}: ${error.message}`);
      process.stderr.write(`\n${error.message}\n\n本进程未写入任何内容。\n`);
      process.exit(1);
    }
    if (error instanceof PiIncompatibleError) {
      process.stderr.write(`\n${error.message}\n`);
      process.exit(1);
    }
  };
  process.prependListener("uncaughtException", handler);
}

/**
 * 准备一个只含 header 的新会话文件，**不切过去**。
 * 已有对话时用 forkFrom 复制历史；无对话时手写 header。
 */
async function allocateSessionAt(
  ctx: ExtensionCommandContext,
  cwd: string,
  sessionId: string,
  log: (line: string) => void,
): Promise<{ sessionFile: string }> {
  const current = ctx.sessionManager.getSessionFile();
  log(`allocateSessionAt: current=${current ?? "<none>"} cwd=${cwd} id=${sessionId}`);
  mkdirSync(cwd, { recursive: true });

  if (current && existsSync(current)) {
    const forked = SessionManager.forkFrom(current, cwd, undefined, { id: sessionId });
    const file = forked.getSessionFile();
    if (!file) {
      throw new Error("forkFrom 未返回会话文件路径：无法确定新会话位置");
    }
    log(`allocateSessionAt: forked → ${file}`);
    return { sessionFile: file };
  }
  return { sessionFile: writeNewSessionHeader(cwd, sessionId, log) };
}

/**
 * 切换会话。必须走 withSession：switch 之后旧 ctx 已失效，
 * Pi 会直接报 “ctx is stale after session replacement”。
 */
async function switchSessionWith(
  ctx: ExtensionCommandContext,
  sessionFile: string,
  afterSwitch: ((fresh: ExtensionCommandContext) => void) | undefined,
  log: (line: string) => void,
): Promise<{ cancelled: boolean; reason?: string }> {
  const result = await ctx.switchSession(sessionFile, {
    withSession: afterSwitch
      ? async (fresh: ExtensionCommandContext) => {
          afterSwitch(fresh);
        }
      : undefined,
  });
  log(`switchSession: cancelled=${result?.cancelled ?? "<undefined>"} file=${sessionFile}`);
  // Pi 当前只返回 { cancelled }，不带 reason。保留接口字段供上层统一处理，
  // 但不要伪造原因——取消时调用方只能提示“被其他扩展取消”。
  return { cancelled: result?.cancelled ?? false };
}

/**
 * create() 只算路径不建目录，getEntries() 不含 header——两件事都必须自己处理。
 */
function writeNewSessionHeader(
  cwd: string,
  sessionId: string,
  log: (line: string) => void,
): string {
  const created = SessionManager.create(cwd, undefined, { id: sessionId });
  const file = created.getSessionFile();
  const header = created.getHeader();
  if (!file) {
    throw new Error("创建会话失败：SessionManager 未返回会话文件路径");
  }
  if (!header) {
    throw new Error("创建会话失败：SessionManager 未生成 header");
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: "wx" });
  log(`header written → ${file}`);
  return file;
}



export default function (pi: ExtensionAPI) {
  const agentDir = defaultAgentDir();
  /** 诊断日志写到文件：TUI 会吞掉 stderr，排障时看不到。 */
  const logFile = join(agentDir, "workspace-manager", "logs", `session-${process.pid}.log`);
  const log = (line: string): void => {
    if (!process.env.PI_WORKSPACE_DEBUG) {
      return;
    }
    try {
      mkdirSync(dirname(logFile), { recursive: true });
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // 日志失败不应影响主流程
    }
  };

  handle = installLeaseHook({
    agentDir,
    resolveManaged: createResolver(agentDir, log),
    log,
  });
  installCrashHandler(log);

  pi.on("session_shutdown", async (event: { reason?: string }) => {
    // 只有真正退出才释放租约。其余 reason 都是"同一进程换会话"：
    // reload 重建运行时；resume/new/fork 是切换，新运行时会接管同一进程的租约。
    // 若在切换时释放，会开一个「释放→重新获取」的窗口，别的进程可能抢进去。
    if (event.reason !== "quit") {
      log(`shutdown ${event.reason ?? "?"}: keep lease`);
      return;
    }
    const released = releaseAllLeases(agentDir);
    log(`shutdown quit: released ${released.join(",") || "<none>"}`);
  });

  pi.registerCommand("workspace-lease", {
    description: "显示当前进程持有的工作区租约（诊断用）",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const lines = [
        `sessionFile: ${ctx.sessionManager.getSessionFile() ?? "<none>"}`,
        `agentDir: ${agentDir}`,
      ];
      const held = handle?.held ?? new Map<string, string>();
      lines.push(`held: ${held.size}`);
      for (const [sessionId, token] of held) {
        const state = readLease(leaseFileFor(agentDir, sessionId));
        const kind = state.kind === "held" ? `held self=${state.self}` : state.kind;
        lines.push(`  ${sessionId} → ${kind} token=${token.slice(0, 8)}…`);
      }
      for (const line of lines) {
        ctx.ui.notify(line, "info");
      }
    },
  });

  registerWorkspaceCommands(pi, {
    agentDir,
    exec: nodeExec,
    configDirName: CONFIG_DIR_NAME,
    log,
    allocateSession: (ctx, cwd, sessionId) => allocateSessionAt(ctx, cwd, sessionId, log),
    switchSession: (ctx, sessionFile, afterSwitch) =>
      switchSessionWith(ctx, sessionFile, afterSwitch, log),
    addWorktree: async (ctx, repo, targetPath) => {
      void ctx;
      const result = await nodeExec(
        "git",
        ["worktree", "add", "--no-track", "-b", repo.branch, targetPath, repo.baseCommit],
        { cwd: repo.source },
      );
      if (result.code !== 0) {
        throw new Error(
          `为 ${repo.id} 建工作树失败：${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
    },
  });

  log("extension loaded");
}
