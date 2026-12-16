/**
 * 会话级 System Prompt 冻结追踪器（零依赖）：
 * - 在会话启动或重置（/new / /clear / /compact / /prompt / /resume）时锁定基线 System Prompt，
 *   保证 messages[0] 在整个热缓存生命周期内字节级不变；
 * - 若会话中途因 USER.md 自动蒸馏或 AGENTS.md 热更新导致最新 System Prompt 发生变化，
 *   不再原地改写 messages[0]（避免 100% 击穿 System Prompt Cache），而是提取新增/变更行
 *   封装为 <context_delta> 挂在当轮末尾 user 消息中下发，待下次重置/压缩时再自然合入基线。
 */

const MAX_DELTA_CHARS = 2_000;

export interface FrozenSystemPromptResolution {
  /** 本轮应写入 messages[0] 的稳定冻结基线 */
  systemPrompt: string;
  /** 若中途发生变更且尚未下发过该版本增量，则返回待挂到末尾 user 消息的 <context_delta> 块 */
  deltaBlock?: string;
}

function extractAddedLines(baseline: string, latest: string): string {
  const baseSet = new Set(
    baseline
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const added: string[] = [];
  for (const line of latest.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || baseSet.has(trimmed)) continue;
    added.push(line);
  }
  const joined = added.join("\n").trim();
  if (!joined) return "";
  return joined.length > MAX_DELTA_CHARS
    ? `${joined.slice(0, MAX_DELTA_CHARS)}\n...(truncated)`
    : joined;
}

export class SystemPromptFreezeTracker {
  private frozenBaseline: string | null = null;
  private lastEmittedLatest: string | null = null;

  /** 重置冻结基线（在 /new / /clear / /compact / /prompt / /resume 后调用） */
  reset(nextBaseline?: string): void {
    this.frozenBaseline =
      typeof nextBaseline === "string" && nextBaseline.length > 0
        ? nextBaseline
        : null;
    this.lastEmittedLatest = null;
  }

  getBaseline(): string | null {
    return this.frozenBaseline;
  }

  /**
   * 解析本轮应使用的冻结 System Prompt 与可选增量 <context_delta>：
   * - 首次调用自动锁定基线；
   * - 基线一致直接零开销复用；
   * - 基线变更时保持 messages[0] 不变，仅首次对新版本产出 <context_delta>。
   */
  resolveForTurn(latestSystemPrompt: string): FrozenSystemPromptResolution {
    if (this.frozenBaseline === null) {
      this.frozenBaseline = latestSystemPrompt;
      this.lastEmittedLatest = latestSystemPrompt;
      return { systemPrompt: latestSystemPrompt };
    }
    if (latestSystemPrompt === this.frozenBaseline) {
      return { systemPrompt: this.frozenBaseline };
    }
    if (latestSystemPrompt === this.lastEmittedLatest) {
      return { systemPrompt: this.frozenBaseline };
    }
    this.lastEmittedLatest = latestSystemPrompt;
    const diffText = extractAddedLines(this.frozenBaseline, latestSystemPrompt);
    if (!diffText) {
      return { systemPrompt: this.frozenBaseline };
    }
    return {
      systemPrompt: this.frozenBaseline,
      deltaBlock: `<context_delta source="system_update">\n以下为会话中途更新的规则或用户画像增量（已延迟合并以保护 Prompt Cache）：\n${diffText}\n</context_delta>`,
    };
  }
}
