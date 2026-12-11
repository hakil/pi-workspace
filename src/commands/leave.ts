import { isSwitchablePhase, listManifestFiles, loadManifest, type WorkspaceManifest } from "../core/manifest.ts";
import { leaseFileFor, readLease, releaseLease } from "../lease/run-lease.ts";

export type LeaveErrorCode = "LEAVE_NOT_IN_WORKSPACE" | "LEAVE_SESSION_FAILED";

export class LeaveError extends Error {
  readonly code: LeaveErrorCode;
  readonly subject: string;

  constructor(code: LeaveErrorCode, subject: string, message: string) {
    super(message);
    this.name = "LeaveError";
    this.code = code;
    this.subject = subject;
  }
}

export interface LeaveDeps {
  agentDir: string;
  currentCwd: string;
  /** 由 Pi 层实现：在 sourceRoot 新建空会话并切过去 */
  newSessionAt: (cwd: string, id: string) => Promise<{ sessionFile: string }>;
  switchSession: (sessionFile: string) => Promise<{ cancelled: boolean; reason?: string }>;
  log?: (line: string) => void;
}

export interface LeaveOutcome {
  manifest: WorkspaceManifest;
  sourceRoot: string;
  sessionFile: string;
}

/**
 * 离开当前工作区：在 sourceRoot 新建一个会话并切过去，然后释放当前工作区的租约。
 *
 * 不重开原 source 会话：那个 JSONL 可能正被另一个 Pi 进程使用，重开就是双写。
 */
export async function leaveWorkspace(deps: LeaveDeps, newId: string): Promise<LeaveOutcome> {
  const log = deps.log ?? (() => {});
  const manifest = findCurrent(deps.agentDir, deps.currentCwd);
  if (!manifest) {
    throw new LeaveError(
      "LEAVE_NOT_IN_WORKSPACE",
      deps.currentCwd,
      `当前目录不是任何工作区：${deps.currentCwd}`,
    );
  }
  if (!isSwitchablePhase(manifest.phase)) {
    throw new LeaveError(
      "LEAVE_NOT_IN_WORKSPACE",
      manifest.id,
      `工作区 ${manifest.id} 处于 ${manifest.phase} 阶段，不能离开。`,
    );
  }

  let created: { sessionFile: string };
  try {
    created = await deps.newSessionAt(manifest.sourceRoot, newId);
  } catch (error) {
    throw new LeaveError(
      "LEAVE_SESSION_FAILED",
      manifest.id,
      `在 ${manifest.sourceRoot} 创建新会话失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  log(`leave: created source session ${created.sessionFile}`);

  const result = await deps.switchSession(created.sessionFile);
  if (result.cancelled) {
    throw new LeaveError(
      "LEAVE_SESSION_FAILED",
      manifest.id,
      `切换到新会话被取消${result.reason ? `：${result.reason}` : ""}。仍停留在工作区。`,
    );
  }

  // 切换成功后释放租约：本进程不再写该工作区的会话文件
  const leaseFile = leaseFileFor(deps.agentDir, manifest.id);
  const state = readLease(leaseFile);
  if (state.kind === "held" && state.self) {
    releaseLease(leaseFile, state.token);
    log(`leave: released lease for ${manifest.id}`);
  }

  return { manifest, sourceRoot: manifest.sourceRoot, sessionFile: created.sessionFile };
}

export function findCurrent(agentDir: string, cwd: string): WorkspaceManifest | undefined {
  const target = normalize(cwd);
  for (const file of listManifestFiles(agentDir)) {
    try {
      const manifest = loadManifest(file);
      if (manifest && normalize(manifest.workspaceRoot) === target) {
        return manifest;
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
