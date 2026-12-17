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
 * 判定单次工具调用是否具备无副作用只读语义：
 * - 工具本身显式声明 `readOnly: true`（如 read / grep / glob / lsp_*）；
 * - 或 `bash` 工具且其命令通过 `isReadOnlyBashCommand` 白名单无副作用校验。
 */
export function isToolCallReadOnly(
  call: ToolCall,
  tools: ToolRegistry,
): boolean {
  const tool = tools.get(call.name);
  if (tool?.readOnly) return true;
  if (call.name === "bash") {
    const parsed = tryParseToolArgsObject(call.arguments);
    if (parsed?.background === true) return false;
    return Boolean(
      parsed &&
        typeof parsed.command === "string" &&
        isReadOnlyBashCommand(parsed.command),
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
