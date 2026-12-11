import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

import { branchTip, inspectDirty, removeWorktree, runGit, type Exec } from "../core/git.ts";
import {
  archiveDirFor,
  loadManifest,
  manifestDirFor,
  manifestFileFor,
  saveManifest,
  type ManifestRepository,
  type WorkspaceManifest,
} from "../core/manifest.ts";

export type RecoverStep =
  | { kind: "wait"; reason: string }
  | { kind: "create-worktree"; repository: ManifestRepository; targetPath: string }
  | { kind: "remove-worktree"; repository: ManifestRepository; targetPath: string }
  | { kind: "finish-creating"; sessionFile: string }
  | { kind: "archive"; sessionFile: string; archiveFile: string }
  | { kind: "finish-removing" }
  | { kind: "resume-release" }
  | { kind: "blocked"; reason: string };

export interface RecoverObservation {
  /** 目标 worktree 是否仍登记在源仓库的 worktree 列表里 */
  registered: boolean;
  /** 目录是否存在 */
  dirExists: boolean;
  /** 分支是否仍存在 */
  branchExists: boolean;
  /** 分支 tip */
  tip?: string;
  /** session 文件是否存在 */
  sessionFileExists: boolean;
  /** 工作树是否有未提交/未跟踪/被忽略内容 */
  dirty?: boolean;
}

export interface RecoverPlan {
  manifest: WorkspaceManifest;
  observations: Map<string, RecoverObservation>;
  steps: RecoverStep[];
}

/**
 * 依据清单 phase 与实际 Git 状态推导下一步。
 * 纯函数：不做任何写入，便于单测与人工核对。
 * 组合不出唯一结论时返回 blocked，绝不猜测。
 */
export function planRecovery(
  manifest: WorkspaceManifest,
  observations: Map<string, RecoverObservation>,
  archiveFile: string,
): RecoverPlan {
  const steps: RecoverStep[] = [];

  if (manifest.phase === "archived") {
    return { manifest, observations, steps: [{ kind: "wait", reason: "已归档，无需恢复" }] };
  }

  if (manifest.phase === "creating") {
    for (const repo of manifest.repositories) {
      const observed = observations.get(repo.id);
      if (!observed) {
        steps.push({ kind: "blocked", reason: `仓库 ${repo.id} 缺少观测结果` });
        continue;
      }
      if (observed.registered && observed.dirExists) {
        continue;
      }
      if (observed.registered !== observed.dirExists) {
        steps.push({
          kind: "blocked",
          reason:
            `仓库 ${repo.id} 状态矛盾：` +
            (observed.registered ? "已登记为工作树但目录不存在" : "目录存在但未登记为工作树") +
            "，需要人工核对后删除该目录或执行 git worktree prune。",
        });
        continue;
      }
      if (observed.branchExists) {
        steps.push({
          kind: "blocked",
          reason: `仓库 ${repo.id} 分支 ${repo.branch} 已存在但工作树缺失，无法判断是否可复用。请手工确认后删除分支或改用新的 session id。`,
        });
        continue;
      }
      steps.push({ kind: "create-worktree", repository: repo, targetPath: targetPathFor(manifest, repo) });
    }

    const hasBlocked = steps.some((step) => step.kind === "blocked");
    if (!hasBlocked) {
      if (manifest.sessionFile) {
        const observed = observations.get("__session__");
        if (observed?.sessionFileExists) {
          steps.push({ kind: "finish-creating", sessionFile: manifest.sessionFile });
        } else {
          steps.push({
            kind: "blocked",
            reason: `清单记录了会话文件但文件不存在：${manifest.sessionFile}`,
          });
        }
      } else {
        steps.push({
          kind: "wait",
          reason: "工作树已就绪，但清单还没有会话文件。请重新执行 /workspace create 或手工绑定会话。",
        });
      }
    }
    return { manifest, observations, steps };
  }

  // removing：逐仓库回收，最后归档
  if (manifest.phase === "removing") {
    const abort = steps.some((step) => step.kind === "blocked");
    void abort;
    for (const repo of manifest.repositories) {
      const observed = observations.get(repo.id);
      if (!observed) {
        steps.push({ kind: "blocked", reason: `仓库 ${repo.id} 缺少观测结果` });
        continue;
      }
      if (!observed.registered && !observed.dirExists) {
        continue;
      }
      if (observed.dirty) {
        steps.push({
          kind: "blocked",
          reason: `仓库 ${repo.id} 有未提交、未跟踪或被忽略的文件，拒绝自动回收：${targetPathFor(manifest, repo)}`,
        });
        continue;
      }
      steps.push({ kind: "remove-worktree", repository: repo, targetPath: targetPathFor(manifest, repo) });
    }

    if (!steps.some((step) => step.kind === "blocked")) {
      const session = observations.get("__session__");
      if (manifest.sessionFile && session?.sessionFileExists) {
        steps.push({
          kind: "archive",
          sessionFile: manifest.sessionFile,
          archiveFile,
        });
      } else if (manifest.sessionFile) {
        steps.push({
          kind: "blocked",
          reason: `清单记录的会话文件不存在：${manifest.sessionFile}，无法归档`,
        });
      } else {
        steps.push({ kind: "finish-removing" });
      }
    }
    return { manifest, observations, steps };
  }

  // ready：只有 operation 意图时才需要续做
  if (manifest.operation === null) {
    steps.push({ kind: "wait", reason: "工作区处于 ready 且无进行中的操作，无需恢复" });
    return { manifest, observations, steps };
  }

  if (manifest.operation.kind === "release") {
    steps.push({ kind: "resume-release" });
    return { manifest, observations, steps };
  }

  steps.push({
    kind: "blocked",
    reason: `ready 阶段的未完成操作 ${manifest.operation.kind} 需要人工核对。recover 当前只处理 creating、removing 与 release。`,
  });
  return { manifest, observations, steps };
}

export function targetPathFor(manifest: WorkspaceManifest, repo: ManifestRepository): string {
  return repo.path === "."
    ? manifest.workspaceRoot
    : join(manifest.workspaceRoot, ...repo.path.split("/"));
}

/** 观测实际状态：只读 Git 与文件系统。 */
export async function observe(
  exec: Exec,
  manifest: WorkspaceManifest,
): Promise<Map<string, RecoverObservation>> {
  const result = new Map<string, RecoverObservation>();
  for (const repo of manifest.repositories) {
    const targetPath = targetPathFor(manifest, repo);
    const registered = await isRegistered(exec, repo.source, targetPath);
    const dirExists = existsSync(targetPath);
    const tip = await branchTip(exec, repo.source, repo.branch);
    const observation: RecoverObservation = {
      registered,
      dirExists,
      branchExists: tip !== undefined,
      tip,
      sessionFileExists: false,
    };
    if (registered && dirExists) {
      const dirty = await inspectDirty(exec, targetPath, {
        ignorePaths:
          repo.path === "."
            ? manifest.repositories.filter((entry) => entry.path !== ".").map((entry) => entry.path)
            : undefined,
      });
      // 上次 abandon 带了 --discard-ignored 时，忽略文件不构成阻碍，
      // 否则 recover 会被自己当初批准的产物卡住、永远续不下去。
      const discardIgnored =
        manifest.operation?.kind === "abandon" && manifest.operation.discardIgnored;
      observation.dirty = discardIgnored
        ? dirty.modified.length > 0 || dirty.untracked.length > 0
        : !dirty.clean;
    }
    result.set(repo.id, observation);
  }
  result.set("__session__", {
    registered: false,
    dirExists: false,
    branchExists: false,
    sessionFileExists: manifest.sessionFile ? existsSync(manifest.sessionFile) : false,
  });
  return result;
}

async function isRegistered(exec: Exec, repo: string, path: string): Promise<boolean> {
  const out = await runGit(exec, repo, ["worktree", "list", "--porcelain"]);
  if (out.code !== 0) {
    return false;
  }
  const target = normalize(path);
  return out.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .some((line) => normalize(line.slice("worktree ".length)) === target);
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export interface RecoverDeps {
  exec: Exec;
  agentDir: string;
  /** 建工作树；与 create 共用同一实现，保证行为一致 */
  addWorktree: (repo: ManifestRepository, targetPath: string) => Promise<void>;
  /**
   * 续做合并（release）。由 commands 层注入，避免 recover 依赖 Git 合并实现。
   * 未注入时 release 恢复会报 blocked，不静默跳过。
   */
  resumeRelease?: (manifest: WorkspaceManifest) => Promise<WorkspaceManifest>;
  log?: (line: string) => void;
}

export interface RecoverOutcome {
  manifest: WorkspaceManifest;
  performed: string[];
  blocked?: string;
}

/**
 * 执行可安全续做的步骤。遇到 blocked 立即停止，保留现场。
 * 幂等：重复执行只会补做仍然缺失的步骤。
 */
export async function recoverWorkspace(
  deps: RecoverDeps,
  manifest: WorkspaceManifest,
): Promise<RecoverOutcome> {
  const log = deps.log ?? (() => {});
  const observations = await observe(deps.exec, manifest);
  const archiveFile = join(archiveDirFor(deps.agentDir, manifest.id), "session.jsonl");
  const plan = planRecovery(manifest, observations, archiveFile);
  const performed: string[] = [];
  let current = manifest;

  for (const step of plan.steps) {
    switch (step.kind) {
      case "blocked":
        return { manifest: current, performed, blocked: step.reason };
      case "wait":
        return { manifest: current, performed, blocked: step.reason };
      case "create-worktree":
        await deps.addWorktree(step.repository, step.targetPath);
        performed.push(`worktree ${step.repository.id} → ${step.targetPath}`);
        log(`recover: created worktree ${step.repository.id}`);
        break;
      case "remove-worktree":
        await removeWorktree(deps.exec, step.repository.source, step.targetPath);
        performed.push(`removed ${step.repository.id}`);
        log(`recover: removed worktree ${step.repository.id}`);
        break;
      case "finish-creating":
        current = { ...current, phase: "ready", sessionFile: step.sessionFile };
        saveManifest(manifestFileFor(deps.agentDir, current.id), current);
        performed.push("phase → ready");
        log("recover: creating → ready");
        break;
      case "archive": {
        const { mkdirSync, renameSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        mkdirSync(dirname(step.archiveFile), { recursive: true });
        renameSync(step.sessionFile, step.archiveFile);
        current = { ...current, phase: "archived", sessionFile: step.archiveFile, operation: null };
        saveManifest(manifestFileFor(deps.agentDir, current.id), current);
        performed.push(`archived → ${step.archiveFile}`);
        log(`recover: archived ${step.archiveFile}`);
        break;
      }
      case "finish-removing":
        current = { ...current, phase: "archived", operation: null };
        saveManifest(manifestFileFor(deps.agentDir, current.id), current);
        performed.push("phase → archived");
        break;
      case "resume-release": {
        if (!deps.resumeRelease) {
          return {
            manifest: current,
            performed,
            blocked: "release 恢复需要 commands 层注入 resumeRelease，当前未注入",
          };
        }
        current = await deps.resumeRelease(current);
        performed.push(
          current.operation === null ? "release 完成" : "release 未完成，意图保留",
        );
        break;
      }
    }
  }

  return { manifest: current, performed };
}

export function loadForRecovery(agentDir: string, idOrPrefix: string): WorkspaceManifest | undefined {
  const direct = loadManifest(manifestFileFor(agentDir, idOrPrefix));
  if (direct) {
    return direct;
  }
  const dir = manifestDirFor(agentDir);
  if (!existsSync(dir)) {
    return undefined;
  }
  const matches = readdirSync(dir)
    .filter((name) => name.endsWith(".json") && name.startsWith(idOrPrefix))
    .map((name) => name.replace(/\.json$/, ""));
  if (matches.length !== 1) {
    return undefined;
  }
  return loadManifest(manifestFileFor(agentDir, matches[0]));
}
