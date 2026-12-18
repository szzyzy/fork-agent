import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FastModelHealthSnapshot } from "../llm/health.ts";
import { clipByTerminalWidth, terminalWidth } from "./prompt-input.ts";
import { getActiveTheme } from "./theme.ts";

export const AI_SPINNER_FRAMES = [
  "⠋",
  "⠙",
  "⠹",
  "⠸",
  "⠼",
  "⠴",
  "⠦",
  "⠧",
  "⠇",
  "⠏",
] as const;

export interface AiActivityInfo {
  /** 当前阶段文案，如 "思考中" / "深度思考中" / "生成回复中" / "执行工具 [bash]" */
  label: string;
  /** 本轮开始时间（performance.now()） */
  startedAt: number;
  /** 可选显式耗时毫秒数（优先于 performance.now() - startedAt，便于测试确定性断言） */
  elapsedMs?: number;
  /** 当前动画帧索引 */
  frameIndex?: number;
  /** 是否展示 Ctrl+C 中断提示（默认 true） */
  showAbortHint?: boolean;
}

export interface StatusBarTokenUsage {
  /** 最后一次 LLM 请求的输入 Token */
  lastPromptTokens: number;
  /** 最后一次 LLM 请求的输出 Token */
  lastCompletionTokens: number;
  /** 当前会话累计输入 Token */
  totalPromptTokens: number;
  /** 当前会话累计输出 Token */
  totalCompletionTokens: number;
}

export interface StatusBarInfo {
  model: string;
  fastModel?: string;
  contextUsedTokens: number;
  contextMaxTokens: number;
  compactThreshold?: number;
  /** 当前会话 Token 用量（紧跟上下文之后展示：最后一次 输入>输出 | 总:输入>输出） */
  tokenUsage?: StatusBarTokenUsage;
  gitBranch?: string | null;
  promptName?: string;
  themeName?: string;
  activeSkillCount?: number;
  runningSubagents?: number;
  debugMode?: boolean;
  permissionMode?: "auto" | "plan" | "ask";
  /** 用户显式锁定的思考级别（非 auto 时在底栏醒目展示，支持各模型真实档位如 low/high/max/xhigh） */
  reasoningEffort?: string;
  /** 当前激活的 Agent 执行范式（非 react 时高亮展示，如 "☑ Plan-Execute"） */
  patternBadge?: string;
  /** 当前活跃的任务清单进度胶囊（如 "[3/5] ◐ 修复协议合并"） */
  activeTaskBadge?: string;
  /** AI 正在执行时的实时过程状态（非空时以最高优先级融合在状态栏最左侧） */
  aiActivity?: AiActivityInfo | null;
  /** 小脑模型健康状态（仅在确认故障时于底栏醒目展示，健康态零噪声） */
  fastModelHealth?: FastModelHealthSnapshot | null;
}

/**
 * 零子进程极速读取当前目录所属 Git 分支名（直接读 .git/HEAD，耗时 <0.1ms，兼容 git worktree）
 */
export function readGitBranchFast(cwd: string): string | null {
  let dir = resolve(cwd);
  for (let depth = 0; depth < 20; depth++) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit;
        const st = statSync(dotGit);
        if (st.isFile()) {
          // git worktree / submodule: .git 文件内容为 "gitdir: /path/to/..."
          const content = readFileSync(dotGit, "utf-8").trim();
          const m = content.match(/^gitdir:\s*(.+)$/i);
          if (m) {
            gitDir = resolve(dir, m[1]!.trim());
          }
        }
        const headFile = join(gitDir, "HEAD");
        if (!existsSync(headFile)) return null;
        const head = readFileSync(headFile, "utf-8").trim();
        if (head.startsWith("ref: refs/heads/")) {
          return head.slice("ref: refs/heads/".length);
        }
        if (head.startsWith("ref: ")) {
          return head.slice(5);
        }
        // detached HEAD: 返回前 7 位短 commit hash
        return head.slice(0, 7) || null;
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * 紧凑格式化 Token 数量（如 850 -> "850", 3502 -> "3.5k", 64000 -> "64k", 128000 -> "128k"）
 */
export function formatTokenCompact(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    if (m >= 100) return `${Math.round(m)}M`;
    return m % 1 === 0 ? `${m.toFixed(0)}M` : `${m.toFixed(1)}M`;
  }
  const k = tokens / 1000;
  if (k >= 100) return `${Math.round(k)}k`;
  return k % 1 === 0 ? `${k.toFixed(0)}k` : `${k.toFixed(1)}k`;
}

function makeMiniBar(ratio: number, width = 8, filledColor = "", trackColor = ""): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  const empty = width - filled;
  return `${filledColor}${"━".repeat(filled)}${trackColor}${"─".repeat(empty)}`;
}

/**
 * 渲染 Pi/OMP 风格的主题化底部状态栏（严格控制在单行 maxCols 内，绝不折行错位）
 */
export function renderStatusBar(info: StatusBarInfo, maxCols = 100): string {
  const theme = getActiveTheme();
  const c = theme.colors;
  const ic = theme.icons;
  const bg = c.statusBg;
  const fg = c.statusFg;
  const sep = `${bg}${c.muted} │ ${fg}`;

  const ratio =
    info.contextMaxTokens > 0
      ? info.contextUsedTokens / info.contextMaxTokens
      : 0;
  const pct = Math.min(999, Math.round(ratio * 100));
  const threshold = info.compactThreshold ?? 0.75;
  const ctxColor =
    ratio >= threshold
      ? c.error
      : ratio >= threshold * 0.8
        ? c.warning
        : c.success;

  // 按优先级排列各段落：靠前的在窄终端优先保留
  const segments: string[] = [];

  // 0. AI 正在执行时的实时过程状态（最高优先级，始终融合在最左侧）
  if (info.aiActivity) {
    const act = info.aiActivity;
    const frameIdx = Math.abs(act.frameIndex ?? 0) % AI_SPINNER_FRAMES.length;
    const frame = AI_SPINNER_FRAMES[frameIdx]!;
    const rawElapsed =
      act.elapsedMs !== undefined
        ? act.elapsedMs
        : Math.max(0, performance.now() - act.startedAt);
    const elapsedStr = `${(rawElapsed / 1000).toFixed(1)}s`;
    const maxLabelCols = Math.max(8, Math.min(36, maxCols - 18));
    const safeLabel = clipByTerminalWidth(act.label, maxLabelCols);
    segments.push(
      `${bg}${c.primary}${c.bold}${frame} ${safeLabel} ${elapsedStr}${c.reset}${bg}${fg}`,
    );
  }

  // 1. 模型名（仅次于 AI 实时过程的高优先级）
  segments.push(`${bg}${c.statusAccent}${ic.model} ${info.model}${fg}`);

  // 1.5 小脑异常醒目告警（仅确认故障时显示，硬故障用 error 色，软故障用 warning 色）
  if (info.fastModelHealth?.status === "error") {
    const h = info.fastModelHealth;
    const reason = h.shortReason ?? "异常";
    const countSuffix =
      h.consecutiveFailures > 1 ? `×${h.consecutiveFailures}` : "";
    const badgeColor = h.isFatal ? c.error : c.warning;
    segments.push(
      `${bg}${badgeColor}${c.bold}⚠ 小脑异常(${reason}${countSuffix})${c.reset}${bg}${fg}`,
    );
  }

  // 2. AI 执行态时紧跟紧凑中断提示，确保中等宽度终端也能看到 Ctrl+C 中断
  if (info.aiActivity && info.aiActivity.showAbortHint !== false) {
    segments.push(`${bg}${c.warning}Ctrl+C 中断${fg}`);
  }

  // 3. 上下文用量 / 最大上下文 + 细实线进度条 + 百分比
  const usedStr = formatTokenCompact(info.contextUsedTokens);
  const maxStr = formatTokenCompact(info.contextMaxTokens);
  segments.push(
    `${bg}${ctxColor}${ic.context} ${usedStr}/${maxStr} ${makeMiniBar(ratio, 8, ctxColor, c.muted)}${ctxColor} ${pct}%${fg}`,
  );

  // 3.5 当前会话 Token 用量（最后一次 输入>输出 | 总:输入>输出）
  if (info.tokenUsage) {
    const tu = info.tokenUsage;
    const lastIn = formatTokenCompact(tu.lastPromptTokens);
    const lastOut = formatTokenCompact(tu.lastCompletionTokens);
    const totalIn = formatTokenCompact(tu.totalPromptTokens);
    const totalOut = formatTokenCompact(tu.totalCompletionTokens);
    segments.push(
      `${bg}${fg}${lastIn}${c.muted}>${fg}${lastOut} ${c.muted}| 总:${fg}${totalIn}${c.muted}>${fg}${totalOut}`,
    );
  }

  // 4. Git 分支
  if (info.gitBranch) {
    segments.push(`${bg}${c.secondary}⎇ ${info.gitBranch}${fg}`);
  }

  // 5. Debug / 权限模式 / 后台 Subagent / 粘性技能状态（有则显示）
  if (info.permissionMode === "plan") {
    segments.push(`${bg}${c.warning}📋 PLAN${fg}`);
  } else if (info.permissionMode === "ask") {
    segments.push(`${bg}${c.warning}🛡 ASK${fg}`);
  }
  if (info.patternBadge) {
    segments.push(`${bg}${c.primary}${info.patternBadge}${fg}`);
  }
  if (info.activeTaskBadge) {
    segments.push(`${bg}${c.primary}${info.activeTaskBadge}${fg}`);
  }
  if (info.reasoningEffort && info.reasoningEffort !== "auto") {
    segments.push(`${bg}${c.primary}🧠 ${info.reasoningEffort}${fg}`);
  }
  if (info.debugMode) {
    segments.push(`${bg}${c.warning}🐞 DEBUG${fg}`);
  }
  if (info.runningSubagents && info.runningSubagents > 0) {
    segments.push(`${bg}${c.tool}⚡ ${info.runningSubagents} bg${fg}`);
  }
  if (info.activeSkillCount && info.activeSkillCount > 0) {
    segments.push(`${bg}${c.assistant}${info.activeSkillCount} skills${fg}`);
  }

  // 6. Prompt 预设与当前主题名
  if (info.promptName) {
    segments.push(`${bg}${fg}${info.promptName}`);
  }
  if (info.themeName) {
    segments.push(`${bg}${c.muted}🎨 ${info.themeName}${fg}`);
  }

  // 7. 宽屏快捷键微提示（仅空闲输入态展示，AI 运行态已由高优先级 Ctrl+C 中断替代）
  if (!info.aiActivity) {
    segments.push(`${bg}${c.muted}Shift+Enter 换行 · Ctrl+R 搜历史 · Ctrl+V 贴图${fg}`);
  }

  // 按终端列宽逐段拼接，确保绝对不超过 1 行（防止折行破坏终端光标定位）
  const budget = Math.max(20, maxCols - 1);
  let out = `${bg} `;
  let usedCols = 1;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const segW = terminalWidth(seg);
    const sepW = i === 0 ? 0 : 3; // " │ "
    if (i > 0 && usedCols + sepW + segW + 1 > budget) {
      break;
    }
    if (i > 0) {
      out += sep;
      usedCols += sepW;
    }
    out += seg;
    usedCols += segW;
  }

  // 若当前主题设置了状态栏背景色，右侧补齐空格铺满底行形成精致通栏横幅
  if (bg && usedCols < budget) {
    out += " ".repeat(budget - usedCols);
  } else if (usedCols < budget) {
    out += " ";
  }
  out += c.reset;
  return out;
}
