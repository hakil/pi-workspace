/**
 * 子命令参数解析。
 *
 * 同时支持 `--flag=value` 与 `--flag value`。只认 `=` 的写法会让
 * `--repos risk` 变成「flag 值为空 + risk 进了位置参数」，结果静默退回全仓库——
 * 这类静默降级比报错危险得多，所以两条都必须支持。
 */
export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string[]>;
}

export function parseArgs(args: string): ParsedArgs {
  const tokens = args.split(/\s+/).filter((part) => part.length > 0);
  const positional: string[] = [];
  const flags: Record<string, string[]> = {};

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const equal = token.indexOf("=");
    if (equal !== -1) {
      const name = token.slice(2, equal);
      (flags[name] ??= []).push(token.slice(equal + 1));
      continue;
    }
    const name = token.slice(2);
    const next = tokens[index + 1];
    // 后面紧跟的不是另一个 flag，就当本 flag 的值；布尔 flag 没有值
    if (next !== undefined && !next.startsWith("--")) {
      (flags[name] ??= []).push(next);
      index += 1;
    } else {
      (flags[name] ??= []).push("");
    }
  }

  return { positional, flags };
}

/** 取单值 flag；未提供或值为空时返回 undefined。 */
export function firstFlag(flags: Record<string, string[]>, name: string): string | undefined {
  const values = flags[name];
  if (!values) return undefined;
  return values.find((value) => value.length > 0);
}

/** 把逗号分隔的多值 flag 展开成去空的数组。 */
export function listFlag(flags: Record<string, string[]>, ...names: string[]): string[] | undefined {
  const key = names.find((name) => flags[name] !== undefined);
  if (!key) return undefined;
  const values = (flags[key] ?? [])
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  return values.length > 0 ? values : undefined;
}

/** 布尔 flag：出现即 true（`--keep-branches` 与 `--keep-branches=true` 都算）。 */
export function boolFlag(flags: Record<string, string[]>, name: string): boolean {
  const values = flags[name];
  if (!values) return false;
  return values.some((value) => value.length === 0 || value === "true" || value === "1");
}
