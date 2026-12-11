import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { CONFIG_FILENAME } from "./paths.ts";

export type ConfigErrorCode =
  | "CONFIG_VERSION_UNSUPPORTED"
  | "CONFIG_INVALID"
  | "CONFIG_NOT_FOUND"
  | "PROJECT_ROOT_INVALID";

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly subject: string;

  constructor(code: ConfigErrorCode, subject: string, message: string) {
    super(message);
    this.name = "ConfigError";
    this.code = code;
    this.subject = subject;
  }
}

/** 项目级默认值。按「约定优于配置」集中定义，仓库条目只需写例外。 */
export interface RepoDefaults {
  /** 创建基线；"HEAD" 表示创建时各源仓库 HEAD */
  baseRef: string;
  /**
   * 集成分支；null 表示未配置（回收时产生新提交的分支一律拒绝删除）。
   * 内置默认故意不是 "dev"：那是团队约定，不是通用约定。
   */
  integrationRef: string | null;
}

/**
 * 配置里的仓库条目，只用来写例外：
 * 覆盖默认值、给目录起别名、或排除某个自动发现的仓库。
 * 匹配时按 id（git 仓库名）或 path（目录名）任一命中。
 */
export interface RepoOverride {
  id: string;
  /** 相对项目根的目录；缺省等于 id */
  path?: string;
  baseRef?: string;
  /** null 表示显式清空（覆盖项目默认） */
  integrationRef?: string | null;
  /** 排除该仓库，不参与工作区 */
  exclude?: boolean;
}

/**
 * 项目工作区配置。文件位于 `<项目根>/.pi/workspace.json`，
 * 项目根由文件位置推导，不落配置——避免同一份配置指向不同目录。
 */
export interface WorkspaceConfig {
  version: 1;
  /** 配置文件绝对路径 */
  file: string;
  /** 项目根绝对路径 = 配置文件所在 `.pi` 的父目录 */
  projectRoot: string;
  defaults: RepoDefaults;
  repositories: RepoOverride[];
}

/** 合成后的仓库表（自动发现 + 覆盖 + 默认值），create / add-repo 用它。 */
export interface RepoConfig {
  id: string;
  /** 相对项目根的目录 */
  path: string;
  baseRef: string;
  integrationRef: string | null;
}

export const SUPPORTED_CONFIG_VERSION = 1;

export const BUILTIN_DEFAULTS: RepoDefaults = {
  baseRef: "HEAD",
  integrationRef: null,
};

/**
 * 从 startDir 向上查找 `<dir>/<configDirName>/workspace.json`。
 * 找不到返回 undefined，由调用方给出「怎么初始化」的提示。
 */
export function findConfigFile(startDir: string, configDirName: string): string | undefined {
  let current = resolve(startDir);
  for (;;) {
    const candidate = join(current, configDirName, CONFIG_FILENAME);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export function loadWorkspaceConfig(
  startDir: string,
  configDirName: string,
): WorkspaceConfig | undefined {
  const file = findConfigFile(startDir, configDirName);
  if (!file) {
    return undefined;
  }
  return readWorkspaceConfig(file);
}

export function readWorkspaceConfig(file: string): WorkspaceConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new ConfigError("CONFIG_NOT_FOUND", file, `无法读取配置文件：${file}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(
      "CONFIG_INVALID",
      file,
      `配置文件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // 项目根 = 配置文件所在 `.pi` 目录的父目录
  const projectRoot = dirname(dirname(resolve(file)));
  return parseWorkspaceConfig(raw, projectRoot, file);
}

/**
 * 校验并规范化配置。纯函数，便于单测。
 * 自动发现与 ref 解析由调用方补（见 core/discover.ts）。
 */
export function parseWorkspaceConfig(
  raw: unknown,
  projectRoot: string,
  file = "<memory>",
): WorkspaceConfig {
  if (!isAbsolute(projectRoot)) {
    throw new ConfigError(
      "PROJECT_ROOT_INVALID",
      projectRoot,
      `项目根必须是绝对路径：${projectRoot}`,
    );
  }
  const root = requireObject(raw, file, "配置根");
  if (root.version !== SUPPORTED_CONFIG_VERSION) {
    throw new ConfigError(
      "CONFIG_VERSION_UNSUPPORTED",
      file,
      `不支持的配置版本：${JSON.stringify(root.version)}，当前只支持 ${SUPPORTED_CONFIG_VERSION}`,
    );
  }
  if ("projects" in root || "sourceRoot" in root) {
    throw new ConfigError(
      "CONFIG_INVALID",
      file,
      "检测到旧版配置（projects / sourceRoot）。新版配置是单项目结构，" +
        "项目根由文件位置推导：请把 `<项目根>/.pi/workspace.json` 的内容改为 " +
        '{"version":1,"defaults":{...},"repositories":[...]}。',
    );
  }

  const defaults = parseDefaults(root.defaults, file, "defaults");
  const repositories = parseRepoOverrides(root.repositories, file, "repositories");

  return { version: SUPPORTED_CONFIG_VERSION, file, projectRoot: resolve(projectRoot), defaults, repositories };
}

/** 组装一份配置对象（测试与 TUI 初始化用）。 */
export function makeWorkspaceConfig(input: {
  projectRoot: string;
  file?: string;
  defaults?: Partial<RepoDefaults>;
  repositories?: RepoOverride[];
}): WorkspaceConfig {
  return {
    version: SUPPORTED_CONFIG_VERSION,
    file: input.file ?? join(input.projectRoot, ".pi", CONFIG_FILENAME),
    projectRoot: resolve(input.projectRoot),
    defaults: { ...BUILTIN_DEFAULTS, ...input.defaults },
    repositories: input.repositories ?? [],
  };
}

/** 序列化成写盘用的 JSON 文本。字段按「先默认值、后例外」排列，便于人读。 */
export function serializeWorkspaceConfig(config: WorkspaceConfig): string {
  const body: Record<string, unknown> = {
    version: SUPPORTED_CONFIG_VERSION,
    defaults: {
      baseRef: config.defaults.baseRef,
      integrationRef: config.defaults.integrationRef,
    },
  };
  if (config.repositories.length > 0) {
    body.repositories = config.repositories.map((repo) => {
      const entry: Record<string, unknown> = { id: repo.id };
      if (repo.path !== undefined) entry.path = repo.path;
      if (repo.baseRef !== undefined) entry.baseRef = repo.baseRef;
      if (repo.integrationRef !== undefined) entry.integrationRef = repo.integrationRef;
      if (repo.exclude !== undefined) entry.exclude = repo.exclude;
      return entry;
    });
  }
  return `${JSON.stringify(body, null, 2)}\n`;
}

function parseDefaults(raw: unknown, origin: string, label: string): RepoDefaults {
  if (raw === undefined || raw === null) {
    return { ...BUILTIN_DEFAULTS };
  }
  const defaults = requireObject(raw, origin, label);
  const baseRef =
    defaults.baseRef === undefined || defaults.baseRef === null
      ? BUILTIN_DEFAULTS.baseRef
      : requireNonEmptyString(defaults.baseRef, origin, `${label}.baseRef`);

  const integrationRaw = defaults.integrationRef;
  const integrationRef =
    integrationRaw === undefined || integrationRaw === null
      ? BUILTIN_DEFAULTS.integrationRef
      : requireNonEmptyString(integrationRaw, origin, `${label}.integrationRef`);

  return { baseRef, integrationRef };
}

function parseRepoOverrides(raw: unknown, origin: string, label: string): RepoOverride[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new ConfigError("CONFIG_INVALID", origin, `${label} 必须是数组`);
  }

  const seenIds = new Set<string>();
  return raw.map((item, index) => {
    const itemLabel = `${label}[${index}]`;
    const repo = requireObject(item, origin, itemLabel);
    const id = requireNonEmptyString(repo.id, origin, `${itemLabel}.id`);
    if (seenIds.has(id)) {
      throw new ConfigError("CONFIG_INVALID", origin, `仓库 id 重复：${id}`);
    }
    seenIds.add(id);

    const override: RepoOverride = { id };

    if (repo.path !== undefined && repo.path !== null) {
      override.path = requireNonEmptyString(repo.path, origin, `${itemLabel}.path`);
    }
    if (repo.baseRef !== undefined && repo.baseRef !== null) {
      override.baseRef = requireNonEmptyString(repo.baseRef, origin, `${itemLabel}.baseRef`);
    }
    if ("integrationRef" in repo) {
      override.integrationRef =
        repo.integrationRef === null
          ? null
          : requireNonEmptyString(repo.integrationRef, origin, `${itemLabel}.integrationRef`);
    }
    if (repo.exclude !== undefined) {
      if (typeof repo.exclude !== "boolean") {
        throw new ConfigError("CONFIG_INVALID", origin, `${itemLabel}.exclude 必须是布尔值`);
      }
      override.exclude = repo.exclude;
    }

    return override;
  });
}

function requireObject(value: unknown, origin: string, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigError("CONFIG_INVALID", origin, `${label} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyString(value: unknown, origin: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ConfigError("CONFIG_INVALID", origin, `${label} 必须是非空字符串`);
  }
  return value.trim();
}
