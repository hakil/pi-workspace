import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { runConfigCommand, findProjectRoot, type ConfigDeps } from "../src/commands/config.ts";
import { findConfigFile, readWorkspaceConfig, serializeWorkspaceConfig, makeWorkspaceConfig } from "../src/core/config.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-cfgcmd-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 更简单的脚本化 deps：直接传队列。 */
function scripted2(options: {
  cwd: string;
  confirms?: boolean[];
  inputs?: Array<string | undefined>;
  selects?: Array<string | undefined>;
}): { deps: ConfigDeps; notes: string[] } {
  const notes: string[] = [];
  const confirms = [...(options.confirms ?? [])];
  const inputs = [...(options.inputs ?? [])];
  const selects = [...(options.selects ?? [])];
  return {
    notes,
    deps: {
      cwd: options.cwd,
      configDirName: ".pi",
      notify: (line) => notes.push(line),
      confirm: async () => confirms.shift() ?? false,
      input: async () => inputs.shift(),
      select: async () => selects.shift(),
    },
  };
}

describe("findProjectRoot", () => {
  it("找到含 .git 的目录", () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "sub"), { recursive: true });
    assert.equal(findProjectRoot(join(root, "sub")), root);
  });

  it("没有 .git 时回退到起点", () => {
    const plain = join(dir, "plain");
    mkdirSync(plain, { recursive: true });
    assert.equal(findProjectRoot(plain), plain);
  });
});

describe("runConfigCommand - 初始化", () => {
  it("确认后创建配置，项目根由 .git 决定", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "sub"), { recursive: true });

    const { deps, notes } = scripted2({ cwd: join(root, "sub"), confirms: [true] });
    await runConfigCommand(deps);

    const file = join(root, ".pi", "workspace.json");
    assert.ok(existsSync(file), "应创建配置文件");
    const config = readWorkspaceConfig(file);
    assert.equal(config.defaults.baseRef, "HEAD");
    assert.equal(config.defaults.integrationRef, null);
    assert.deepEqual(config.repositories, []);
    assert.ok(notes.some((line) => line.includes("已创建")));
  });

  it("取消时不创建文件", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    const { deps } = scripted2({ cwd: root, confirms: [false] });
    await runConfigCommand(deps);
    assert.equal(existsSync(join(root, ".pi", "workspace.json")), false);
  });

  it("确认框里说明了项目根与默认值", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    let captured = "";
    const { deps } = scripted2({ cwd: root, confirms: [true] });
    deps.confirm = async (_title, message) => {
      captured = message;
      return true;
    };
    await runConfigCommand(deps);
    assert.match(captured, /项目根/);
    assert.match(captured, /自动扫描/);
  });
});

describe("runConfigCommand - 编辑", () => {
  function seed(root: string): string {
    const file = join(root, ".pi", "workspace.json");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(
      file,
      serializeWorkspaceConfig(
        makeWorkspaceConfig({ projectRoot: root, defaults: { integrationRef: "dev" } }),
      ),
    );
    return file;
  }

  it("改 baseRef 后落盘", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    const file = seed(root);

    const { deps } = scripted2({
      cwd: root,
      selects: ["修改 baseRef", "完成"],
      inputs: ["v2.0.0"],
    });
    await runConfigCommand(deps);
    assert.equal(readWorkspaceConfig(file).defaults.baseRef, "v2.0.0");
  });

  it("清空 integrationRef 后落盘为 null", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    const file = seed(root);

    const { deps } = scripted2({
      cwd: root,
      selects: ["修改 integrationRef", "完成"],
      inputs: [""],
    });
    await runConfigCommand(deps);
    assert.equal(readWorkspaceConfig(file).defaults.integrationRef, null);
  });

  it("排除仓库后新增 exclude 条目", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    const file = seed(root);

    const { deps } = scripted2({
      cwd: root,
      selects: ["排除某个仓库", "完成"],
      inputs: ["project-bj-fuhuagongyinglian-dataapi"],
    });
    await runConfigCommand(deps);
    const config = readWorkspaceConfig(file);
    assert.deepEqual(config.repositories, [
      { id: "project-bj-fuhuagongyinglian-dataapi", exclude: true },
    ]);
  });

  it("取消排除后，空条目被整条删除", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    const file = join(root, ".pi", "workspace.json");
    mkdirSync(join(root, ".pi"), { recursive: true });
    writeFileSync(
      file,
      serializeWorkspaceConfig(
        makeWorkspaceConfig({
          projectRoot: root,
          repositories: [{ id: "skipme", exclude: true }],
        }),
      ),
    );

    const { deps } = scripted2({
      cwd: root,
      selects: ["取消排除", "skipme", "完成"],
    });
    await runConfigCommand(deps);
    assert.deepEqual(readWorkspaceConfig(file).repositories, [], "空条目应被移除");
  });

  it("直接选完成时不改文件内容", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    const file = seed(root);
    const before = readFileSync(file, "utf8");

    const { deps } = scripted2({ cwd: root, selects: ["完成"] });
    await runConfigCommand(deps);
    assert.equal(readFileSync(file, "utf8"), before);
  });

  it("在已有配置的项目子目录里执行，编辑的是同一份文件", async () => {
    const root = join(dir, "proj");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "child"), { recursive: true });
    const file = seed(root);

    const { deps } = scripted2({
      cwd: join(root, "child"),
      selects: ["修改 baseRef", "完成"],
      inputs: ["main"],
    });
    await runConfigCommand(deps);
    assert.equal(findConfigFile(join(root, "child"), ".pi"), file);
    assert.equal(readWorkspaceConfig(file).defaults.baseRef, "main");
  });
});
