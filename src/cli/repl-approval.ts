import { stdin as input, stdout as output } from "node:process";
import type {
  ApprovalDecision,
  ApprovalPromptContext,
  DeniedOverrideDecision,
} from "../agent/permission.ts";
import type { BottomDock } from "./bottom-dock.ts";
import { renderToolDiffPreview } from "./diff-render.ts";
import type { AiActivityInfo } from "./status-bar.ts";
import { ANSI, formatToolArgsPreview } from "./turn-runner.ts";

export interface ToolApprovalCallbacks {
  getActivity: () => AiActivityInfo | null;
  setActivity: (next: AiActivityInfo | null) => void;
  getBottomDock: () => BottomDock | null;
  getCwd?: () => string;
}

function readSingleDecisionKey(): Promise<string> {
  return new Promise<string>((resolve) => {
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    const onKey = (chunk: Buffer | string) => {
      const raw = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      input.off("data", onKey);
      if (!wasRaw) input.setRawMode(false);
      input.pause();
      if (raw === "\x03" || raw === "\x1b") {
        resolve("q");
        return;
      }
      resolve(raw.trim().toLowerCase());
    };
    input.on("data", onKey);
  });
}

function withApprovalActivity<T>(
  cb: ToolApprovalCallbacks,
  label: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prevActivity = cb.getActivity();
  cb.setActivity({
    label,
    startedAt: prevActivity?.startedAt ?? performance.now(),
    showAbortHint: false,
  });
  cb.getBottomDock()?.refresh();
  return fn().finally(() => {
    cb.setActivity(prevActivity);
    cb.getBottomDock()?.refresh();
  });
}

/**
 * 创建交互式工具执行审批提示函数（/mode ask 时使用；支持 同意/本会话放行/跳过/结束本轮）
 */
export function createToolApprovalPrompter(
  cb: ToolApprovalCallbacks,
): (
  call: { name: string; arguments: string },
  ctx?: ApprovalPromptContext,
) => Promise<ApprovalDecision> {
  return (call) => {
    if (!input.isTTY) return Promise.resolve("allow_once");
    return withApprovalActivity(cb, `等待审批 [${call.name}]`, async () => {
      const diffPreview = renderToolDiffPreview(call.name, call.arguments, {
        cwd: cb.getCwd?.(),
        maxLines: 24,
      });
      if (diffPreview) {
        output.write(`\n${diffPreview}\n`);
        output.write(
          `${ANSI.yellow}🛡 [审批] 允许执行 [${call.name}] 应用上述变更 ?${ANSI.reset} ` +
            `${ANSI.dim}(y 同意一次 / a 本会话放行 / s 跳过 / q 结束本轮)${ANSI.reset} `,
        );
      } else {
        const preview = formatToolArgsPreview(call.arguments);
        output.write(
          `\n${ANSI.yellow}🛡 [审批] 允许执行 [${call.name}] ${preview} ?${ANSI.reset} ` +
            `${ANSI.dim}(y 同意一次 / a 本会话放行 / s 跳过 / q 结束本轮)${ANSI.reset} `,
        );
      }

      const key = await readSingleDecisionKey();
      const decisionMap: Record<string, () => ApprovalDecision> = {
        a: () => {
          output.write(`${ANSI.green}→ 本会话自动放行 ${call.name}${ANSI.reset}\n`);
          return "allow_session";
        },
        y: () => {
          output.write(`${ANSI.green}→ 同意放行一次${ANSI.reset}\n`);
          return "allow_once";
        },
        "": () => {
          output.write(`${ANSI.green}→ 同意放行一次${ANSI.reset}\n`);
          return "allow_once";
        },
        q: () => {
          output.write(`${ANSI.red}→ 结束本轮执行${ANSI.reset}\n`);
          return "abort";
        },
        e: () => {
          output.write(`${ANSI.red}→ 结束本轮执行${ANSI.reset}\n`);
          return "abort";
        },
      };
      const handler = decisionMap[key];
      if (handler) return handler();
      output.write(`${ANSI.yellow}→ 已跳过此操作${ANSI.reset}\n`);
      return "skip";
    });
  };
}

/**
 * 创建权限拦截（deny 规则命中）后的人工判定弹窗：
 * 由用户决定：同意放行一次 / 跳过此操作 / 结束本轮执行。
 * 非 TTY 环境下保持安全兜底，自动返回 "skip"（不放行）。
 */
export function createDeniedOverridePrompter(
  cb: ToolApprovalCallbacks,
): (
  call: { name: string; arguments: string },
  ctx: ApprovalPromptContext,
) => Promise<DeniedOverrideDecision> {
  return (call, ctx) => {
    if (!input.isTTY) return Promise.resolve("skip");
    return withApprovalActivity(cb, `权限拦截判定 [${call.name}]`, async () => {
      const ruleTag = ctx.matchedRule ? ` (${ctx.matchedRule})` : "";
      const scopeTag =
        ctx.pathRelation === "outside_project" ? " [项目外路径]" : "";
      output.write(
        `\n${ANSI.red}⛔ [权限拦截] 工具 [${call.name}] 命中拒绝规则${ruleTag}${scopeTag}${ANSI.reset}\n`,
      );
      const diffPreview = renderToolDiffPreview(call.name, call.arguments, {
        cwd: cb.getCwd?.(),
        maxLines: 20,
      });
      if (diffPreview) {
        output.write(`${diffPreview}\n`);
      } else {
        const preview = formatToolArgsPreview(call.arguments);
        output.write(`  ${ANSI.dim}参数: ${preview}${ANSI.reset}\n`);
      }
      output.write(
        `${ANSI.yellow}请人工判定:${ANSI.reset} ` +
          `${ANSI.dim}(y 同意放行一次 / s 跳过此操作 / q 结束本轮)${ANSI.reset} `,
      );

      const key = await readSingleDecisionKey();
      const decisionMap: Record<string, () => DeniedOverrideDecision> = {
        y: () => {
          output.write(`${ANSI.green}→ 人工覆盖：同意放行一次${ANSI.reset}\n`);
          return "allow_once";
        },
        q: () => {
          output.write(`${ANSI.red}→ 结束本轮执行${ANSI.reset}\n`);
          return "abort";
        },
        e: () => {
          output.write(`${ANSI.red}→ 结束本轮执行${ANSI.reset}\n`);
          return "abort";
        },
      };
      const handler = decisionMap[key];
      if (handler) return handler();
      output.write(`${ANSI.yellow}→ 保持拦截并跳过此操作${ANSI.reset}\n`);
      return "skip";
    });
  };
}

/**
 * `@file` / `@dir/` 预装载命中 deny 规则时的人工判定弹窗：
 * 同意本次装载 / 跳过该文件 / 结束取消本轮发送。
 */
export async function promptAtRefOverride(
  displayPath: string,
  matchedRule?: string,
): Promise<DeniedOverrideDecision> {
  if (!input.isTTY) return "skip";
  const ruleTag = matchedRule ? ` (${matchedRule})` : "";
  output.write(
    `${ANSI.red}⛔ [权限拦截] @${displayPath} 命中拒绝规则${ruleTag}${ANSI.reset}\n` +
      `${ANSI.yellow}请人工判定:${ANSI.reset} ` +
      `${ANSI.dim}(y 同意装载本次 / s 跳过该引用 / q 结束取消发送)${ANSI.reset} `,
  );
  const key = await readSingleDecisionKey();
  if (key === "y") {
    output.write(`${ANSI.green}→ 同意本次装载 @${displayPath}${ANSI.reset}\n`);
    return "allow_once";
  }
  if (key === "q" || key === "e") {
    output.write(`${ANSI.red}→ 已取消本轮发送${ANSI.reset}\n`);
    return "abort";
  }
  output.write(`${ANSI.yellow}→ 已跳过 @${displayPath}${ANSI.reset}\n`);
  return "skip";
}
