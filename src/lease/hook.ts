import { AgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

import { LeaseError, acquireLease, leaseFileFor, readLease, releaseLease } from "./run-lease.ts";

export class PiIncompatibleError extends Error {
  readonly code = "PI_INCOMPATIBLE";
  readonly details: string[];

  constructor(details: string[]) {
    super(
      `Pi 版本不兼容，拒绝加载工作区租约：\n${details.map((line) => `  - ${line}`).join("\n")}\n` +
        `本插件依赖 Pi 1.8.0 的内部方法，升级 Pi 后必须重新运行前置验证。`,
    );
    this.name = "PiIncompatibleError";
    this.details = details;
  }
}

/** 受管工作区的解析结果。返回 null 表示该 session 文件不受本插件管理。 */
export interface ManagedTarget {
  sessionId: string;
  workspaceRoot: string;
}

export interface HookOptions {
  agentDir: string;
  /**
   * 把 sessionFile 映射到受管工作区。实现方应读清单，不要猜测路径。
   * 它会在每次写入前被调用，必须快速且无副作用。
   */
  resolveManaged: (sessionFile: string) => ManagedTarget | null;
  log?: (line: string) => void;
}

export interface HookHandle {
  /** 当前进程已获取的租约：sessionId → token。跨 /reload 保留。 */
  readonly held: Map<string, string>;
}

interface HookState {
  installed: boolean;
  options: HookOptions | null;
  held: Map<string, string>;
  /** 首次自检时记录的原始签名，重装时只比对它，不比对已 patch 的方法。 */
  signatures: Map<string, number>;
}

/**
 * 状态挂在 globalThis 上：/reload 会重新执行模块，模块级变量会被重置，
 * 导致补丁函数指向旧状态、新实例又以为没装过而叠加一层。
 */
const STATE_KEY = Symbol.for("pi-workspace.lease.state");
const PATCH_KEY = Symbol.for("pi-workspace.lease.patched");

function hookState(): HookState {
  const holder = globalThis as unknown as Record<symbol, HookState | undefined>;
  let state = holder[STATE_KEY];
  if (!state) {
    state = { installed: false, options: null, held: new Map(), signatures: new Map() };
    holder[STATE_KEY] = state;
  }
  return state;
}

function methodKey(owner: string, name: string): string {
  return `${owner}.${name}`;
}

/**
 * 自检：缺失或签名不符就抛错，绝不降级。
 * 只在首次安装补丁前执行——之后原型上已是包装函数，参数个数不再代表原始签名。
 */
export function assertCompatible(log?: (line: string) => void): Map<string, number> {
  const problems: string[] = [];
  const signatures = new Map<string, number>();

  const check = (target: unknown, owner: string, name: string, arity: number): void => {
    const proto = (target as { prototype?: Record<string, unknown> } | undefined)?.prototype;
    if (!proto) {
      problems.push(`${owner}.prototype 不存在`);
      return;
    }
    const fn = proto[name];
    if (typeof fn !== "function") {
      problems.push(`${owner}.${name} 不是函数（实际 ${typeof fn}）`);
      return;
    }
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (!descriptor || !descriptor.writable) {
      problems.push(`${owner}.${name} 不可写，无法安装租约检查`);
    }
    if (fn.length !== arity) {
      problems.push(`${owner}.${name} 参数个数由 ${arity} 变为 ${fn.length}`);
    }
    signatures.set(methodKey(owner, name), fn.length);
    log?.(`OK ${owner}.${name}/${fn.length}`);
  };

  check(SessionManager, "SessionManager", "_appendEntry", 1);
  check(SessionManager, "SessionManager", "_rewriteFile", 0);
  check(AgentSessionRuntime, "AgentSessionRuntime", "emitBeforeSwitch", 2);
  check(AgentSessionRuntime, "AgentSessionRuntime", "emitBeforeFork", 2);

  if (problems.length > 0) {
    throw new PiIncompatibleError(problems);
  }
  return signatures;
}

/**
 * 首次命中受管文件时获取租约。
 * 已持有则放行；获取失败抛 LeaseError，此时 _persist 尚未执行，文件零写入。
 */
function ensureLease(sessionFile: unknown, where: string): void {
  const state = hookState();
  const options = state.options;
  if (!options || typeof sessionFile !== "string" || sessionFile.length === 0) {
    return;
  }
  const target = options.resolveManaged(sessionFile);
  if (!target) {
    return;
  }
  if (state.held.has(target.sessionId)) {
    return;
  }
  const file = leaseFileFor(options.agentDir, target.sessionId);
  try {
    const token = acquireLease(file);
    state.held.set(target.sessionId, token);
    options.log?.(`LEASE acquired session=${target.sessionId} where=${where}`);
  } catch (error) {
    if (error instanceof LeaseError) {
      options.log?.(`LEASE blocked session=${target.sessionId} where=${where} code=${error.code}`);
    }
    throw error;
  }
}

function installPatch(proto: Record<string, unknown>, name: string, wrapper: (...args: unknown[]) => unknown): boolean {
  const original = proto[name];
  if (typeof original !== "function") {
    return false;
  }
  const marked = original as unknown as Record<symbol, unknown>;
  if (marked[PATCH_KEY]) {
    // 已安装过（/reload 后重新执行模块），复用旧包装，避免叠加
    return true;
  }
  const patched = function (this: unknown, ...args: unknown[]): unknown {
    return wrapper.call(this, ...args);
  };
  (patched as unknown as Record<symbol, unknown>)[PATCH_KEY] = true;
  proto[name] = patched;
  return true;
}

/**
 * 安装租约检查。/reload 后再次调用只更新 options，不重复包装原型。
 */
export function installLeaseHook(options: HookOptions): HookHandle {
  const state = hookState();

  if (!state.installed) {
    state.signatures = assertCompatible(options.log);
  } else {
    options.log?.("HOOK signatures already verified in this process");
  }

  state.options = options;

  const smProto = (SessionManager as unknown as { prototype: Record<string, unknown> }).prototype;
  const rtProto = (AgentSessionRuntime as unknown as { prototype: Record<string, unknown> })
    .prototype;

  // 只在首次安装时抓原始函数：/reload 后原型上已是包装函数，再抓会拿到它自己。
  const originals = new Map<string, (...args: unknown[]) => unknown>();

  const writeWrapper = (where: string) =>
    function (this: { sessionFile?: string }, ...args: unknown[]): unknown {
      ensureLease(this.sessionFile, where);
      const original = originals.get(where);
      if (!original) {
        throw new Error(`pi-workspace: 缺少原始方法 ${where}`);
      }
      return original.apply(this, args);
    };

  const switchWrapper = function (this: unknown, ...args: unknown[]): unknown {
    const targetFile = args[1];
    try {
      ensureLease(targetFile, "switch");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      hookState().options?.log?.(`SWITCH cancelled target=${String(targetFile)}`);
      return { cancel: true, reason: message };
    }
    const original = originals.get("beforeSwitch");
    if (!original) {
      throw new Error("pi-workspace: 缺少原始方法 beforeSwitch");
    }
    return original.apply(this, args);
  };

  if (!state.installed) {
    const append = smProto._appendEntry;
    const rewrite = smProto._rewriteFile;
    const beforeSwitch = rtProto.emitBeforeSwitch;
    if (typeof append === "function") {
      originals.set("appendEntry", append as (...a: unknown[]) => unknown);
    }
    if (typeof rewrite === "function") {
      originals.set("rewriteFile", rewrite as (...a: unknown[]) => unknown);
    }
    if (typeof beforeSwitch === "function") {
      originals.set("beforeSwitch", beforeSwitch as (...a: unknown[]) => unknown);
    }

    const installed = [
      installPatch(smProto, "_appendEntry", writeWrapper("appendEntry")),
      installPatch(smProto, "_rewriteFile", writeWrapper("rewriteFile")),
      installPatch(rtProto, "emitBeforeSwitch", switchWrapper),
    ];
    if (!installed.every(Boolean)) {
      throw new PiIncompatibleError(["安装租约检查失败：原型方法不可写"]);
    }
    state.installed = true;
    options.log?.("HOOK installed 3/3");
  }

  return { held: state.held };
}

/** 退出时释放本进程持有的全部租约。/reload 不调用它。 */
export function releaseAllLeases(agentDir: string): string[] {
  const state = hookState();
  const released: string[] = [];
  for (const [sessionId, token] of state.held) {
    const file = leaseFileFor(agentDir, sessionId);
    if (releaseLease(file, token)) {
      released.push(sessionId);
    }
    state.held.delete(sessionId);
  }
  return released;
}

export { readLease };
