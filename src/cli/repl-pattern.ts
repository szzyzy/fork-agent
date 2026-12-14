import type { PatternRegistry } from "../agent/patterns/registry.ts";
import type { AgentPattern } from "../agent/patterns/types.ts";
import { discoverWorkflows } from "../agent/patterns/workflow.ts";
import { ANSI } from "./turn-runner.ts";

export interface PatternSlashOutcome {
  /** 是否已完成处理（true 表示无需进入后续对话轮次） */
  done: boolean;
  nextActivePatternName?: string;
  oneShotPattern?: AgentPattern;
  oneShotPatternArgs?: string;
  userInputForTurn?: string;
}

/**
 * 处理 `/pattern` 与 `/arch` 斜杠命令（列表展示 / 持久切换 / 单次执行）
 */
export function handleReplPatternCommand(params: {
  rawPatArg: string;
  activePatternName: string;
  patternRegistry: PatternRegistry;
  cwd: string;
}): PatternSlashOutcome {
  const { rawPatArg, activePatternName, patternRegistry, cwd } = params;

  if (!rawPatArg || rawPatArg.toLowerCase() === "list") {
    const allPats = patternRegistry.list();
    console.log(
      `\nAgent 执行范式 (当前: ${ANSI.cyan}${activePatternName}${ANSI.reset}):`,
    );
    for (const p of allPats) {
      const mark =
        p.name === activePatternName ? `${ANSI.green}*${ANSI.reset}` : " ";
      const srcTag = p.source === "plugin" ? " [plugin]" : "";
      console.log(
        `  ${mark} ${ANSI.magenta}${p.icon}${ANSI.reset} ${ANSI.cyan}${p.name.padEnd(14)}${ANSI.reset} ${p.description}${ANSI.dim}${srcTag}${ANSI.reset}`,
      );
    }
    const wfs = discoverWorkflows(cwd);
    if (wfs.length > 0) {
      console.log(`\n已发现确定性工作流 (用法: /pattern workflow <名称> [参数]):`);
      for (const w of wfs) {
        console.log(
          `    ${ANSI.magenta}⇢${ANSI.reset} ${ANSI.cyan}${w.name.padEnd(14)}${ANSI.reset} ${w.description} ${ANSI.dim}(${w.steps.length} 节点 · ${w.source})${ANSI.reset}`,
        );
      }
    }
    console.log(
      `\n${ANSI.dim}用法: /pattern <名称> 持久切换 · /pattern <名称> <任务> 单次运行${ANSI.reset}\n`,
    );
    return { done: true };
  }

  const spIdx = rawPatArg.indexOf(" ");
  const targetPatName = (
    spIdx === -1 ? rawPatArg : rawPatArg.slice(0, spIdx)
  ).toLowerCase();
  const trailingTask = spIdx === -1 ? "" : rawPatArg.slice(spIdx + 1).trim();
  const foundPat = patternRegistry.get(targetPatName);
  if (!foundPat) {
    console.log(
      `${ANSI.yellow}未找到执行范式 "${targetPatName}"，可用: ${patternRegistry
        .list()
        .map((p) => p.name)
        .join(" | ")}${ANSI.reset}\n`,
    );
    return { done: true };
  }

  if (!trailingTask) {
    console.log(
      `${ANSI.green}${foundPat.icon} 已切换执行范式为 [${foundPat.label}] (${foundPat.name})${ANSI.reset} ${ANSI.dim}— ${foundPat.description}（仅本会话生效）${ANSI.reset}\n`,
    );
    return { done: true, nextActivePatternName: foundPat.name };
  }

  let oneShotPatternArgs: string | undefined;
  let userInputForTurn = trailingTask;
  if (foundPat.name === "workflow") {
    oneShotPatternArgs = trailingTask;
  } else if (foundPat.name === "reflexion") {
    const optMatch = trailingTask.match(
      /^((?:--(?:max-iters|threshold)\s+\d+\s*)+)([\s\S]*)$/,
    );
    if (optMatch) {
      oneShotPatternArgs = optMatch[1]!.trim();
      userInputForTurn = optMatch[2]!.trim() || trailingTask;
    }
  }

  console.log(
    `${ANSI.dim}${foundPat.icon} [单次范式执行: ${foundPat.label}]${ANSI.reset}`,
  );
  return {
    done: false,
    oneShotPattern: foundPat,
    oneShotPatternArgs,
    userInputForTurn,
  };
}
