import type { ToolCall } from "../llm/types.ts";
import { tryParseToolArgsObject, type ToolRegistry } from "../tools/types.ts";
import { isReadOnlyBashCommand } from "./permission.ts";

export interface ToolCallWave {
  readOnly: boolean;
  /** true 表示波次内所有调用虽含写操作但文件路径互不相交，可安全并发执行 */
  parallelSafe?: boolean;
  calls: ToolCall[];
}

const FILE_SCOPED_TOOLS = new Set(["read", "write", "edit", "batch_read"]);

function normalizeWavePath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "");
}

function extractCallFilePaths(call: ToolCall): Set<string> | null {
  if (!FILE_SCOPED_TOOLS.has(call.name)) return null;
  const parsed = tryParseToolArgsObject(call.arguments);
  if (!parsed) return null;
  const out = new Set<string>();
  const single =
    typeof parsed.path === "string"
      ? parsed.path
      : typeof parsed.file_path === "string"
        ? parsed.file_path
        : "";
  if (single.trim()) {
    out.add(normalizeWavePath(single));
  }
  if (Array.isArray(parsed.paths)) {
    for (const item of parsed.paths) {
      if (typeof item === "string" && item.trim()) out.add(normalizeWavePath(item));
    }
  }
  if (Array.isArray(parsed.files)) {
    for (const item of parsed.files) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { path?: unknown }).path === "string"
      ) {
        const fp = (item as { path: string }).path;
        if (fp.trim()) out.add(normalizeWavePath(fp));
      }
    }
  }
  return out.size > 0 ? out : null;
}

function hasPathOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const p of a) {
    if (b.has(p)) return true;
  }
  return false;
}

/**
 * 判定复合只读 bash 命令（如 `bun --version && node -v; ls -la`）：
 * 按引号外 `&&` / `;` 拆分子命令，仅当每一段都通过 `isReadOnlyBashCommand` 白名单校验时才允许并行调度。
 */
function isCompoundReadOnlyBashForWave(command: string): boolean {
  if (isReadOnlyBashCommand(command)) return true;
  if (/[\r\n`|<>]/.test(command)) return false;
  const parts: string[] = [];
  let quote: '"' | "'" | null = null;
  let start = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "&" && command[i + 1] === "&") {
      parts.push(command.slice(start, i).trim());
      i++;
      start = i + 1;
      continue;
    }
    if (ch === ";") {
      parts.push(command.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(command.slice(start).trim());
  const nonEmpty = parts.filter(Boolean);
  return nonEmpty.length > 1 && nonEmpty.every((seg) => isReadOnlyBashCommand(seg));
}

/**
 * 判定单次工具调用是否具备无副作用只读语义：
 * - 工具本身显式声明 `readOnly: true`（如 read / grep / glob / lsp_* / 只读 MCP）；
 * - `bash_job` 的 `status` / `list` 查询动作；
 * - 或 `bash` 工具且其（单个或 `&&`/`;` 复合）命令均通过 `isReadOnlyBashCommand` 白名单校验。
 */
export function isToolCallReadOnly(
  call: ToolCall,
  tools: ToolRegistry,
): boolean {
  const tool = tools.get(call.name);
  if (tool?.readOnly) return true;
  if (call.name === "bash_job") {
    const parsed = tryParseToolArgsObject(call.arguments);
    const action = typeof parsed?.action === "string" ? parsed.action.toLowerCase() : "list";
    return action === "status" || action === "list";
  }
  if (call.name === "bash") {
    const parsed = tryParseToolArgsObject(call.arguments);
    if (parsed?.background === true) return false;
    return Boolean(
      parsed &&
        typeof parsed.command === "string" &&
        isCompoundReadOnlyBashForWave(parsed.command),
    );
  }
  return false;
}

/**
 * 路径感知波次屏障调度切分（Path-Aware Wave-Barrier Partitioning）
 */
export function partitionToolCallWaves(
  calls: ToolCall[],
  tools: ToolRegistry,
): ToolCallWave[] {
  const waves: Array<{
    wave: ToolCallWave;
    scopedPaths: Set<string> | null;
    hasWrite: boolean;
  }> = [];

  for (const call of calls) {
    const ro = isToolCallReadOnly(call, tools);
    const callPaths = extractCallFilePaths(call);
    const prev = waves[waves.length - 1];

    if (ro && prev && prev.wave.readOnly && !prev.hasWrite) {
      prev.wave.calls.push(call);
      if (prev.scopedPaths && callPaths) {
        for (const p of callPaths) prev.scopedPaths.add(p);
      } else {
        prev.scopedPaths = null;
      }
      continue;
    }

    if (
      prev &&
      prev.scopedPaths !== null &&
      callPaths !== null &&
      !hasPathOverlap(prev.scopedPaths, callPaths)
    ) {
      prev.wave.calls.push(call);
      prev.wave.readOnly = prev.wave.readOnly && ro;
      prev.wave.parallelSafe = true;
      prev.hasWrite = prev.hasWrite || !ro;
      for (const p of callPaths) prev.scopedPaths.add(p);
      continue;
    }

    waves.push({
      wave: {
        readOnly: ro,
        ...(ro ? { parallelSafe: true } : {}),
        calls: [call],
      },
      scopedPaths: callPaths ? new Set(callPaths) : null,
      hasWrite: !ro,
    });
  }

  return waves.map((w) => w.wave);
}

export async function runWithBoundedConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length <= 1 || concurrency <= 1) {
    const serial: R[] = [];
    for (const item of items) {
      serial.push(await worker(item));
    }
    return serial;
  }
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const laneCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: laneCount }, async () => {
      while (nextIdx < items.length) {
        const cur = nextIdx++;
        results[cur] = await worker(items[cur]!);
      }
    }),
  );
  return results;
}

/**
 * 带实时事件流的并发波次执行器：
 * 并发运行波次内全部工具，同时实时向外 yield `tool_progress` / `tool_retry` 事件（不阻塞等待整波结束）。
 */
export async function* runWaveWithLiveEvents<T, R, E>(
  items: T[],
  concurrency: number,
  worker: (item: T, emit: (ev: E) => void) => Promise<R>,
): AsyncGenerator<E, R[]> {
  const queue: E[] = [];
  let wake: (() => void) | null = null;
  let finished = false;
  let runError: unknown = null;
  let results: R[] = [];

  const push = (ev: E) => {
    queue.push(ev);
    if (wake) {
      const fn = wake;
      wake = null;
      fn();
    }
  };

  const task = runWithBoundedConcurrency(items, concurrency, (item) =>
    worker(item, push),
  )
    .then((res) => {
      results = res;
    })
    .catch((err) => {
      runError = err;
    })
    .finally(() => {
      finished = true;
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    });

  while (!finished || queue.length > 0) {
    if (queue.length > 0) {
      yield queue.shift()!;
      continue;
    }
    await new Promise<void>((resolve) => {
      wake = resolve;
    });
  }

  await task;
  if (runError) throw runError;
  return results;
}
