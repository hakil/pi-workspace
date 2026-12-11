import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RepoPickerComponent, RepoPickerState, type RepoPickItem } from "../src/commands/repo-picker.ts";

const ITEMS: RepoPickItem[] = [
  { id: "caidailian-risk", path: "caidailian-risk" },
  { id: "caidailian-admin-cmd-parent", path: "caidailian-admin-bom" },
  { id: "caidailian-loan", path: "caidailian-loan" },
  { id: "project-bj-fuhuagongyinglian-dataapi", path: "hry_application_fuhua" },
];

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

describe("RepoPickerState 选择", () => {
  it("初始什么都没选", () => {
    const state = new RepoPickerState(ITEMS);
    assert.deepEqual(state.selectedIds, []);
    assert.equal(state.selectedCount, 0);
  });

  it("空格切换当前项", () => {
    const state = new RepoPickerState(ITEMS);
    state.handleKey(" ");
    assert.deepEqual(state.selectedIds, ["caidailian-risk"]);
    state.handleKey(" ");
    assert.deepEqual(state.selectedIds, []);
  });

  it("j/k 与方向键都能移动", () => {
    const state = new RepoPickerState(ITEMS);
    state.handleKey("j");
    assert.equal(state.current?.id, "caidailian-admin-cmd-parent");
    state.handleKey(DOWN);
    assert.equal(state.current?.id, "caidailian-loan");
    state.handleKey("k");
    assert.equal(state.current?.id, "caidailian-admin-cmd-parent");
    state.handleKey(UP);
    assert.equal(state.current?.id, "caidailian-risk");
  });

  it("光标不越界", () => {
    const state = new RepoPickerState(ITEMS);
    state.handleKey(UP);
    assert.equal(state.cursor, 0);
    for (let i = 0; i < 10; i += 1) state.handleKey(DOWN);
    assert.equal(state.cursor, ITEMS.length - 1);
  });

  it("a 全选、n 清空", () => {
    const state = new RepoPickerState(ITEMS);
    state.handleKey("a");
    assert.equal(state.selectedCount, 4);
    state.handleKey("n");
    assert.equal(state.selectedCount, 0);
  });

  it("结果按列表顺序返回，与点击顺序无关", () => {
    const state = new RepoPickerState(ITEMS);
    state.handleKey(DOWN);
    state.handleKey(DOWN);
    state.handleKey(" ");
    state.handleKey("k");
    state.handleKey("k");
    state.handleKey(" ");
    assert.deepEqual(state.selectedIds, ["caidailian-risk", "caidailian-loan"]);
  });

  it("预选生效，且忽略不存在的 id", () => {
    const state = new RepoPickerState(ITEMS, ["caidailian-loan", "nope"]);
    assert.deepEqual(state.selectedIds, ["caidailian-loan"]);
  });
});

describe("RepoPickerState 按键语义", () => {
  it("回车确认、Esc 取消", () => {
    const state = new RepoPickerState(ITEMS);
    assert.equal(state.handleKey(ENTER), "confirm");
    assert.equal(state.handleKey("\n"), "confirm");
    assert.equal(state.handleKey(ESC), "cancel");
  });

  it("方向键不会被当成 Esc", () => {
    const state = new RepoPickerState(ITEMS);
    assert.equal(state.handleKey(DOWN), "none");
    assert.equal(state.handleKey(UP), "none");
    assert.equal(state.cursor, 0);
  });

  it("未知按键不改变状态", () => {
    const state = new RepoPickerState(ITEMS);
    assert.equal(state.handleKey("z"), "none");
    assert.equal(state.selectedCount, 0);
    assert.equal(state.cursor, 0);
  });

  it("空输入不报错", () => {
    const state = new RepoPickerState(ITEMS);
    assert.equal(state.handleKey(""), "none");
  });
});

describe("RepoPickerState 渲染", () => {
  it("id 与目录名不同时一并显示", () => {
    const state = new RepoPickerState(ITEMS);
    const lines = state.renderLines(80);
    const adminLine = lines.find((line) => line.includes("caidailian-admin-cmd-parent"));
    assert.ok(adminLine, "应显示 git 名");
    assert.match(adminLine!, /caidailian-admin-bom/, "应同时显示目录名");
  });

  it("id 与目录名相同时不重复显示", () => {
    const state = new RepoPickerState(ITEMS);
    const lines = state.renderLines(80);
    const riskLine = lines.find((line) => line.includes("caidailian-risk"));
    assert.ok(riskLine);
    assert.doesNotMatch(riskLine!, /\(=/, "相同就不该再写一遍");
  });

  it("超长 id 被截断", () => {
    const longId = `project-bj-fuhuagongyinglian-dataapi-${'x'.repeat(12)}`;
    const state = new RepoPickerState([{ id: longId, path: "hry_very_long_dir" }, ...ITEMS]);
    const lines = state.renderLines(80);
    // 第一行就是超长 id（光标所在项）
    const longLine = lines.find((line) => line.includes("project-bj"));
    assert.ok(longLine);
    assert.ok(longLine!.includes("…"), "应截断而不是撑破布局");
    assert.ok(!longLine!.includes(longId), "完整 id 不应原样出现");
  });

  it("勾选状态反映在行首标记", () => {
    const state = new RepoPickerState(ITEMS);
    state.handleKey(" ");
    const lines = state.renderLines(80);
    assert.ok(lines.some((line) => line.includes("[x] caidailian-risk")));
    assert.ok(lines.some((line) => line.includes("[ ] caidailian-loan")));
  });

  it("计数行提示已选数量", () => {
    const state = new RepoPickerState(ITEMS);
    state.handleKey(" ");
    const lines = state.renderLines(80);
    assert.ok(lines.some((line) => line.includes("已选 1 / 4")));
  });

  it("窗口滚动时显示上下剩余数量", () => {
    const many = Array.from({ length: 30 }, (_, index) => ({
      id: `repo-${index}`,
      path: `repo-${index}`,
    }));
    const state = new RepoPickerState(many);
    state.renderLines(80, {}, 5);
    for (let i = 0; i < 10; i += 1) state.handleKey(DOWN);
    const lines = state.renderLines(80, {}, 5);
    assert.ok(lines.some((line) => line.includes("还有")), "滚动窗口应提示剩余");
  });

  it("不在列表里时也能渲染（空列表）", () => {
    const state = new RepoPickerState([]);
    const lines = state.renderLines(80);
    assert.ok(lines.length > 0);
    assert.ok(lines.some((line) => line.includes("已选 0 / 0")));
  });
});

describe("RepoPickerComponent", () => {
  function mount(preselected: string[] = []) {
    const state = new RepoPickerState(ITEMS, preselected);
    const results: Array<string[] | undefined> = [];
    const component = new RepoPickerComponent(state, (result) => results.push(result));
    return { state, component, results };
  }

  it("回车把选中结果交给 done", () => {
    const { component, results } = mount();
    component.handleInput(" ");
    component.handleInput(ENTER);
    assert.deepEqual(results, [["caidailian-risk"]]);
  });

  it("Esc 交出 undefined", () => {
    const { component, results } = mount(["caidailian-risk"]);
    component.handleInput(ESC);
    assert.deepEqual(results, [undefined]);
  });

  it("一个都没选时确认交空数组（只根仓库）", () => {
    const { component, results } = mount();
    component.handleInput(ENTER);
    assert.deepEqual(results, [[]]);
  });

  it("render 返回非空行数组", () => {
    const { component } = mount();
    const lines = component.render(70);
    assert.ok(Array.isArray(lines));
    assert.ok(lines.length > 2);
  });

  it("未确认前不调用 done", () => {
    const { component, results } = mount();
    component.handleInput(DOWN);
    component.handleInput(" ");
    assert.equal(results.length, 0);
  });
});
