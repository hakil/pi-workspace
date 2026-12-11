import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  BUILTIN_DEFAULTS,
  findConfigFile,
  makeWorkspaceConfig,
  readWorkspaceConfig,
  serializeWorkspaceConfig,
  type RepoOverride,
  type WorkspaceConfig,
} from "../core/config.ts";
import { atomicWrite } from "../core/fsx.ts";
import { CONFIG_FILENAME } from "../core/paths.ts";

export interface ConfigDeps {
  cwd: string;
  configDirName: string;
  notify: (line: string) => void;
  confirm: (title: string, message: string) => Promise<boolean>;
  input: (title: string, placeholder?: string) => Promise<string | undefined>;
  select: (title: string, options: string[]) => Promise<string | undefined>;
  log?: (line: string) => void;
}

/**
 * `/workspace config`：没有配置就自动初始化，有配置就编辑「约定」两项。
 *
 * 刻意不问 sourceRoot：项目根由文件位置决定，问它只会引入配置漂移。
 * 也不逐项问仓库清单：那是自动发现的职责，配置只承担例外。
 */
export async function runConfigCommand(deps: ConfigDeps): Promise<void> {
  const log = deps.log ?? (() => {});
  const existing = findConfigFile(deps.cwd, deps.configDirName);

  if (!existing) {
    await initializeConfig(deps);
    return;
  }

  const config = readWorkspaceConfig(existing);
  await editConfig(deps, config);
}

async function initializeConfig(deps: ConfigDeps): Promise<void> {
  const projectRoot = findProjectRoot(deps.cwd);
  const file = join(projectRoot, deps.configDirName, CONFIG_FILENAME);

  const ok = await deps.confirm(
    "初始化工作区配置",
    [
      `将创建：${file}`,
      ``,
      `项目根（由文件位置推导，不需配置）：${projectRoot}`,
      `默认基线：${BUILTIN_DEFAULTS.baseRef}`,
      `默认集成分支：<未设置>（回收时产生新提交的分支会被拒绝删除）`,
      ``,
      `仓库清单不写进配置：运行 create 时会自动扫描项目根下的独立 Git 仓库。`,
    ].join("\n"),
  );
  if (!ok) {
    deps.notify("已取消。");
    return;
  }

  const config = makeWorkspaceConfig({ projectRoot, file });
  mkdirSync(dirname(file), { recursive: true });
  atomicWrite(file, serializeWorkspaceConfig(config));
  deps.notify(`已创建 ${file}`);
  deps.notify("接下来可以直接执行 /workspace create <名称>；需要时再用 /workspace config 改约定。");
}

async function editConfig(deps: ConfigDeps, config: WorkspaceConfig): Promise<void> {
  const summary =
    `配置：${config.file}\n` +
    `项目根：${config.projectRoot}\n` +
    `baseRef：${config.defaults.baseRef}\n` +
    `integrationRef：${config.defaults.integrationRef ?? "<未设置>"}\n` +
    `例外条目：${config.repositories.length === 0 ? "<无>" : config.repositories.map((repo) => repo.id).join(", ")}`;

  for (;;) {
    const choice = await deps.select(summary, [
      "修改 baseRef",
      "修改 integrationRef",
      "排除某个仓库",
      "取消排除",
      "完成",
    ]);
    if (!choice || choice === "完成") {
      deps.notify("已结束配置编辑。");
      return;
    }

    if (choice === "修改 baseRef") {
      const value = await deps.input("创建基线（分支名、tag 或 HEAD）", config.defaults.baseRef);
      if (value && value.trim().length > 0) {
        config.defaults.baseRef = value.trim();
        persist(deps, config);
      }
      continue;
    }

    if (choice === "修改 integrationRef") {
      const value = await deps.input(
        "集成分支（留空表示不设置；回收时产生新提交的分支会被拒绝删除）",
        config.defaults.integrationRef ?? "",
      );
      if (value !== undefined) {
        const trimmed = value.trim();
        config.defaults.integrationRef = trimmed.length === 0 ? null : trimmed;
        persist(deps, config);
      }
      continue;
    }

    if (choice === "排除某个仓库") {
      const id = await deps.input("要排除的仓库 id（git 仓库名或目录名）");
      if (!id || id.trim().length === 0) continue;
      setExclude(config, id.trim(), true);
      persist(deps, config);
      continue;
    }

    if (choice === "取消排除") {
      const excluded = config.repositories.filter((repo) => repo.exclude);
      if (excluded.length === 0) {
        deps.notify("当前没有被排除的仓库。");
        continue;
      }
      const picked = await deps.select("选择要恢复的仓库", excluded.map((repo) => repo.id));
      if (!picked) continue;
      setExclude(config, picked, false);
      persist(deps, config);
    }
  }
}

function setExclude(config: WorkspaceConfig, id: string, exclude: boolean): void {
  const existing = config.repositories.find((repo) => repo.id === id);
  if (existing) {
    if (exclude) {
      existing.exclude = true;
    } else {
      delete existing.exclude;
      // 取消排除后如果条目没有任何其他作用，就整条删掉
      if (isEmptyOverride(existing)) {
        config.repositories = config.repositories.filter((repo) => repo !== existing);
      }
    }
    return;
  }
  if (!exclude) {
    return;
  }
  const entry: RepoOverride = { id, exclude: true };
  config.repositories = [...config.repositories, entry];
}

function isEmptyOverride(repo: RepoOverride): boolean {
  return (
    repo.path === undefined &&
    repo.baseRef === undefined &&
    repo.integrationRef === undefined &&
    repo.exclude === undefined
  );
}

function persist(deps: ConfigDeps, config: WorkspaceConfig): void {
  atomicWrite(config.file, serializeWorkspaceConfig(config));
  deps.log?.(`config: wrote ${config.file}`);
  deps.notify(
    `已保存：baseRef=${config.defaults.baseRef}，integrationRef=${config.defaults.integrationRef ?? "<未设置>"}，` +
      `例外 ${config.repositories.length} 条`,
  );
}

/**
 * 向上找最近的「含 .git 的目录」作为项目根。
 * 找不到就用 cwd——总比拒绝执行好，用户能在确认框里看到具体路径。
 */
export function findProjectRoot(startDir: string): string {
  let current = resolve(startDir);
  for (;;) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return resolve(startDir);
    }
    current = parent;
  }
}
