import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  ConfigError,
  findConfigFile,
  makeWorkspaceConfig,
  parseWorkspaceConfig,
  readWorkspaceConfig,
  serializeWorkspaceConfig,
} from "../src/core/config.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ROOT = resolve("demo-project");

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) {
      return error.code;
    }
    throw error;
  }
  return "NO_THROW";
}

describe("parseWorkspaceConfig", () => {
  it("最小配置：只有 version", () => {
    const config = parseWorkspaceConfig({ version: 1 }, ROOT);
    assert.equal(config.projectRoot, resolve(ROOT));
    assert.deepEqual(config.defaults, { baseRef: "HEAD", integrationRef: null });
    assert.deepEqual(config.repositories, []);
  });

  it("未写 defaults 时 integrationRef 为 null，而不是猜测 dev", () => {
    const config = parseWorkspaceConfig({ version: 1 }, ROOT);
    assert.equal(config.defaults.integrationRef, null);
  });

  it("defaults 被解析", () => {
    const config = parseWorkspaceConfig(
      { version: 1, defaults: { baseRef: "v1.2.3", integrationRef: "dev" } },
      ROOT,
    );
    assert.deepEqual(config.defaults, { baseRef: "v1.2.3", integrationRef: "dev" });
  });

  it("defaults 部分缺省时各自回退", () => {
    const config = parseWorkspaceConfig({ version: 1, defaults: { integrationRef: "main" } }, ROOT);
    assert.equal(config.defaults.baseRef, "HEAD");
    assert.equal(config.defaults.integrationRef, "main");
  });

  it("仓库条目可以只写 id", () => {
    const config = parseWorkspaceConfig(
      { version: 1, repositories: [{ id: "hry" }] },
      ROOT,
    );
    assert.deepEqual(config.repositories, [{ id: "hry" }]);
  });

  it("integrationRef: null 表示显式清空", () => {
    const config = parseWorkspaceConfig(
      { version: 1, defaults: { integrationRef: "dev" }, repositories: [{ id: "x", integrationRef: null }] },
      ROOT,
    );
    assert.equal(config.repositories[0]?.integrationRef, null);
  });

  it("exclude 必须是布尔值", () => {
    assert.equal(
      codeOf(() => parseWorkspaceConfig({ version: 1, repositories: [{ id: "x", exclude: "yes" }] }, ROOT)),
      "CONFIG_INVALID",
    );
  });

  it("仓库 id 重复被拒", () => {
    assert.equal(
      codeOf(() =>
        parseWorkspaceConfig({ version: 1, repositories: [{ id: "a" }, { id: "a" }] }, ROOT),
      ),
      "CONFIG_INVALID",
    );
  });

  it("版本不匹配被拒", () => {
    assert.equal(codeOf(() => parseWorkspaceConfig({ version: 2 }, ROOT)), "CONFIG_VERSION_UNSUPPORTED");
  });

  it("检测到旧版 projects 结构时给出迁移提示", () => {
    try {
      parseWorkspaceConfig({ version: 1, projects: [] }, ROOT);
      assert.fail("应当抛错");
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      assert.equal(error.code, "CONFIG_INVALID");
      assert.match(error.message, /旧版配置/);
    }
  });

  it("检测到旧版 sourceRoot 字段时同样被拒", () => {
    assert.equal(
      codeOf(() => parseWorkspaceConfig({ version: 1, sourceRoot: "/x" }, ROOT)),
      "CONFIG_INVALID",
    );
  });

  it("projectRoot 必须是绝对路径", () => {
    assert.equal(codeOf(() => parseWorkspaceConfig({ version: 1 }, "relative/path")), "PROJECT_ROOT_INVALID");
  });

  it("repositories 不是数组被拒", () => {
    assert.equal(
      codeOf(() => parseWorkspaceConfig({ version: 1, repositories: {} }, ROOT)),
      "CONFIG_INVALID",
    );
  });
});

describe("findConfigFile", () => {
  it("在项目根找到", () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(join(root, ".pi", "workspace.json"), "{}");
    assert.equal(findConfigFile(root, ".pi"), join(root, ".pi", "workspace.json"));
  });

  it("从子目录向上找到", () => {
    const root = join(dir, "proj");
    const child = join(root, "repo-a", "deep");
    mkdirSync(join(root, ".pi"), { recursive: true });
    mkdirSync(child, { recursive: true });
    writeFileSync(join(root, ".pi", "workspace.json"), "{}");
    assert.equal(findConfigFile(child, ".pi"), join(root, ".pi", "workspace.json"));
  });

  it("找不到返回 undefined", () => {
    const root = join(dir, "empty");
    mkdirSync(root, { recursive: true });
    assert.equal(findConfigFile(root, ".pi"), undefined);
  });

  it("尊重自定义配置目录名", () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".custom"), { recursive: true });
    writeFileSync(join(root, ".custom", "workspace.json"), "{}");
    assert.equal(findConfigFile(root, ".custom"), join(root, ".custom", "workspace.json"));
    assert.equal(findConfigFile(root, ".pi"), undefined);
  });
});

describe("readWorkspaceConfig", () => {
  it("项目根由文件位置推导，不由配置内容决定", () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".pi"), { recursive: true });
    const file = join(root, ".pi", "workspace.json");
    writeFileSync(file, JSON.stringify({ version: 1 }));
    const config = readWorkspaceConfig(file);
    assert.equal(config.projectRoot, resolve(root));
    assert.equal(config.file, file);
  });

  it("JSON 非法时报 CONFIG_INVALID", () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".pi"), { recursive: true });
    const file = join(root, ".pi", "workspace.json");
    writeFileSync(file, "{ not json");
    assert.equal(codeOf(() => readWorkspaceConfig(file)), "CONFIG_INVALID");
  });

  it("文件不存在时报 CONFIG_NOT_FOUND", () => {
    assert.equal(
      codeOf(() => readWorkspaceConfig(join(dir, "nope", ".pi", "workspace.json"))),
      "CONFIG_NOT_FOUND",
    );
  });
});

describe("makeWorkspaceConfig", () => {
  it("留空时给出内置默认值", () => {
    const config = makeWorkspaceConfig({ projectRoot: ROOT });
    assert.deepEqual(config.defaults, { baseRef: "HEAD", integrationRef: null });
    assert.deepEqual(config.repositories, []);
  });

  it("可以覆盖 defaults", () => {
    const config = makeWorkspaceConfig({ projectRoot: ROOT, defaults: { integrationRef: "dev" } });
    assert.equal(config.defaults.integrationRef, "dev");
    assert.equal(config.defaults.baseRef, "HEAD");
  });
});

describe("serializeWorkspaceConfig", () => {
  it("省略未设置的字段", () => {
    const text = serializeWorkspaceConfig(
      makeWorkspaceConfig({ projectRoot: ROOT, defaults: { integrationRef: "dev" } }),
    );
    const parsed = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(parsed.defaults, { baseRef: "HEAD", integrationRef: "dev" });
    assert.equal("repositories" in parsed, false);
  });

  it("保留 exclude 与 null integrationRef", () => {
    const config = makeWorkspaceConfig({
      projectRoot: ROOT,
      repositories: [
        { id: "root", path: "." },
        { id: "skip", exclude: true },
        { id: "clear", integrationRef: null },
      ],
    });
    const parsed = JSON.parse(serializeWorkspaceConfig(config)) as {
      repositories: Record<string, unknown>[];
    };
    assert.deepEqual(parsed.repositories[0], { id: "root", path: "." });
    assert.deepEqual(parsed.repositories[1], { id: "skip", exclude: true });
    assert.deepEqual(parsed.repositories[2], { id: "clear", integrationRef: null });
  });

  it("序列化后能重新解析回等价配置", () => {
    const config = makeWorkspaceConfig({
      projectRoot: ROOT,
      defaults: { baseRef: "v1", integrationRef: "dev" },
      repositories: [{ id: "x", path: "dir-x", baseRef: "main" }],
    });
    const roundTrip = parseWorkspaceConfig(
      JSON.parse(serializeWorkspaceConfig(config)),
      config.projectRoot,
      config.file,
    );
    assert.deepEqual(roundTrip.defaults, config.defaults);
    assert.deepEqual(roundTrip.repositories, config.repositories);
  });
});
