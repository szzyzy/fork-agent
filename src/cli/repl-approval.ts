import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline";
import {
  CEREBELLUM_TASKS,
  type CerebellumHub,
  type SafetyExplainInput,
  type SafetyExplainOutput,
} from "../agent/cerebellum/index.ts";
import {
  buildScopedRuleFromInput,
  type ApprovalDecision,
  type ApprovalPromptContext,
  type DeniedOverrideDecision,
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
  getCerebellum?: () => CerebellumHub | undefined;
}

async function maybeRenderSafetySummary(
  cb: ToolApprovalCallbacks,
  call: { name: string; arguments: string },
  matchedRule?: string,
): Promise<void> {
  const hub = cb.getCerebellum?.();
  if (!hub || !hub.hasTask(CEREBELLUM_TASKS.SAFETY_EXPLAIN)) return;
  const res = await hub.run<SafetyExplainInput, SafetyExplainOutput>(
    CEREBELLUM_TASKS.SAFETY_EXPLAIN,
    { toolName: call.name, rawArgs: call.arguments, matchedRule },
  );
  if (!res.ok || !res.value?.summary) return;
  const color = res.value.riskLevel === "high" ? ANSI.red : ANSI.cyan;
  output.write(`  ${color}● 影响摘要:${ANSI.reset} ${res.value.summary}\n`);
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

/**
 * 打开可编辑单行输入框并预填当前路径/命令，用户可直接退格删改（如把 xxx/xx1 改为 xxx）后按 Enter 确认
 */
function promptEditableScope(
  toolName: string,
  defaultScope: string,
): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const rl = createInterface({
      input,
      output,
      terminal: true,
    });
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      rl.close();
      input.pause();
      resolve(val);
    };
    rl.on("SIGINT", () => {
      output.write("\n");
      finish(null);
    });
    rl.question(
      `${ANSI.cyan}✎ 编辑同意放行的范围 [${toolName}]（如改 xxx/xx1 为 xxx，留空取消）: ${ANSI.reset}`,
      (answer) => {
        const trimmed = answer.trim();
        finish(trimmed || null);
      },
    );
    if (defaultScope) {
      rl.write(defaultScope);
    }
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

function formatKeyCaps(items: Array<{ key: string; label: string; color?: string }>): string {
  return items
    .map(
      (it) =>
        `${it.color ?? ANSI.cyan}${ANSI.bold}[${it.key}]${ANSI.reset} ${ANSI.dim}${it.label}${ANSI.reset}`,
    )
    .join("  ");
}

/**
 * 创建交互式工具执行审批提示函数（/mode ask 时使用；支持 同意/自定义范围放行/本会话放行/跳过/结束本轮）
 */
export function createToolApprovalPrompter(
  cb: ToolApprovalCallbacks,
): (
  call: { name: string; arguments: string },
  ctx?: ApprovalPromptContext,
) => Promise<ApprovalDecision> {
  return (call, ctx) => {
    if (!input.isTTY) return Promise.resolve("allow_once");
    return withApprovalActivity(cb, `等待审批 [${call.name}]`, async () => {
      if (ctx?.guardTriggered && ctx.reason) {
        output.write(
          `\n  ${ANSI.cyan}┃ 🛡 ${ctx.reason}${ANSI.reset}\n`,
        );
      }
      const diffPreview = renderToolDiffPreview(call.name, call.arguments, {
        cwd: cb.getCwd?.(),
        maxLines: 24,
      });
      const actions = formatKeyCaps([
        { key: "Y", label: "同意一次", color: ANSI.green },
        { key: "P", label: "改范围放行", color: ANSI.cyan },
        { key: "A", label: "本会话放行", color: ANSI.yellow },
        { key: "S", label: "跳过" },
        { key: "Q", label: "结束本轮", color: ANSI.red },
      ]);
      if (diffPreview) {
        output.write(`\n${diffPreview}\n`);
        await maybeRenderSafetySummary(cb, call, ctx?.matchedRule);
        output.write(
          `  ${ANSI.yellow}┃ 🛡 审批 · ${ANSI.bold}${call.name}${ANSI.reset} ${ANSI.dim}应用上述变更？${ANSI.reset}\n` +
            `  ${ANSI.yellow}┃${ANSI.reset} ${actions} `,
        );
      } else {
        const preview = formatToolArgsPreview(call.arguments, call.name);
        output.write(
          `\n  ${ANSI.yellow}┃ 🛡 审批 · ${ANSI.bold}${call.name}${ANSI.reset} ${ANSI.dim}${preview}${ANSI.reset}\n`,
        );
        await maybeRenderSafetySummary(cb, call, ctx?.matchedRule);
        output.write(`  ${ANSI.yellow}┃${ANSI.reset} ${actions} `);
      }

      const key = await readSingleDecisionKey();
      if (key === "p" || key === "m") {
        output.write("\n");
        const edited = await promptEditableScope(
          call.name,
          ctx?.normalizedTarget ?? "",
        );
        if (!edited) {
          output.write(`${ANSI.yellow}→ 已取消范围编辑，跳过此操作${ANSI.reset}\n`);
          return "skip";
        }
        const rule = buildScopedRuleFromInput(call.name, edited, cb.getCwd?.());
        output.write(`${ANSI.green}→ 已同意并放行范围: ${rule}${ANSI.reset}\n`);
        return { action: "allow_scope", rule };
      }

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
 * 由用户决定：同意放行一次 / 修改同意路径范围（本会话覆盖放行）/ 跳过此操作 / 结束本轮执行。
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
        `\n  ${ANSI.red}┃ ⛔ 权限拦截 · ${ANSI.bold}${call.name}${ANSI.reset}${ANSI.dim}${ruleTag}${scopeTag}${ANSI.reset}\n`,
      );
      const diffPreview = renderToolDiffPreview(call.name, call.arguments, {
        cwd: cb.getCwd?.(),
        maxLines: 20,
      });
      if (diffPreview) {
        output.write(`${diffPreview}\n`);
      } else {
        const preview = formatToolArgsPreview(call.arguments, call.name);
        output.write(`  ${ANSI.red}┃${ANSI.reset} ${ANSI.dim}目标: ${preview}${ANSI.reset}\n`);
      }
      await maybeRenderSafetySummary(cb, call, ctx.matchedRule);
      const denyActions = formatKeyCaps([
        { key: "Y", label: "同意一次", color: ANSI.green },
        { key: "P", label: "改范围放行", color: ANSI.cyan },
        { key: "S", label: "跳过" },
        { key: "Q", label: "结束本轮", color: ANSI.red },
      ]);
      output.write(`  ${ANSI.red}┃${ANSI.reset} ${denyActions} `);

      const key = await readSingleDecisionKey();
      if (key === "p" || key === "m") {
        output.write("\n");
        const edited = await promptEditableScope(
          call.name,
          ctx.normalizedTarget ?? "",
        );
        if (!edited) {
          output.write(`${ANSI.yellow}→ 已取消范围编辑，保持拦截并跳过${ANSI.reset}\n`);
          return "skip";
        }
        const rule = buildScopedRuleFromInput(call.name, edited, cb.getCwd?.());
        output.write(
          `${ANSI.green}→ 人工覆盖：本会话放行范围 ${rule}${ANSI.reset}\n`,
        );
        return { action: "allow_scope", rule };
      }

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
 * 同意本次装载 / 修改同意路径范围（本会话覆盖放行）/ 跳过该文件 / 结束取消本轮发送。
 */
export async function promptAtRefOverride(
  displayPath: string,
  matchedRule?: string,
  cwd?: string,
): Promise<DeniedOverrideDecision> {
  if (!input.isTTY) return "skip";
  const ruleTag = matchedRule ? ` (${matchedRule})` : "";
  const refActions = formatKeyCaps([
    { key: "Y", label: "同意本次", color: ANSI.green },
    { key: "P", label: "改范围放行", color: ANSI.cyan },
    { key: "S", label: "跳过" },
    { key: "Q", label: "取消发送", color: ANSI.red },
  ]);
  output.write(
    `  ${ANSI.red}┃ ⛔ 权限拦截 · @${displayPath}${ANSI.reset}${ANSI.dim}${ruleTag}${ANSI.reset}\n` +
      `  ${ANSI.red}┃${ANSI.reset} ${refActions} `,
  );
  const key = await readSingleDecisionKey();
  if (key === "p" || key === "m") {
    output.write("\n");
    const edited = await promptEditableScope("read", displayPath);
    if (!edited) {
      output.write(`${ANSI.yellow}→ 已取消范围编辑，跳过 @${displayPath}${ANSI.reset}\n`);
      return "skip";
    }
    const rule = buildScopedRuleFromInput("read", edited, cwd);
    output.write(`${ANSI.green}→ 人工覆盖：本会话放行读取范围 ${rule}${ANSI.reset}\n`);
    return { action: "allow_scope", rule };
  }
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
