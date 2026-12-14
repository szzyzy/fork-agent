import { runAgentLoop } from "../loop.ts";
import type { AgentPattern, PatternEvent, PatternRunContext } from "./types.ts";

/**
 * ReAct（Reason + Act）默认执行范式：
 * 直接复用底层零依赖 runAgentLoop（思考 → 工具调用 → 观察 → 循环），保持 100% 零回归。
 */
export const reactPattern: AgentPattern = {
  name: "react",
  label: "ReAct",
  icon: "↯",
  description: "默认边想边做循环（Reason → Tool → Observe），适合通用交互与快速探索",
  source: "builtin",
  async *run(ctx: PatternRunContext): AsyncGenerator<PatternEvent> {
    yield* runAgentLoop(ctx);
  },
};
