import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { readJson, writeJson } from "./fsx.ts";

export type ManifestPhase = "creating" | "ready" | "removing" | "archived";

export type ManifestErrorCode =
  | "MANIFEST_VERSION_UNSUPPORTED"
  | "MANIFEST_INVALID"
  | "MANIFEST_PHASE_INVALID"
  | "MANIFEST_OPERATION_INVALID";

export class ManifestError extends Error {
  readonly code: ManifestErrorCode;
  readonly subject: string;

  constructor(code: ManifestErrorCode, subject: string, message: string) {
    super(message);
    this.name = "ManifestError";
    this.code = code;
    this.subject = subject;
  }
}

export interface ManifestRepository {
  id: string;
  /** 源仓库绝对路径（创建时的快照） */
  source: string;
  /** 相对 workspaceRoot 的目录，"." 表示 workspaceRoot 自身 */
  path: string;
  baseCommit: string;
  integrationRef: string | null;
  branch: string;
}

/** 单个仓库的合并结果。未出现在 results 里表示尚未处理。 */
export type ReleaseResult =
  | { status: "merged"; mergeCommit: string }
  | { status: "failed"; reason: string };

/**
 * 合并意图。开始第一次合并前整批写入，之后每完成一个仓库立即回写 results——
 * 这样中途崩溃时 recover 能对照实际分支状态续做，而不是重头猜。
 */
export interface ReleaseIntent {
  kind: "release";
  /** repoId → 目标分支 */
  targets: Record<string, string>;
  /** repoId → 合并开始前的源分支 tip */
  tips: Record<string, string>;
  /** repoId → 合并开始前的目标分支 commit */
  targetBases: Record<string, string>;
  results: Record<string, ReleaseResult>;
}

/** 已完成的合并记录，append-only。abandon 依据它判断分支能否删。 */
export interface ReleaseRecord {
  at: string;
  targets: Record<string, string>;
  tips: Record<string, string>;
  results: Record<string, ReleaseResult>;
}

export type ManifestOperation =
  | null
  | { kind: "add-repo"; repository: ManifestRepository }
  | { kind: "remove-repo"; repoId: string }
  | ReleaseIntent
  | { kind: "abandon"; keepBranches: boolean; discardIgnored?: boolean; tips: Record<string, string> };

export interface WorkspaceManifest {
  version: 1;
  /** 直接等于 Pi session id */
  id: string;
  projectId: string;
  label: string;
  phase: ManifestPhase;
  workspaceRoot: string;
  sourceRoot: string;
  /** fork/create 前为 null；archived 后指向归档文件 */
  sessionFile: string | null;
  operation: ManifestOperation;
  repositories: ManifestRepository[];
  /** 历次合并记录；abandon 用它判断新提交是否已并入用户当时选的目标 */
  releases: ReleaseRecord[];
}

export const SUPPORTED_MANIFEST_VERSION = 1;

export const PHASES: readonly ManifestPhase[] = ["creating", "ready", "removing", "archived"];

/** 归档后禁止切换，其余阶段按各自流程推进。 */
export function isSwitchablePhase(phase: ManifestPhase): boolean {
  return phase === "ready";
}

export function manifestFileFor(agentDir: string, sessionId: string): string {
  return join(agentDir, "workspace-manager", "workspaces", `${sessionId}.json`);
}

export function manifestDirFor(agentDir: string): string {
  return join(agentDir, "workspace-manager", "workspaces");
}

export function archiveDirFor(agentDir: string, sessionId: string): string {
  return join(agentDir, "workspace-manager", "archive", sessionId);
}

export function loadManifest(file: string): WorkspaceManifest | undefined {
  const raw = readJson<unknown>(file);
  if (raw === undefined) {
    return undefined;
  }
  return parseManifest(raw, file);
}

export function saveManifest(file: string, manifest: WorkspaceManifest): void {
  const validated = parseManifest(manifest, file);
  writeJson(file, validated);
}

export function listManifestFiles(agentDir: string): string[] {
  const dir = manifestDirFor(agentDir);
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(dir, name));
}

/**
 * 读取并校验清单。不做任何磁盘写入，供 recovery 在只读检查阶段使用。
 */
export function parseManifest(raw: unknown, origin = "<memory>"): WorkspaceManifest {
  const root = requireObject(raw, origin, "清单根");
  if (root.version !== SUPPORTED_MANIFEST_VERSION) {
    throw new ManifestError(
      "MANIFEST_VERSION_UNSUPPORTED",
      origin,
      `不支持的清单版本：${JSON.stringify(root.version)}`,
    );
  }
  const id = requireString(root.id, origin, "id");
  const projectId = requireString(root.projectId, origin, "projectId");
  const label = requireString(root.label, origin, "label");
  const workspaceRoot = requireString(root.workspaceRoot, origin, "workspaceRoot");
  const sourceRoot = requireString(root.sourceRoot, origin, "sourceRoot");

  const phase = root.phase;
  if (!PHASES.includes(phase as ManifestPhase)) {
    throw new ManifestError(
      "MANIFEST_PHASE_INVALID",
      id,
      `phase 必须是 ${PHASES.join(" / ")}，实际 ${JSON.stringify(phase)}`,
    );
  }

  const sessionFileRaw = root.sessionFile;
  let sessionFile: string | null = null;
  if (sessionFileRaw !== null && sessionFileRaw !== undefined) {
    sessionFile = requireString(sessionFileRaw, origin, "sessionFile");
  }

  const repositoriesRaw = root.repositories;
  if (!Array.isArray(repositoriesRaw) || repositoriesRaw.length === 0) {
    throw new ManifestError("MANIFEST_INVALID", id, "repositories 必须是非空数组");
  }
  const seenIds = new Set<string>();
  const repositories: ManifestRepository[] = repositoriesRaw.map((entry, index) => {
    const label2 = `repositories[${index}]`;
    const repo = requireObject(entry, origin, label2);
    const repoId = requireString(repo.id, origin, `${label2}.id`);
    if (seenIds.has(repoId)) {
      throw new ManifestError("MANIFEST_INVALID", repoId, `仓库 id 重复：${repoId}`);
    }
    seenIds.add(repoId);
    const baseCommit = requireString(repo.baseCommit, origin, `${label2}.baseCommit`);
    if (!/^[0-9a-f]{40}$/i.test(baseCommit)) {
      throw new ManifestError(
        "MANIFEST_INVALID",
        repoId,
        `${repoId} 的 baseCommit 必须是 40 位十六进制 SHA，实际 ${baseCommit}`,
      );
    }
    const integrationRefRaw = repo.integrationRef;
    const integrationRef =
      integrationRefRaw === null || integrationRefRaw === undefined
        ? null
        : requireString(integrationRefRaw, origin, `${label2}.integrationRef`);
    return {
      id: repoId,
      source: requireString(repo.source, origin, `${label2}.source`),
      path: requireString(repo.path, origin, `${label2}.path`),
      baseCommit,
      integrationRef,
      branch: requireString(repo.branch, origin, `${label2}.branch`),
    };
  });

  const operation = parseOperation(root.operation, id, origin);
  assertOperationFitsPhase(phase as ManifestPhase, operation, id);
  const releases = parseReleases(root.releases, id, origin);

  return {
    version: SUPPORTED_MANIFEST_VERSION,
    id,
    projectId,
    label,
    phase: phase as ManifestPhase,
    workspaceRoot,
    sourceRoot,
    sessionFile,
    operation,
    repositories,
    releases,
  };
}

function parseReleases(raw: unknown, id: string, origin: string): ReleaseRecord[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new ManifestError("MANIFEST_INVALID", id, "releases 必须是数组");
  }
  return raw.map((entry, index) => {
    const label = `releases[${index}]`;
    const record = requireObject(entry, origin, label);
    const at = requireString(record.at, origin, `${label}.at`);
    if (Number.isNaN(Date.parse(at))) {
      throw new ManifestError("MANIFEST_INVALID", id, `${label}.at 必须是 ISO 时间字符串`);
    }
    return {
      at,
      targets: requireStringMap(record.targets, origin, `${label}.targets`),
      tips: requireShaMap(record.tips, origin, `${label}.tips`),
      results: parseReleaseResults(record.results, origin, `${label}.results`, id),
    };
  });
}

function parseOperation(raw: unknown, id: string, origin: string): ManifestOperation {
  if (raw === null || raw === undefined) {
    return null;
  }
  const op = requireObject(raw, origin, "operation");
  const kind = op.kind;
  if (kind === "add-repo") {
    const repository = parseRepositoryShape(op.repository, id, origin);
    return { kind: "add-repo", repository };
  }
  if (kind === "remove-repo") {
    return { kind: "remove-repo", repoId: requireString(op.repoId, origin, "operation.repoId") };
  }
  if (kind === "release") {
    return {
      kind: "release",
      targets: requireStringMap(op.targets, origin, "operation.targets"),
      tips: requireShaMap(op.tips, origin, "operation.tips"),
      targetBases: requireShaMap(op.targetBases, origin, "operation.targetBases"),
      results: parseReleaseResults(op.results, origin, "operation.results", id),
    };
  }
  if (kind === "abandon") {
    if (typeof op.keepBranches !== "boolean") {
      throw new ManifestError("MANIFEST_OPERATION_INVALID", id, "abandon.keepBranches 必须是布尔值");
    }
    return {
      kind: "abandon",
      keepBranches: op.keepBranches,
      // 旧清单没这个字段，按 false 处理（保守：不放行忽略文件）
      discardIgnored: op.discardIgnored === true,
      tips: op.tips === undefined || op.tips === null ? {} : requireShaMap(op.tips, origin, "operation.tips"),
    };
  }
  throw new ManifestError(
    "MANIFEST_OPERATION_INVALID",
    id,
    `未知的 operation.kind：${JSON.stringify(kind)}`,
  );
}

function parseRepositoryShape(raw: unknown, id: string, origin: string): ManifestRepository {
  const repo = requireObject(raw, origin, "operation.repository");
  const baseCommit = requireString(repo.baseCommit, origin, "operation.repository.baseCommit");
  if (!/^[0-9a-f]{40}$/i.test(baseCommit)) {
    throw new ManifestError(
      "MANIFEST_OPERATION_INVALID",
      id,
      "operation.repository.baseCommit 必须是 40 位十六进制 SHA",
    );
  }
  const integrationRefRaw = repo.integrationRef;
  return {
    id: requireString(repo.id, origin, "operation.repository.id"),
    source: requireString(repo.source, origin, "operation.repository.source"),
    path: requireString(repo.path, origin, "operation.repository.path"),
    baseCommit,
    integrationRef:
      integrationRefRaw === null || integrationRefRaw === undefined
        ? null
        : requireString(integrationRefRaw, origin, "operation.repository.integrationRef"),
    branch: requireString(repo.branch, origin, "operation.repository.branch"),
  };
}

function requireStringMap(raw: unknown, origin: string, label: string): Record<string, string> {
  const value = requireObject(raw, origin, label);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = requireString(entry, origin, `${label}.${key}`);
  }
  return result;
}

function requireShaMap(raw: unknown, origin: string, label: string): Record<string, string> {
  const value = requireObject(raw, origin, label);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string" || !/^[0-9a-f]{40}$/i.test(entry)) {
      throw new ManifestError("MANIFEST_OPERATION_INVALID", key, `${label}.${key} 必须是 40 位十六进制 SHA`);
    }
    result[key] = entry.toLowerCase();
  }
  return result;
}

function parseReleaseResults(
  raw: unknown,
  origin: string,
  label: string,
  id: string,
): Record<string, ReleaseResult> {
  if (raw === undefined || raw === null) {
    return {};
  }
  const value = requireObject(raw, origin, label);
  const result: Record<string, ReleaseResult> = {};
  for (const [repoId, entry] of Object.entries(value)) {
    const item = requireObject(entry, origin, `${label}.${repoId}`);
    if (item.status === "merged") {
      const mergeCommit = requireString(item.mergeCommit, origin, `${label}.${repoId}.mergeCommit`);
      if (!/^[0-9a-f]{40}$/i.test(mergeCommit)) {
        throw new ManifestError(
          "MANIFEST_OPERATION_INVALID",
          id,
          `${label}.${repoId}.mergeCommit 必须是 40 位十六进制 SHA`,
        );
      }
      result[repoId] = { status: "merged", mergeCommit: mergeCommit.toLowerCase() };
      continue;
    }
    if (item.status === "failed") {
      result[repoId] = {
        status: "failed",
        reason: requireString(item.reason, origin, `${label}.${repoId}.reason`),
      };
      continue;
    }
    throw new ManifestError(
      "MANIFEST_OPERATION_INVALID",
      id,
      `${label}.${repoId}.status 必须是 merged / failed，实际 ${JSON.stringify(item.status)}`,
    );
  }
  return result;
}

/**
 * 阶段与意图的合法组合。这条规则保证 recover 只看清单就能知道该做什么，
 * 不需要靠删减 repositories 表达进度。
 */
function assertOperationFitsPhase(
  phase: ManifestPhase,
  operation: ManifestOperation,
  id: string,
): void {
  const fail = (message: string): never => {
    throw new ManifestError("MANIFEST_OPERATION_INVALID", id, message);
  };
  switch (phase) {
    case "creating":
      if (operation !== null) {
        fail("creating 阶段不应带 operation");
      }
      return;
    case "ready":
      if (operation !== null && operation.kind === "abandon") {
        fail("ready 阶段不能带 abandon 意图");
      }
      return;
    case "removing":
      if (operation === null || operation.kind !== "abandon") {
        fail("removing 阶段必须带 abandon 意图");
      }
      return;
    case "archived":
      if (operation !== null) {
        fail("archived 阶段不应带 operation");
      }
      return;
  }
}

function requireObject(value: unknown, origin: string, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ManifestError("MANIFEST_INVALID", origin, `${label} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, origin: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ManifestError("MANIFEST_INVALID", origin, `${label} 必须是非空字符串`);
  }
  return value.trim();
}
