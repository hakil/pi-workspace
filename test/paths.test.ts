import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  PathError,
  assertSessionId,
  isStrictlyInside,
  normalizeRepoPath,
  validateRepoLayout,
  workspaceRootFor,
  workspacesBaseFor,
} from "../src/core/paths.ts";

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof PathError) {
      return error.code;
    }
    throw error;
  }
  return "NO_THROW";
}

describe("workspaceRootFor", () => {
  it("按固定规则推导，默认 .pi", () => {
    const root = join("D:", "projects", "caidailian-dependencies");
    assert.equal(
      workspaceRootFor(root, "01a2401a-8107-7530"),
      join(root, ".pi", "workspaces", "01a2401a-8107-7530"),
    );
  });

  it("配置目录名可替换", () => {
    const root = join("D:", "proj");
    assert.equal(
      workspaceRootFor(root, "s1", ".custom"),
      join(root, ".custom", "workspaces", "s1"),
    );
  });

  it("workspacesBaseFor 是 workspaceRootFor 的父目录", () => {
    const root = join("D:", "proj");
    assert.equal(
      workspacesBaseFor(root),
      join(workspaceRootFor(root, "x"), ".."),
    );
  });

  it("非法 session id 被拒绝", () => {
    assert.equal(codeOf(() => workspaceRootFor("D:/p", "../etc")), "SESSION_ID_INVALID");
  });
});

describe("assertSessionId", () => {
  it("接受 UUID", () => {
    assertSessionId("01a2401a-8107-7530-9c3e-6710d8917e08");
  });

  for (const bad of ["", ".", "..", "a/b", "a\\b", "a:b", "a*b", "a?", 'a"', "a<", "a>", "a|", "trailing.", "trailing "]) {
    it(`拒绝 ${JSON.stringify(bad)}`, () => {
      assert.equal(codeOf(() => assertSessionId(bad)), "SESSION_ID_INVALID");
    });
  }
});

describe("normalizeRepoPath", () => {
  it("点号原样返回", () => {
    assert.equal(normalizeRepoPath(".", "root"), ".");
    assert.equal(normalizeRepoPath("./", "root"), ".");
  });

  it("统一分隔符并去掉尾部斜杠", () => {
    assert.equal(normalizeRepoPath("caidailian-risk\\", "risk"), "caidailian-risk");
    assert.equal(normalizeRepoPath("./caidailian-risk/", "risk"), "caidailian-risk");
  });

  it("保留多级相对路径", () => {
    assert.equal(normalizeRepoPath("a/b/c", "x"), "a/b/c");
  });

  it("拒绝绝对路径", () => {
    assert.equal(codeOf(() => normalizeRepoPath("D:/projects/x", "x")), "PATH_ABSOLUTE");
    assert.equal(codeOf(() => normalizeRepoPath("/etc/x", "x")), "PATH_ABSOLUTE");
  });

  it("拒绝 .. 逃逸", () => {
    assert.equal(codeOf(() => normalizeRepoPath("../outside", "x")), "PATH_ESCAPE");
    assert.equal(codeOf(() => normalizeRepoPath("a/../../b", "x")), "PATH_ESCAPE");
  });

  it("拒绝空段", () => {
    assert.equal(codeOf(() => normalizeRepoPath("a//b", "x")), "PATH_EMPTY");
    assert.equal(codeOf(() => normalizeRepoPath("   ", "x")), "PATH_EMPTY");
  });
});

describe("isStrictlyInside", () => {
  it("子路径为真", () => {
    assert.equal(isStrictlyInside("a/b", "a"), true);
  });

  it("相等为假", () => {
    assert.equal(isStrictlyInside("a", "a"), false);
  });

  it("兄弟为假", () => {
    assert.equal(isStrictlyInside("a2", "a"), false);
  });

  it("父路径为假", () => {
    assert.equal(isStrictlyInside("a", "a/b"), false);
  });
});

describe("validateRepoLayout", () => {
  it("接受 root + 平级仓库", () => {
    const result = validateRepoLayout([
      { id: "root", path: "." },
      { id: "risk", path: "caidailian-risk" },
      { id: "loan", path: "caidailian-loan" },
    ]);
    assert.deepEqual(result, [
      { id: "root", path: "." },
      { id: "risk", path: "caidailian-risk" },
      { id: "loan", path: "caidailian-loan" },
    ]);
  });

  it("允许省略 root", () => {
    const result = validateRepoLayout([{ id: "risk", path: "caidailian-risk" }]);
    assert.equal(result.length, 1);
  });

  it("拒绝重复 id", () => {
    assert.equal(
      codeOf(() =>
        validateRepoLayout([
          { id: "risk", path: "a" },
          { id: "risk", path: "b" },
        ]),
      ),
      "REPO_ID_DUPLICATE",
    );
  });

  it("拒绝重复 path", () => {
    assert.equal(
      codeOf(() =>
        validateRepoLayout([
          { id: "a", path: "same" },
          { id: "b", path: "same" },
        ]),
      ),
      "PATH_DUPLICATE",
    );
  });

  it("拒绝嵌套 path", () => {
    assert.equal(
      codeOf(() =>
        validateRepoLayout([
          { id: "outer", path: "a" },
          { id: "inner", path: "a/b" },
        ]),
      ),
      "PATH_OVERLAP",
    );
  });

  it("拒绝两个 root", () => {
    assert.equal(
      codeOf(() =>
        validateRepoLayout([
          { id: "root1", path: "." },
          { id: "root2", path: "." },
        ]),
      ),
      "ROOT_PATH_INVALID",
    );
  });

  it("拒绝空列表", () => {
    assert.equal(codeOf(() => validateRepoLayout([])), "PATH_EMPTY");
  });
});
