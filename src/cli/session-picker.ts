import { stdin as input, stdout as output } from "node:process";
import type { SessionSummary } from "../session/tree.ts";
import { getBottomDockRepaintSequence } from "./bottom-dock.ts";
import { moveMenuSelection } from "./prompt-input.ts";
import { getActiveTheme } from "./theme.ts";

const CLEAR_TO_END = "\x1b[J";

const MAX_VISIBLE = 10;

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}天前`;
}

/**
 * 交互式历史会话选择器（用于 `bun start -- -s` 不带 ID 时直接 ↑/↓ 选择 + Enter 接上上次会话）
 */
export async function pickSessionInteractively(
  sessions: SessionSummary[],
): Promise<SessionSummary | null> {
  if (sessions.length === 0) return null;
  if (!input.isTTY || !output.isTTY) {
    return sessions[0]!;
  }

  return new Promise<SessionSummary | null>((resolve) => {
    let selectedIdx = 0;
    let renderedLines = 0;

    const render = () => {
      const theme = getActiveTheme();
      const c = theme.colors;
      let buf = renderedLines > 0 ? `\x1b[${renderedLines}A\r` : "\r";
      buf += `${c.primary}选择要恢复的历史会话${c.reset} ${c.muted}(↑/↓ 选择 · Enter 恢复 · Esc/Ctrl+C 取消)${c.reset}${CLEAR_TO_END}`;

      const total = sessions.length;
      const visible = Math.min(total, MAX_VISIBLE);
      const start = Math.max(
        0,
        Math.min(selectedIdx - Math.floor(visible / 2), total - visible),
      );
      const slice = sessions.slice(start, start + visible);

      renderedLines = 0;
      for (let i = 0; i < slice.length; i++) {
        const s = slice[i]!;
        const absIdx = start + i;
        const isCurrent = absIdx === selectedIdx;
        const relTime = formatRelativeTime(s.updatedAt);
        const meta = `${s.title} · ${relTime} · ${s.nodeCount}节点`;

        if (isCurrent) {
          buf += `\n${c.highlightBg}${c.primary}${c.bold} ${theme.icons.selected} ${s.sessionId}${c.reset}${c.highlightBg}  ${meta}${c.reset}`;
        } else {
          buf += `\n   ${c.primary}${s.sessionId}${c.reset}  ${c.muted}${meta}${c.reset}`;
        }
        renderedLines++;
      }

      buf += getBottomDockRepaintSequence();
      output.write(buf);
    };

    const finish = (choice: SessionSummary | null) => {
      // 清除选择菜单，保持终端整洁
      const clearBuf =
        (renderedLines > 0
          ? `\x1b[${renderedLines}A\r${CLEAR_TO_END}`
          : `\r${CLEAR_TO_END}`) + getBottomDockRepaintSequence();
      output.write(clearBuf);
      input.off("data", onData);
      if (input.isTTY) {
        input.setRawMode(false);
      }
      input.pause();
      resolve(choice);
    };

    const onData = (chunk: Buffer | string) => {
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf-8");

      if (s === "\x03" || s === "\x1b" || s === "q") {
        finish(null);
        return;
      }

      if (s === "\r" || s === "\n") {
        finish(sessions[selectedIdx] ?? null);
        return;
      }

      if (s === "\x1b[A" || s === "k") {
        selectedIdx = moveMenuSelection(selectedIdx, -1, sessions.length);
        render();
        return;
      }

      if (s === "\x1b[B" || s === "j" || s === "\t") {
        selectedIdx = moveMenuSelection(selectedIdx, 1, sessions.length);
        render();
        return;
      }
    };

    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
    render();
  });
}

/**
 * 生成 Zsh 补全脚本片段，让终端里敲 `forkagent -s <Tab>` 也能原生补全最近 3 天会话 ID + 标题
 */
export function renderZshCompletionScript(binName = "forkagent"): string {
  return `# ForkAgent Zsh 自动补全（可放入 ~/.zshrc 或执行 eval "$(${binName} --completions zsh)"）
_${binName}_complete() {
  local -a sessions
  if [[ "\${words[CURRENT-1]}" == "-s" || "\${words[CURRENT-1]}" == "--session" || "\${words[CURRENT-1]}" == "-r" || "\${words[CURRENT-1]}" == "--resume" ]]; then
    local line
    while IFS= read -r line; do
      [[ -n "$line" ]] && sessions+=("$line")
    done < <(${binName} --complete-sessions 2>/dev/null)
    _describe 'sessions' sessions
    return
  fi
  _arguments \
    '-s[恢复历史会话（不带参数打开上下选菜单）]:session id:->sessions' \
    '--session[恢复历史会话]:session id:->sessions' \
    '-p[单次执行模式]:prompt:' \
    '--goal[无头持久自治目标模式]:goal:' \
    '--goal-file[从 Spec 文件启动自治目标]:spec:_files' \
    '-o[无头输出格式]:format:(text json jsonl)' \
    '-m[指定大脑模型]:model:' \
    '--fast-model[指定小脑模型]:model:' \
    '--think[指定模型思考级别]:level:(auto none low medium high)' \
    '--mode[指定权限模式]:mode:(auto plan ask)' \
    '--sandbox[指定 Shell 沙箱后端]:backend:(auto bun-sandbox docker local)' \
    '--no-network[沙箱模式断网]' \
    '--pattern[指定执行范式]:pattern:(react plan-execute reflexion workflow)' \
    '--prompt[选择 Prompt 预设]:profile:' \
    '--theme[选择配色主题]:theme:(tokyo-night catppuccin dracula github-light nord minimal)' \
    '-C[指定目标项目工作区目录]:dir:_files -/' \
    '--cwd[指定目标项目工作区目录]:dir:_files -/' \
    '--log[指定日志根目录]:dir:_files -/' \
    '--serve[启动 HTTP/SSE 与 Web UI]:port:' \
    '--rpc[启动 stdio JSON-RPC 服务]' \
    '--init[运行首次配置向导]' \
    '--doctor[运行环境体检]' \
    '--sessions[列出历史会话]' \
    '--models[列出可用模型]' \
    '--skills[列出可用技能]' \
    '--help[显示帮助]'
}
compdef _${binName}_complete ${binName}
`;
}
