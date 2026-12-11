import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  ManifestError,
  archiveDirFor,
  isSwitchablePhase,
  listManifestFiles,
  loadManifest,
  manifestFileFor,
  parseManifest,
  saveManifest,
  type WorkspaceManifest,
} from "../src/core/manifest.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SESSION = "01a2401a-8107-7530-9c3e-6710d8917e08";
const SOURCE = resolve("D:/projects/caidailian-dependencies");
const WORKSPACE = join(SOURCE, ".pi", "workspaces", SESSION);

function readyManifest(): WorkspaceManifest {
  return {
    version: 1,
    id: SESSION,
    projectId: "caidailian",
    label: "需求 A",
    phase: "ready",
    workspaceRoot: WORKSPACE,
    sourceRoot: SOURCE,
    sessionFile: join(WORKSPACE, "session.jsonl"),
    operation: null,
    releases: [],
    repositories: [
      {
        id: "root",
        source: SOURCE,
        path: ".",
        baseCommit: SHA_A,
        integrationRef: null,
        branch: `pi/ws/${SESSION}`,
      },
      {
        id: "risk",
        source: join(SOURCE, "caidailian-risk"),
        path: "caidailian-risk",
        baseCommit: SHA_B,
        integrationRef: "refs/heads/dev",
        branch: `pi/ws/${SESSION}`,
      },
    ],
  };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ManifestError) {
      return error.code;
    }
    throw error;
  }
  return "NO_THROW";
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-workspace-manifest-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parseManifest", () => {
  it("接受 ready 清单", () => {
    const manifest = parseManifest(readyManifest());
    assert.equal(manifest.phase, "ready");
    assert.equal(manifest.repositories.length, 2);
    assert.equal(manifest.operation, null);
  });

  it("sessionFile 允许为 null", () => {
    const raw = readyManifest();
    raw.phase = "creating";
    raw.sessionFile = null;
    assert.equal(parseManifest(raw).sessionFile, null);
  });

  it("拒绝未支持的版本", () => {
    const raw = readyManifest() as unknown as { version: number };
    raw.version = 2;
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_VERSION_UNSUPPORTED");
  });

  it("拒绝未知 phase", () => {
    const raw = readyManifest() as unknown as { phase: string };
    raw.phase = "done";
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_PHASE_INVALID");
  });

  it("拒绝非 40 位 baseCommit", () => {
    const raw = readyManifest();
    raw.repositories[0].baseCommit = "abc123";
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_INVALID");
  });

  it("拒绝重复仓库 id", () => {
    const raw = readyManifest();
    raw.repositories[1].id = "root";
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_INVALID");
  });

  it("repositories 不能为空", () => {
    const raw = readyManifest();
    raw.repositories = [];
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_INVALID");
  });

  it("removing 必须带 abandon 意图", () => {
    const raw = readyManifest();
    raw.phase = "removing";
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_OPERATION_INVALID");
  });

  it("removing 带 abandon 通过，并保留 tips", () => {
    const raw = readyManifest();
    raw.phase = "removing";
    raw.operation = { kind: "abandon", keepBranches: false, tips: { risk: SHA_B } };
    const manifest = parseManifest(raw);
    assert.equal(manifest.operation?.kind, "abandon");
  });

  it("abandon.tips 的 SHA 必须合法", () => {
    const raw = readyManifest();
    raw.phase = "removing";
    raw.operation = { kind: "abandon", keepBranches: false, tips: { risk: "short" } };
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_OPERATION_INVALID");
  });

  it("creating 不能带 operation", () => {
    const raw = readyManifest();
    raw.phase = "creating";
    raw.operation = { kind: "remove-repo", repoId: "risk" };
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_OPERATION_INVALID");
  });

  it("ready 带 add-repo 通过", () => {
    const raw = readyManifest();
    raw.operation = {
      kind: "add-repo",
      repository: {
        id: "loan",
        source: join(SOURCE, "caidailian-loan"),
        path: "caidailian-loan",
        baseCommit: SHA_B,
        integrationRef: null,
        branch: `pi/ws/${SESSION}`,
      },
    };
    assert.equal(parseManifest(raw).operation?.kind, "add-repo");
  });

  it("ready 不能带 abandon", () => {
    const raw = readyManifest();
    raw.operation = { kind: "abandon", keepBranches: true, tips: {} };
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_OPERATION_INVALID");
  });

  it("archived 不能带 operation", () => {
    const raw = readyManifest();
    raw.phase = "archived";
    raw.operation = { kind: "remove-repo", repoId: "risk" };
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_OPERATION_INVALID");
  });

  it("拒绝未知 operation.kind", () => {
    const raw = readyManifest() as unknown as { operation: { kind: string } };
    raw.operation = { kind: "explode" };
    assert.equal(codeOf(() => parseManifest(raw)), "MANIFEST_OPERATION_INVALID");
  });
});

describe("持久化", () => {
  it("save 后 load 往返一致", () => {
    const file = manifestFileFor(dir, SESSION);
    saveManifest(file, readyManifest());
    const loaded = loadManifest(file);
    assert.deepEqual(loaded, readyManifest());
  });

  it("save 时校验，非法内容不落盘", () => {
    const file = manifestFileFor(dir, SESSION);
    const bad = readyManifest();
    bad.repositories[0].baseCommit = "nope";
    assert.throws(() => saveManifest(file, bad));
    assert.equal(loadManifest(file), undefined);
  });

  it("listManifestFiles 只返回 json", () => {
    saveManifest(manifestFileFor(dir, "s1"), { ...readyManifest(), id: "s1" });
    saveManifest(manifestFileFor(dir, "s2"), { ...readyManifest(), id: "s2" });
    const files = listManifestFiles(dir).map((file) => file.split(/[\\/]/).pop());
    assert.deepEqual(files.sort(), ["s1.json", "s2.json"]);
  });

  it("目录不存在时 list 返回空数组", () => {
    assert.deepEqual(listManifestFiles(join(dir, "nope")), []);
  });
});

describe("路径与状态辅助", () => {
  it("manifestFileFor 落在 workspace-manager/workspaces 下", () => {
    assert.equal(
      manifestFileFor(dir, SESSION),
      join(dir, "workspace-manager", "workspaces", `${SESSION}.json`),
    );
  });

  it("archiveDirFor 落在 workspace-manager/archive/<id>", () => {
    assert.equal(
      archiveDirFor(dir, SESSION),
      join(dir, "workspace-manager", "archive", SESSION),
    );
  });

  it("只有 ready 可切换", () => {
    assert.equal(isSwitchablePhase("ready"), true);
    assert.equal(isSwitchablePhase("creating"), false);
    assert.equal(isSwitchablePhase("removing"), false);
    assert.equal(isSwitchablePhase("archived"), false);
  });
});
