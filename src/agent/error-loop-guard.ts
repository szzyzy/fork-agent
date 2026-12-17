import type { ToolCall } from "../llm/types.ts";
import type { ToolResult } from "../tools/types.ts";
import { classifyErrorByRules } from "./error-analyzer.ts";

interface ToolErrorCategoryRule {
  category: string;
  pattern: RegExp;
}

/** 复用 error-analyzer 规则后的工具级错误细分表（表驱动，零 if/else 链） */
const TOOL_ERROR_CATEGORY_RULES: ToolErrorCategoryRule[] = [
  { category: "not_found", pattern: /ENOENT|no such file|not found|不存在|找不到/i },
  { category: "permission", pattern: /EACCES|EPERM|permission denied|无权限|被拒绝|denied/i },
  { category: "timeout", pattern: /ETIMEDOUT|timed?\s*out|超时/i },
  { category: "syntax", pattern: /SyntaxError|parse error|JSON.*parse|解析失败|语法错误/i },
  { category: "validation", pattern: /invalid argument|schema|missing required|缺少必填|参数错误/i },
  { category: "process_crashed", pattern: /SIGKILL|SIGSEGV|EPIPE|broken pipe|process.*crash|进程崩溃/i },
  { category: "server_error", pattern: /\b(500|502|503|504)\b|internal server error|bad gateway|service unavailable/i },
];

/**
 * 归一化工具错误类别（优先复用 error-analyzer.ts 规则，再匹配工具级细分表）
 */
export function classifyToolErrorCategory(output: string): string {
  const { diagnosis } = classifyErrorByRules(output);
  if (diagnosis.category !== "runtime") {
    return diagnosis.category;
  }
  for (const rule of TOOL_ERROR_CATEGORY_RULES) {
    if (rule.pattern.test(output)) return rule.category;
  }
  return "tool_error";
}

export interface ErrorLoopHit {
  tool: string;
  category: string;
  count: number;
  fingerprint: string;
  detail: string;
  degradeMessage: string;
}

/**
 * 同参同错指纹追踪器：
 * 记录连续的 `(工具名 + 规范化参数 + 错误类别)` 指纹，
 * 连续达到阈值（默认 2 次）立即触发 `error_loop` 熔断并输出换策略/转人工指引。
 */
export class ErrorLoopTracker {
  private lastFingerprint = "";
  private consecutiveCount = 0;

  constructor(private readonly threshold: number = 2) {}

  observeStep(
    stepOutcomes: Array<{ call: ToolCall; result: ToolResult }>,
    canonicalizeArgs: (raw: string) => string,
  ): ErrorLoopHit | null {
    if (this.threshold <= 0 || stepOutcomes.length === 0) return null;

    for (const { call, result } of stepOutcomes) {
      if (!result.isError) {
        this.lastFingerprint = "";
        this.consecutiveCount = 0;
        continue;
      }
      const category = classifyToolErrorCategory(result.output);
      const fp = `${call.name}::${canonicalizeArgs(call.arguments)}::${category}`;
      if (fp === this.lastFingerprint) {
        this.consecutiveCount++;
      } else {
        this.lastFingerprint = fp;
        this.consecutiveCount = 1;
      }
      if (this.consecutiveCount >= this.threshold) {
        const detail = `连续 ${this.consecutiveCount} 次同参调用 ${call.name} 触发同类错误 (${category})`;
        const degradeMessage = [
          `⚠ [同参同错熔断] ${detail}，已停止自动重试。`,
          `建议下一步：1) 更换策略或调整参数；2) 使用 \`/goal\` 开启带外部校验的多轮推进；3) 人工确认/修复前置条件后继续。`,
        ].join("\n");
        return {
          tool: call.name,
          category,
          count: this.consecutiveCount,
          fingerprint: fp,
          detail,
          degradeMessage,
        };
      }
    }
    return null;
  }
}
