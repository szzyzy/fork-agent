import { stdin as input, stdout as output } from "node:process";
import type { ApprovalDecision } from "../agent/permission.ts";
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

/**
 * 创建交互式工具执行审批提示函数（/mode ask 时使用；非 TTY 默认放行一次）
 */
export function createToolApprovalPrompter(
  cb: ToolApprovalCallbacks,
): (call: { name: string; arguments: string }) => Promise<ApprovalDecision> {
  return (call) => {
    if (!input.isTTY) return Promise.resolve("allow_once");
    const prevActivity = cb.getActivity();
    cb.setActivity({
      label: `等待审批 [${call.name}]`,
      startedAt: prevActivity?.startedAt ?? performance.now(),
      showAbortHint: false,
    });
    cb.getBottomDock()?.refresh();
    const diffPreview = renderToolDiffPreview(call.name, call.arguments, {
      cwd: cb.getCwd?.(),
      maxLines: 24,
    });
    if (diffPreview) {
      output.write(`\n${diffPreview}\n`);
      output.write(
        `${ANSI.yellow}🛡 [审批] 允许执行 [${call.name}] 应用上述变更 ?${ANSI.reset} ${ANSI.dim}(y 放行一次 / a 本会话放行 / n 拒绝)${ANSI.reset} `,
      );
    } else {
      const preview = formatToolArgsPreview(call.arguments);
      output.write(
        `\n${ANSI.yellow}🛡 [审批] 允许执行 [${call.name}] ${preview} ?${ANSI.reset} ${ANSI.dim}(y 放行一次 / a 本会话放行 / n 拒绝)${ANSI.reset} `,
      );
    }
    return new Promise<ApprovalDecision>((resolve) => {
      const wasRaw = input.isRaw;
      input.setRawMode(true);
      input.resume();
      const onKey = (chunk: Buffer | string) => {
        const key = (typeof chunk === "string" ? chunk : chunk.toString("utf-8"))
          .trim()
          .toLowerCase();
        input.off("data", onKey);
        if (!wasRaw) input.setRawMode(false);
        input.pause();
        cb.setActivity(prevActivity);
        cb.getBottomDock()?.refresh();
        if (key === "a") {
          output.write(`${ANSI.green}→ 本会话自动放行 ${call.name}${ANSI.reset}\n`);
          resolve("allow_session");
        } else if (key === "y" || key === "") {
          output.write(`${ANSI.green}→ 放行一次${ANSI.reset}\n`);
          resolve("allow_once");
        } else {
          output.write(`${ANSI.red}→ 已拒绝${ANSI.reset}\n`);
          resolve("deny");
        }
      };
      input.on("data", onKey);
    });
  };
}
