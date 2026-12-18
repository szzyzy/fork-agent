import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { getProjectDataDir } from "../paths.ts";

const DEFAULT_MAX_HISTORY = 200;

interface HistoryRecord {
  ts: number;
  text: string;
}

/**
 * 获取当前项目/目录专属的输入历史文件路径（JSONL 格式，每条记录支持包含多行 \n）
 */
export function getInputHistoryPath(cwd: string): string {
  return getProjectDataDir(cwd, "input-history.jsonl");
}

/**
 * 加载当前项目/目录的持久化输入历史（按整条提交返回，保留多行内容）
 */
export function loadInputHistory(
  cwd: string,
  maxItems: number = DEFAULT_MAX_HISTORY,
): string[] {
  const filePath = getInputHistoryPath(cwd);
  if (!existsSync(filePath)) return [];

  try {
    const raw = readFileSync(filePath, "utf-8");
    const items: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Partial<HistoryRecord>;
        if (typeof parsed.text === "string" && parsed.text.trim() !== "") {
          if (items[items.length - 1] !== parsed.text) {
            items.push(parsed.text);
          }
        }
      } catch {
        // 跳过损坏行
      }
    }
    return items.length > maxItems ? items.slice(-maxItems) : items;
  } catch {
    return [];
  }
}

/**
 * 将一条完整输入（单行或多行）持久化追加到当前项目历史，连续重复项自动去重
 */
export function appendInputHistory(
  cwd: string,
  text: string,
  historyInMemory: string[],
  maxItems: number = DEFAULT_MAX_HISTORY,
): void {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return;

  // 连续重复不重复写入
  if (historyInMemory[historyInMemory.length - 1] === normalized) {
    return;
  }

  historyInMemory.push(normalized);
  if (historyInMemory.length > maxItems) {
    historyInMemory.splice(0, historyInMemory.length - maxItems);
  }

  const filePath = getInputHistoryPath(cwd);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const record: HistoryRecord = { ts: Date.now(), text: normalized };
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf-8");

    // 文件过大时顺手裁剪到最近 maxItems 条，防止无限膨胀
    const raw = readFileSync(filePath, "utf-8");
    const lineCount = raw.split(/\r?\n/).filter(Boolean).length;
    if (lineCount > maxItems * 2) {
      const compact = historyInMemory
        .map((item) => JSON.stringify({ ts: Date.now(), text: item }))
        .join("\n");
      writeFileSync(filePath, `${compact}\n`, "utf-8");
    }
  } catch {
    // 磁盘写入失败不影响正常对话
  }
}
