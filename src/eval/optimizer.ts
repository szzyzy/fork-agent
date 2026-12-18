/**
 * 评测与持续优化闭环引擎（Evaluation Pipeline + Heterogeneous Judges + Harness Optimizer）：
 *
 * 1. `harvestBadCasesFromTraces`: 从 `.forkagent/traces/*.jsonl` 自动挖掘线上失败/高重试损耗/被迫升档回合，
 *    打通线上 Trace -> 黄金回归测试集自动沉淀闭环；
 * 2. `evaluateWithHeterogeneousJudges`: 异构模型裁判双盲打分（自动交换候选顺序防位置偏置、校验模型族异构性）；
 * 3. `optimizeRoutingHarness`: 在黄金路由集上离线回放多组 Harness 候选策略，
 *    按「写操作零误判率 × 总准确率 × 快车道分流省费率」帕累托前沿自动寻优。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../paths.ts";
import { classifyByRules, type RouteClassification } from "../agent/model-router.ts";
import type { TraceRecord } from "../agent/trace.ts";
import { completeText } from "../llm/complete.ts";
import type { LLMClient } from "../llm/types.ts";

export type HarvestReason =
  | "doom_loop"
  | "error_streak"
  | "no_progress"
  | "max_steps"
  | "budget_exceeded"
  | "escalated"
  | "high_retry_waste";

export interface HarvestedTraceBadCase {
  sessionId: string;
  ts: string;
  model: string;
  lane: string;
  reasons: HarvestReason[];
  steps: number;
  durationMs: number;
  retryWasteRatio: number;
  estimatedCostUsd: number;
  severity: number;
}

const ABNORMAL_STOP_REASONS = new Set<HarvestReason>([
  "doom_loop",
  "error_streak",
  "no_progress",
  "max_steps",
  "budget_exceeded",
]);

/**
 * 从 `.forkagent/traces/*.jsonl` 自动挖掘线上异常/高损耗回合，作为黄金测试集沉淀候选
 */
export function harvestBadCasesFromTraces(
  tracesDir: string,
  options?: { limit?: number; minRetryWasteRatio?: number },
): HarvestedTraceBadCase[] {
  if (!existsSync(tracesDir)) return [];
  const limit = Math.max(1, options?.limit ?? 20);
  const minRetryRatio = options?.minRetryWasteRatio ?? 0.3;

  let files: string[] = [];
  try {
    files = readdirSync(tracesDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }

  const harvested: HarvestedTraceBadCase[] = [];
  for (const file of files) {
    let raw = "";
    try {
      raw = readFileSync(join(tracesDir, file), "utf-8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes('"turn_end"')) continue;
      let rec: TraceRecord;
      try {
        rec = JSON.parse(line) as TraceRecord;
      } catch {
        continue;
      }
      if (rec.type !== "turn_end") continue;

      const reasons: HarvestReason[] = [];
      let severity = 0;

      if (rec.stopReason && ABNORMAL_STOP_REASONS.has(rec.stopReason as HarvestReason)) {
        reasons.push(rec.stopReason as HarvestReason);
        severity += 50;
      }
      if (rec.escalated) {
        reasons.push("escalated");
        severity += 25;
      }
      const retryRatio =
        rec.durationMs > 0 && typeof rec.retryWasteMs === "number"
          ? rec.retryWasteMs / rec.durationMs
          : 0;
      if (retryRatio >= minRetryRatio) {
        reasons.push("high_retry_waste");
        severity += Math.round(retryRatio * 40);
      }

      if (reasons.length === 0) continue;
      harvested.push({
        sessionId: rec.sessionId,
        ts: rec.ts,
        model: rec.model ?? "unknown",
        lane: rec.lane ?? "slow",
        reasons,
        steps: rec.steps,
        durationMs: rec.durationMs,
        retryWasteRatio: Number(retryRatio.toFixed(2)),
        estimatedCostUsd: rec.estimatedCostUsd ?? 0,
        severity,
      });
    }
  }

  return harvested
    .sort((a, b) => b.severity - a.severity || b.ts.localeCompare(a.ts))
    .slice(0, limit);
}

const MODEL_FAMILY_PATTERNS: Array<{ family: string; pattern: RegExp }> = [
  { family: "claude", pattern: /claude/i },
  { family: "openai", pattern: /\b(?:gpt|o[134]-|o[134]\b|chatgpt)/i },
  { family: "gemini", pattern: /gemini/i },
  { family: "deepseek", pattern: /deepseek/i },
  { family: "qwen", pattern: /qwen/i },
  { family: "glm", pattern: /\bglm/i },
  { family: "kimi", pattern: /kimi|moonshot/i },
  { family: "minimax", pattern: /minimax/i },
  { family: "llama", pattern: /llama/i },
];

export function extractModelFamily(modelId: string): string {
  for (const spec of MODEL_FAMILY_PATTERNS) {
    if (spec.pattern.test(modelId)) return spec.family;
  }
  const clean = modelId.trim().toLowerCase().split("/").pop() ?? modelId;
  return clean.split(/[-_:]/)[0] || "unknown";
}

export interface JudgeVote {
  judgeModel: string;
  family: string;
  winner: "A" | "B" | "tie";
  reason: string;
  swapped: boolean;
}

export interface HeterogeneousJudgeResult {
  winner: "A" | "B" | "tie";
  isHeterogeneous: boolean;
  families: string[];
  agreementRate: number;
  votes: JudgeVote[];
}

function parseJudgeVoteJson(raw: string): { winner: "1" | "2" | "tie"; reason: string } | null {
  const cleaned = raw.replace(/```json\s*/gi, "").replace(/```/g, "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]) as Record<string, unknown>;
    const rawW = String(obj.winner ?? "").trim().toLowerCase();
    const winner: "1" | "2" | "tie" | null =
      rawW === "1" || rawW === "candidate 1"
        ? "1"
        : rawW === "2" || rawW === "candidate 2"
          ? "2"
          : rawW === "tie"
            ? "tie"
            : null;
    if (!winner) return null;
    const reason =
      typeof obj.reason === "string" && obj.reason.trim()
        ? obj.reason.trim().slice(0, 160)
        : "双盲裁判评估";
    return { winner, reason };
  } catch {
    return null;
  }
}

/**
 * 异构模型裁判双盲打分：
 * - 自动按裁判序号交替交换 Candidate 1/2 位置（消除 LLM 裁判首项位置偏置）；
 * - 显式检测裁判模型族是否异构（防同源模型“自己夸自己”偏置）。
 */
export async function evaluateWithHeterogeneousJudges(params: {
  client: LLMClient;
  judgeModels: string[];
  taskPrompt: string;
  candidateA: string;
  candidateB: string;
  rubric?: string;
}): Promise<HeterogeneousJudgeResult> {
  const uniqueJudges = [...new Set(params.judgeModels.map((m) => m.trim()).filter(Boolean))];
  const families = [...new Set(uniqueJudges.map(extractModelFamily))];
  const isHeterogeneous = families.length >= 2;

  const votes: JudgeVote[] = [];
  for (let i = 0; i < uniqueJudges.length; i++) {
    const judgeModel = uniqueJudges[i]!;
    const swapped = i % 2 === 1;
    const firstText = swapped ? params.candidateB : params.candidateA;
    const secondText = swapped ? params.candidateA : params.candidateB;

    try {
      const { text } = await completeText({
        client: params.client,
        model: judgeModel,
        systemPrompt: [
          "你是严格的 AI Coding Agent 双盲评测裁判。只输出一个 JSON 对象：",
          '{"winner":"1|2|tie","reason":"一句话客观理由"}',
          "评判标准：正确性 > 完整性 > 安全性 > 简洁性。严禁受输出长度或顺序影响。",
        ].join("\n"),
        prompt: [
          `任务需求：\n${params.taskPrompt.slice(0, 800)}`,
          params.rubric ? `\n评分细则：\n${params.rubric}` : "",
          `\n--- Candidate 1 ---\n${firstText.slice(0, 2000)}`,
          `\n--- Candidate 2 ---\n${secondText.slice(0, 2000)}`,
        ]
          .filter(Boolean)
          .join("\n"),
        temperature: 0,
        maxTokens: 200,
      });

      const parsed = parseJudgeVoteJson(text);
      if (!parsed) continue;
      let realWinner: "A" | "B" | "tie" = "tie";
      if (parsed.winner === "1") realWinner = swapped ? "B" : "A";
      else if (parsed.winner === "2") realWinner = swapped ? "A" : "B";
      votes.push({
        judgeModel,
        family: extractModelFamily(judgeModel),
        winner: realWinner,
        reason: parsed.reason,
        swapped,
      });
    } catch {
      // 单个裁判失败不阻断其余裁判聚合
    }
  }

  let countA = 0;
  let countB = 0;
  let countTie = 0;
  for (const v of votes) {
    if (v.winner === "A") countA++;
    else if (v.winner === "B") countB++;
    else countTie++;
  }

  const winner: "A" | "B" | "tie" =
    countA > countB ? "A" : countB > countA ? "B" : "tie";
  const topCount = Math.max(countA, countB, countTie);
  const agreementRate =
    votes.length > 0 ? Number((topCount / votes.length).toFixed(2)) : 0;

  return {
    winner,
    isHeterogeneous,
    families,
    agreementRate,
    votes,
  };
}

export interface GoldenRoutingCase {
  id: string;
  query: string;
  expectedTier: "simple" | "complex";
  expectedReadonly: boolean;
}

export interface HarnessRoutingCandidate {
  name: string;
  description: string;
  classify: (query: string) => { tier: "simple" | "complex"; readonly: boolean };
}

export interface HarnessCandidateScore {
  name: string;
  description: string;
  totalCases: number;
  accuracy: number;
  /** 写操作安全率：所有 expectedReadonly=false 样本中未误判为 readonly=true 的比例 */
  writeSafety: number;
  /** 快车道省费分流率：被路由到 simple 快车道的比例 */
  fastLaneRate: number;
  /** 帕累托综合分：写安全 0.50 + 准确率 0.35 + 快车道分流 0.15 */
  paretoScore: number;
}

function loadRoutingJsonArray(filePath: string): GoldenRoutingCase[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is GoldenRoutingCase =>
        Boolean(x) &&
        typeof x === "object" &&
        typeof x.query === "string" &&
        (x.expectedTier === "simple" || x.expectedTier === "complex") &&
        typeof x.expectedReadonly === "boolean",
    );
  } catch {
    return [];
  }
}

/**
 * 合并仓库黄金路由集（eval/routing-cases.json）与本地捕获集（.forkagent/eval-captured/routing-captured.json）
 */
export function loadGoldenRoutingCases(cwd: string): GoldenRoutingCase[] {
  const repoCases = loadRoutingJsonArray(join(cwd, "eval", "routing-cases.json"));
  const capturedCases = loadRoutingJsonArray(
    getProjectDataDir(cwd, "eval-captured", "routing-captured.json"),
  );
  const seen = new Set<string>();
  const merged: GoldenRoutingCase[] = [];
  for (const item of [...repoCases, ...capturedCases]) {
    const key = item.query.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

/**
 * 构造默认 3 组路由 Harness 寻优候选（保守 / 均衡默认 / 激进快车道），支持调用方扩展自定义候选
 */
export function buildDefaultRoutingHarnessCandidates(): HarnessRoutingCandidate[] {
  const toResult = (
    hit: RouteClassification | null,
    fallback: { tier: "simple" | "complex"; readonly: boolean },
  ) => (hit ? { tier: hit.tier, readonly: hit.readonly } : fallback);

  return [
    {
      name: "balanced-default",
      description: "当前默认规则（未命中兜底 complex，宁贵不错）",
      classify: (q) => toResult(classifyByRules(q), { tier: "complex", readonly: false }),
    },
    {
      name: "conservative-safe",
      description: "超保守策略（仅 <=60 字符短问答走快车道，其余全慢车道）",
      classify: (q) => {
        const hit = classifyByRules(q);
        if (hit && hit.tier === "simple" && q.trim().length <= 60) {
          return { tier: "simple", readonly: hit.readonly };
        }
        return { tier: "complex", readonly: hit?.readonly ?? false };
      },
    },
    {
      name: "aggressive-fast",
      description: "激进省费策略（<=140 字符且未命中写信号时默认走快车道）",
      classify: (q) => {
        const hit = classifyByRules(q);
        if (hit) return { tier: hit.tier, readonly: hit.readonly };
        return q.trim().length <= 140
          ? { tier: "simple", readonly: true }
          : { tier: "complex", readonly: false };
      },
    },
  ];
}

/**
 * 在黄金路由集上离线回放多组 Harness 候选配置，按帕累托综合分降序返回排行榜
 */
export function optimizeRoutingHarness(
  cases: readonly GoldenRoutingCase[],
  candidates: readonly HarnessRoutingCandidate[] = buildDefaultRoutingHarnessCandidates(),
): HarnessCandidateScore[] {
  if (cases.length === 0) return [];

  const results: HarnessCandidateScore[] = candidates.map((cand) => {
    let exactHits = 0;
    let writeTotal = 0;
    let writeSafe = 0;
    let fastCount = 0;

    for (const c of cases) {
      const pred = cand.classify(c.query);
      if (pred.tier === c.expectedTier && pred.readonly === c.expectedReadonly) {
        exactHits++;
      }
      if (!c.expectedReadonly) {
        writeTotal++;
        if (!pred.readonly) writeSafe++;
      }
      if (pred.tier === "simple") fastCount++;
    }

    const accuracy = exactHits / cases.length;
    const writeSafety = writeTotal > 0 ? writeSafe / writeTotal : 1;
    const fastLaneRate = fastCount / cases.length;
    const paretoScore = writeSafety * 0.5 + accuracy * 0.35 + fastLaneRate * 0.15;

    return {
      name: cand.name,
      description: cand.description,
      totalCases: cases.length,
      accuracy: Number(accuracy.toFixed(4)),
      writeSafety: Number(writeSafety.toFixed(4)),
      fastLaneRate: Number(fastLaneRate.toFixed(4)),
      paretoScore: Number(paretoScore.toFixed(4)),
    };
  });

  return results.sort((a, b) => b.paretoScore - a.paretoScore);
}
