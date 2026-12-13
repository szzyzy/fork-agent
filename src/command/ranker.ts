import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getForkAgentHome } from "../embedded-assets.ts";

/**
 * 懂人性的命令智能排序算法引擎（零依赖）
 *
 * 融合三大维度：
 * 1. **Frecency（频率 × 指数时间衰减）**：
 *    - 相比死板的 MRU（最近一次置顶），偶尔误点一次 `/theme` 不会把高频核心命令 `/plan` 挤下去；
 *    - 72 小时半衰期衰减确保上个月的旧习惯平滑让位于今天的工作流；
 *    - 10 分钟「热动量」加成让连续高频调试的命令保持顺手。
 * 2. **Situational Context（实时会话态势感知）**：
 *    - 未配模型 → 置顶 `/init` `/provider`
 *    - 刚出 Plan 方案 → 置顶 `/proceed`
 *    - 上下文占用 ≥ 65% → 置顶 `/compact` `/context`
 *    - 刚改过代码有快照 → 提升 `/diff` `/undo`
 *    - 刚打开空会话且有历史 → 提升 `/resume`
 * 3. **Fuzzy Subsequence（贴合人类打字缩写的模糊匹配）**：
 *    - 支持 `/sb` → `/subagent`、`/cfg` → `/config`、`/fm` → `/fast-model`、`/pl` → `/plan`，
 *      按「精确前缀 > 词首缩写 > 连续子串 > 有序子序列」分层打分。
 */

export interface CommandUsageEntry {
  count: number;
  lastUsedAt: number;
}

export interface CommandUsageStore {
  version: 1;
  entries: Record<string, CommandUsageEntry>;
}

export interface CommandSituation {
  /** 模型是否已完成有效配置 */
  llmConfigured?: boolean;
  /** 当前是否处于只读 Plan 模式 */
  inPlanMode?: boolean;
  /** 当前是否存在待批准的 Plan 方案 */
  hasPendingPlan?: boolean;
  /** 当前上下文 Token 占用率（0 ~ 1） */
  contextRatio?: number;
  /** 当前工作区已捕获的文件改动快照数 */
  snapshotCount?: number;
  /** 当前会话节点数（0 表示刚开启的新空会话） */
  nodeCount?: number;
  /** 是否存在可恢复的历史会话 */
  hasHistorySessions?: boolean;
}

export interface RankableCandidate {
  value: string;
  label: string;
  desc: string;
  submitOnEnter?: boolean;
  aliases?: string[];
}

const HALF_LIFE_MS = 72 * 60 * 60 * 1000; // 72 小时半衰期
const HOT_WINDOW_MS = 10 * 60 * 1000; // 10 分钟热动量窗口
const LN2 = Math.LN2;

export function getCommandStatsPath(): string {
  return join(getForkAgentHome(), "command-stats.json");
}

export function loadCommandUsageStats(
  filePath = getCommandStatsPath(),
): Record<string, CommandUsageEntry> {
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf-8")) as Partial<CommandUsageStore>;
    if (!raw || typeof raw !== "object" || !raw.entries || typeof raw.entries !== "object") {
      return {};
    }
    const clean: Record<string, CommandUsageEntry> = {};
    for (const [k, v] of Object.entries(raw.entries)) {
      if (
        k.startsWith("/") &&
        v &&
        typeof v.count === "number" &&
        v.count > 0 &&
        typeof v.lastUsedAt === "number"
      ) {
        clean[k.toLowerCase()] = { count: v.count, lastUsedAt: v.lastUsedAt };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function recordCommandUsage(
  cmd: string,
  nowMs = Date.now(),
  filePath = getCommandStatsPath(),
): Record<string, CommandUsageEntry> {
  const key = cmd.trim().toLowerCase();
  const entries = loadCommandUsageStats(filePath);
  if (!key.startsWith("/") || key === "/exit" || key === "/quit") {
    return entries;
  }
  const prev = entries[key];
  entries[key] = {
    count: (prev?.count ?? 0) + 1,
    lastUsedAt: nowMs,
  };
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const store: CommandUsageStore = { version: 1, entries };
    writeFileSync(filePath, JSON.stringify(store, null, 2), "utf-8");
  } catch {
    // 忽略只读环境持久化失败
  }
  return entries;
}

/**
 * 计算单条命令的 Frecency 分数（频率 × 指数时间衰减 + 10 分钟热动量）
 */
export function computeFrecencyScore(
  entry: CommandUsageEntry | undefined,
  nowMs = Date.now(),
): number {
  if (!entry || entry.count <= 0) return 0;
  const ageMs = Math.max(0, nowMs - entry.lastUsedAt);
  const decay = Math.exp((-LN2 * ageMs) / HALF_LIFE_MS);
  // 对数阻尼频率：高频命令稳定占优，但不会永久锁死榜单
  const freqScore = Math.log1p(entry.count) * 14;
  // 10 分钟内的热动量：连续操作中的命令更顺手，但不至于一次误点就碾压 20 次的高频核心命令
  const hotBoost = ageMs < HOT_WINDOW_MS ? 6 * (1 - ageMs / HOT_WINDOW_MS) : 0;
  return (freqScore + 4) * (0.25 + 0.75 * decay) + hotBoost;
}

/**
 * 根据当前实时会话态势，计算“此时此刻最可能需要”的场景加成与原因提示
 */
export function computeContextBoost(
  cmdKey: string,
  situation?: CommandSituation,
): { boost: number; hint?: string } {
  if (!situation) return { boost: 0 };

  // 1. 首次使用尚未配置模型 -> /init 绝对置顶，其次 /provider
  if (situation.llmConfigured === false) {
    if (cmdKey === "/init") return { boost: 145, hint: "首次必配" };
    if (cmdKey === "/provider") return { boost: 105, hint: "配置模型" };
  }

  // 2. 已有待审批 Plan 或正在 Plan 模式 -> /proceed 是最自然的下一步
  if (situation.hasPendingPlan) {
    if (cmdKey === "/proceed") return { boost: 110, hint: "执行已生成方案" };
    if (cmdKey === "/plan") return { boost: 55, hint: "管理当前方案" };
  } else if (situation.inPlanMode) {
    if (cmdKey === "/plan") return { boost: 75, hint: "当前处于只读 Plan" };
    if (cmdKey === "/proceed") return { boost: 65, hint: "方案就绪后一键执行" };
  }

  // 3. 上下文窗口占用偏高 -> 主动提醒压缩或查看预算
  if (typeof situation.contextRatio === "number" && situation.contextRatio >= 0.65) {
    const pct = Math.round(situation.contextRatio * 100);
    if (cmdKey === "/compact") return { boost: 95, hint: `上下文已用 ${pct}%` };
    if (cmdKey === "/context") return { boost: 60, hint: `查看 ${pct}% 占用` };
  }

  // 4. AI 刚修改过工作区文件 -> /diff 与 /undo 顺手可点
  if (typeof situation.snapshotCount === "number" && situation.snapshotCount > 0) {
    if (cmdKey === "/diff") return { boost: 45, hint: "审阅刚改代码" };
    if (cmdKey === "/undo") return { boost: 40, hint: "一键撤销改动" };
  }

  // 5. 刚启动新空会话且存在历史 -> /resume 更方便接续上次工作
  if (situation.nodeCount === 0 && situation.hasHistorySessions) {
    if (cmdKey === "/resume") return { boost: 38, hint: "恢复上次对话" };
  }

  return { boost: 0 };
}

/**
 * 轻量 fzf 风格模糊匹配打分器（返回 0 表示不匹配）
 * - 精确匹配: 1000
 * - 精确前缀: 600 + 紧凑度加分
 * - 连续子串: 360
 * - 词首/辅音缩写有序子序列（如 `/sb` -> `/subagent`, `/cfg` -> `/config`, `/fm` -> `/fast-model`）: 160~320
 */
function scoreSingleTarget(query: string, target: string): number {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (!q || q === "/") return 1;
  if (t === q) return 1000;
  if (t.startsWith(q)) {
    // 越短越精准（例如 `/plan` 优先于 `/plan-something`）
    return 600 + Math.max(0, 60 - (t.length - q.length) * 3);
  }

  // 去掉前导 `/` 做子串与子序列匹配
  const qBody = q.startsWith("/") ? q.slice(1) : q;
  const tBody = t.startsWith("/") ? t.slice(1) : t;
  if (!qBody) return 1;

  // 较长关键词（≥3 字符）允许词中连续子串匹配（如 `/model` 命中 `/fast-model`）
  if (qBody.length >= 3) {
    const subIdx = tBody.indexOf(qBody);
    if (subIdx >= 0) {
      return 360 - subIdx * 4;
    }
  }

  // 有序子序列缩写匹配：首字母必须对齐（如 `/sb` -> `/subagent`, `/cfg` -> `/config`, `/fm` -> `/fast-model`），
  // 既符合人类打字缩写直觉，又避免 `/tr` 误匹配 `/restore` 等噪音
  if (qBody.length < 2 || qBody[0] !== tBody[0]) return 0;

  let qi = 0;
  let score = 0;
  let prevHit = -2;
  for (let ti = 0; ti < tBody.length && qi < qBody.length; ti++) {
    if (tBody[ti] === qBody[qi]) {
      const isBoundary = ti === 0 || tBody[ti - 1] === "-" || tBody[ti - 1] === "_";
      const isConsecutive = ti === prevHit + 1;
      score += isBoundary ? 42 : isConsecutive ? 28 : 16;
      prevHit = ti;
      qi++;
    }
  }
  if (qi < qBody.length) return 0;
  return Math.max(80, 120 + score - (tBody.length - qBody.length) * 2);
}

export function fuzzyMatchCommandScore(
  query: string,
  cmdName: string,
  aliases?: string[],
): number {
  let best = scoreSingleTarget(query, cmdName);
  for (const a of aliases ?? []) {
    const s = scoreSingleTarget(query, a);
    if (s > best) best = s;
  }
  return best;
}

/**
 * 综合排序器：融合 模糊匹配度 + 实时场景感知 + Frecency（频率×衰减） + 新手精选先验
 */
export function rankSlashCandidates<T extends RankableCandidate>(
  candidates: T[],
  opts: {
    query: string;
    usageStats?: Record<string, CommandUsageEntry>;
    recentFallback?: string[];
    popularOrder?: readonly string[];
    situation?: CommandSituation;
    nowMs?: number;
  },
): T[] {
  const nowMs = opts.nowMs ?? Date.now();
  const isBareSlash = opts.query.trim() === "/";
  const popularRank = new Map<string, number>();
  (opts.popularOrder ?? []).forEach((cmd, i) => {
    popularRank.set(cmd.toLowerCase(), i);
  });

  // 兼容旧版只传 recentFallback 数组而未传 usageStats 的调用方
  const effectiveStats: Record<string, CommandUsageEntry> = {
    ...(opts.usageStats ?? {}),
  };
  if (opts.recentFallback?.length) {
    opts.recentFallback.forEach((cmd, idx) => {
      const key = cmd.trim().toLowerCase();
      if (!effectiveStats[key]) {
        effectiveStats[key] = {
          count: Math.max(1, 4 - idx),
          lastUsedAt: nowMs - idx * 60_000,
        };
      }
    });
  }

  const scored: Array<{ item: T; score: number; originalIdx: number }> = [];

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i]!;
    const cmdKey = item.value.trim().toLowerCase();
    const matchScore = isBareSlash
      ? 1
      : fuzzyMatchCommandScore(opts.query, cmdKey, item.aliases);
    if (matchScore <= 0) continue;

    const frecency = computeFrecencyScore(effectiveStats[cmdKey], nowMs);
    const { boost: ctxBoost, hint: ctxHint } = computeContextBoost(
      cmdKey,
      opts.situation,
    );
    const popIdx = popularRank.get(cmdKey);
    const popularPrior =
      popIdx !== undefined ? Math.max(4, 24 - popIdx * 1.8) : 0;

    // 裸 `/` 时由「场景推荐 + Frecency + 精选先验」主导；输入字符后由「模糊匹配度」主导并用 Frecency/场景打破平局
    const totalScore = isBareSlash
      ? ctxBoost + frecency + popularPrior
      : matchScore + frecency * 0.45 + ctxBoost * 0.35 + popularPrior * 0.2;

    let decorated = item;
    if (isBareSlash) {
      if (ctxBoost >= 35 && ctxHint) {
        decorated = { ...item, desc: `✨ ${ctxHint} · ${item.desc}` };
      } else if (frecency >= 12) {
        decorated = { ...item, desc: `🔥 常用 · ${item.desc}` };
      } else if (popIdx !== undefined && popIdx < 6) {
        decorated = { ...item, desc: `★ 精选 · ${item.desc}` };
      }
    }

    scored.push({ item: decorated, score: totalScore, originalIdx: i });
  }

  scored.sort((a, b) => b.score - a.score || a.originalIdx - b.originalIdx);
  return scored.map((s) => s.item);
}
