/**
 * 仓库多选器：纯状态机 + 一个薄组件。
 *
 * 状态机不 import Pi / pi-tui，可以脱离宿主单测；组件只负责把按键转给状态机、
 * 把 renderLines 交给 TUI。
 *
 * 为什么自己解析按键而不依赖 `@earendil-works/pi-tui` 的 `matchesKey`：
 * 该包属于宿主依赖，本包 `dependencies` 必须为空，否则会装出第二份实例。
 * 这里只需要方向键、空格、回车、Esc 四种，硬编码字节序列比引入依赖更安全。
 */

export interface RepoPickItem {
  /** 用于 --repos 的 id（git 仓库名） */
  id: string;
  /** 相对项目根的目录 */
  path: string;
}

/** 最少需要的主题能力；宿主 Theme 结构上满足。 */
export interface PickerTheme {
  fg?: (color: string, text: string) => string;
  bold?: (text: string) => string;
}

export type PickerAction = "none" | "confirm" | "cancel";

const KEY_UP = ["\x1b[A", "\x1bOA"];
const KEY_DOWN = ["\x1b[B", "\x1bOB"];
const KEY_ENTER = ["\r", "\n"];
const KEY_ESCAPE = ["\x1b"];

const MAX_ID_WIDTH = 38;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export class RepoPickerState {
  private readonly items: RepoPickItem[];
  private readonly chosen = new Set<string>();
  private index = 0;
  private offset = 0;

  constructor(items: RepoPickItem[], preselected: string[] = []) {
    this.items = items;
    for (const id of preselected) {
      if (items.some((item) => item.id === id)) {
        this.chosen.add(id);
      }
    }
  }

  get cursor(): number {
    return this.index;
  }

  get current(): RepoPickItem | undefined {
    return this.items[this.index];
  }

  get selectedCount(): number {
    return this.chosen.size;
  }

  /** 按列表顺序返回，保证结果稳定、可比较。 */
  get selectedIds(): string[] {
    return this.items.filter((item) => this.chosen.has(item.id)).map((item) => item.id);
  }

  isChosen(id: string): boolean {
    return this.chosen.has(id);
  }

  moveUp(): void {
    this.index = Math.max(0, this.index - 1);
  }

  moveDown(): void {
    this.index = Math.min(this.items.length - 1, this.index + 1);
  }

  toggle(): void {
    const item = this.current;
    if (!item) return;
    if (this.chosen.has(item.id)) {
      this.chosen.delete(item.id);
    } else {
      this.chosen.add(item.id);
    }
  }

  selectAll(): void {
    for (const item of this.items) {
      this.chosen.add(item.id);
    }
  }

  clearAll(): void {
    this.chosen.clear();
  }

  /**
   * 处理一次按键。顺序要紧：Esc 与方向键都以 0x1b 开头，
   * 必须先判方向键，否则按方向键会被当成取消。
   */
  handleKey(data: string): PickerAction {
    if (data.length === 0) {
      return "none";
    }
    if (KEY_UP.includes(data)) {
      this.moveUp();
      return "none";
    }
    if (KEY_DOWN.includes(data)) {
      this.moveDown();
      return "none";
    }
    if (KEY_ENTER.includes(data)) {
      return "confirm";
    }
    if (KEY_ESCAPE.includes(data)) {
      return "cancel";
    }
    if (data === " ") {
      this.toggle();
      return "none";
    }
    // j/k 与 a/n 只在单字符时生效，避免吞掉功能键序列
    if (data === "j") {
      this.moveDown();
      return "none";
    }
    if (data === "k") {
      this.moveUp();
      return "none";
    }
    if (data === "a") {
      this.selectAll();
      return "none";
    }
    if (data === "n") {
      this.clearAll();
      return "none";
    }
    return "none";
  }

  /**
   * 渲染可见区域。id 与目录名不同时一并显示——这正是 id 不好记的地方，
   * 界面上直接看到对应关系就不需要记。
   */
  renderLines(width: number, theme: PickerTheme = {}, visibleRows = 12): string[] {
    const color = theme.fg ?? ((_color: string, text: string) => text);
    const bold = theme.bold ?? ((text: string) => text);
    const inner = Math.max(30, Math.min(width - 2, 78));

    const lines: string[] = [];
    lines.push(color("dim", `选择要放进工作区的仓库（空格切换 · a 全选 · n 清空 · 回车确认 · Esc 取消）`));

    // 保证光标始终在可见窗口内
    if (this.index < this.offset) {
      this.offset = this.index;
    } else if (this.index >= this.offset + visibleRows) {
      this.offset = this.index - visibleRows + 1;
    }
    const end = Math.min(this.items.length, this.offset + visibleRows);
    if (this.offset > 0) {
      lines.push(color("dim", `  ↑ 还有 ${this.offset} 个`));
    }
    for (let i = this.offset; i < end; i += 1) {
      const item = this.items[i] as RepoPickItem;
      const active = i === this.index;
      const mark = this.chosen.has(item.id) ? "x" : " ";
      const pointer = active ? ">" : " ";
      const idText = truncate(item.id, MAX_ID_WIDTH);
      const suffix = item.path === item.id ? "" : `  (= ${truncate(item.path, Math.max(8, inner - MAX_ID_WIDTH - 10))})`;
      const row = `${pointer} [${mark}] ${idText}${suffix}`;
      lines.push(active ? bold(color("accent", row)) : row);
    }
    if (end < this.items.length) {
      lines.push(color("dim", `  ↓ 还有 ${this.items.length - end} 个`));
    }

    lines.push(
      bold(`已选 ${this.selectedCount} / ${this.items.length}`) +
        color("dim", this.selectedCount === 0 ? "（只含根仓库）" : ""),
    );
    return lines;
  }
}

export interface RepoPickerDone {
  (result: string[] | undefined): void;
}

/** 交给 `ctx.ui.custom()` 的组件；Pi 会在焦点变化时设置 focused。 */
export class RepoPickerComponent {
  focused = false;
  readonly width = 78;

  // 不用参数属性：Node 的 strip-types 模式不支持 `constructor(private x)`
  private readonly state: RepoPickerState;
  private readonly done: RepoPickerDone;
  private readonly theme: PickerTheme;

  constructor(state: RepoPickerState, done: RepoPickerDone, theme: PickerTheme = {}) {
    this.state = state;
    this.done = done;
    this.theme = theme;
  }

  handleInput(data: string): void {
    const action = this.state.handleKey(data);
    if (action === "confirm") {
      this.done(this.state.selectedIds);
      return;
    }
    if (action === "cancel") {
      this.done(undefined);
    }
  }

  render(width: number): string[] {
    return this.state.renderLines(width, this.theme);
  }

  invalidate(): void {
    // 无缓存，无需失效
  }
}
