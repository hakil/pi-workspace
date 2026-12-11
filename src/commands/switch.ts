import { existsSync } from "node:fs";

import {
  isSwitchablePhase,
  listManifestFiles,
  loadManifest,
  manifestFileFor,
  type WorkspaceManifest,
} from "../core/manifest.ts";
import { leaseFileFor, readLease } from "../lease/run-lease.ts";

export type SwitchErrorCode =
  | "SWITCH_NOT_FOUND"
  | "SWITCH_PHASE_INVALID"
  | "SWITCH_SESSION_MISSING"
  | "SWITCH_CANCELLED"
  | "SWITCH_LEASE_HELD"
  | "SWITCH_SAME_WORKSPACE";

export class SwitchError extends Error {
  readonly code: SwitchErrorCode;
  readonly subject: string;

  constructor(code: SwitchErrorCode, subject: string, message: string) {
    super(message);
    this.name = "SwitchError";
    this.code = code;
    this.subject = subject;
  }
}

export interface SwitchDeps {
  agentDir: string;
  currentCwd: string;
  /** 由 Pi 层实现：切换到既有 session 文件 */
  switchSession: (sessionFile: string) => Promise<{ cancelled: boolean; reason?: string }>;
  log?: (line: string) => void;
}

export interface SwitchOutcome {
  manifest: WorkspaceManifest;
  sessionFile: string;
}

/**
 * 切到已有工作区。不碰 Git，只核对清单、会话文件与租约。
 * 预占租约后如果切换被取消，必须把预占还回去。
 */
export async function switchWorkspace(deps: SwitchDeps, idOrPrefix: string): Promise<SwitchOutcome> {
  const log = deps.log ?? (() => {});
  const manifest = findManifest(deps.agentDir, idOrPrefix);
  if (!manifest) {
    throw new SwitchError(
      "SWITCH_NOT_FOUND",
      idOrPrefix,
      `找不到工作区：${idOrPrefix}。用 /workspace list 查看可用 id。`,
    );
  }
  if (!isSwitchablePhase(manifest.phase)) {
    throw new SwitchError(
      "SWITCH_PHASE_INVALID",
      manifest.id,
      `工作区 ${manifest.id} 处于 ${manifest.phase} 阶段，只有 ready 可以切换。`,
    );
  }
  if (normalize(manifest.workspaceRoot) === normalize(deps.currentCwd)) {
    throw new SwitchError(
      "SWITCH_SAME_WORKSPACE",
      manifest.id,
      `已经在该工作区中：${manifest.workspaceRoot}`,
    );
  }
  if (!manifest.sessionFile || !existsSync(manifest.sessionFile)) {
    throw new SwitchError(
      "SWITCH_SESSION_MISSING",
      manifest.id,
      `工作区 ${manifest.id} 的会话文件不存在：${manifest.sessionFile ?? "<未记录>"}。` +
        `用 /workspace recover ${manifest.id.slice(0, 8)} 核对。`,
    );
  }

  const leaseFile = leaseFileFor(deps.agentDir, manifest.id);
  const state = readLease(leaseFile);
  if (state.kind === "held" && !state.self) {
    throw new SwitchError(
      "SWITCH_LEASE_HELD",
      manifest.id,
      `工作区 ${manifest.id} 正被另一个 Pi 进程使用（PID ${state.pid}），请先关闭该进程。`,
    );
  }

  // 不在这里预占租约：真正获取交给 hook 的首次写入检查（ensureLease）。
  // 两处各自 acquire 会形成“两套持有状态”，预占方拿的 token 不在 hook 的
  // held 里，hook 就会把自己的锁当成别人的锁而取消切换。
  try {
    const result = await deps.switchSession(manifest.sessionFile);
    if (result.cancelled) {
      throw new SwitchError(
        "SWITCH_CANCELLED",
        manifest.id,
        `切换被取消${result.reason ? `：${result.reason}` : ""}。工作区保持不变。`,
      );
    }
    return { manifest, sessionFile: manifest.sessionFile };
  } catch (error) {
    throw error;
  }
}

export function findManifest(agentDir: string, idOrPrefix: string): WorkspaceManifest | undefined {
  const direct = loadManifest(manifestFileFor(agentDir, idOrPrefix));
  if (direct) {
    return direct;
  }
  const matches = listIds(agentDir).filter((id) => id.startsWith(idOrPrefix));
  if (matches.length !== 1) {
    return undefined;
  }
  return loadManifest(manifestFileFor(agentDir, matches[0]));
}

function listIds(agentDir: string): string[] {
  return listManifestFiles(agentDir).map((file) => file.replace(/^.*[\\/]/, "").replace(/\.json$/, ""));
}

function normalize(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}
