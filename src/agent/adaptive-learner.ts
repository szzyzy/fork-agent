import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { SkillMeta } from "./skills.ts";

export interface SkillAdaptiveRecord {
  hits: number;
  successes: number;
  failures: number;
  lastUsedAt: number;
  /** 与该技能高频共现的查询关键词及出现次数 */
  keywords: Record<string, number>;
}

export interface RouteBiasRecord {
  /** 慢车道 1 步 0 工具短答次数（累计 >= 2 建议降级快车道） */
  slowOverkill: number;
  /** 快车道欠拟合次数（紧接被用户要求动手改或工具报错） */
  fastUnderfit: number;
  updatedAt: number;
}

export interface AdaptiveRoutingStoreData {
  version: 1;
  updatedAt: number;
  skills: Record<string, SkillAdaptiveRecord>;
  routeSignatures: Record<string, RouteBiasRecord>;
}

export interface AdaptiveLearnerSummary {
  filePath: string;
  trackedSkills: number;
  trackedRouteSignatures: number;
  topSkills: Array<{
    name: string;
    hits: number;
    successRate: number;
    lastUsedAt: number;
  }>;
  fastBiasCount: number;
  slowBiasCount: number;
}

const MAX_KEYWORDS_PER_SKILL = 24;
const MAX_ROUTE_SIGNATURES = 120;
const STOP_WORDS = new Set([
  "的",
  "了",
  "是",
  "在",
  "我",
  "你",
  "他",
  "帮我",
  "一下",
  "看看",
  "用",
  "skill",
  "来做",
  "这个",
  "那个",
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
]);

/** 从自然语言查询中提取稳定的中英文关键词特征 */
export function extractAdaptiveKeywords(text: string): string[] {
  const lower = text.toLowerCase();
  const raw = lower.match(/[a-z0-9_-]{2,}|[\u4e00-\u9fa5]{2,4}/g) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tok of raw) {
    if (STOP_WORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= 10) break;
  }
  return out;
}

/** 生成用于快慢车道纠偏的轻量查询特征签名 */
export function buildRouteSignature(query: string): string {
  const keywords = extractAdaptiveKeywords(query).slice(0, 4).sort();
  if (keywords.length === 0) return "";
  return keywords.join("+");
}

function emptyStore(): AdaptiveRoutingStoreData {
  return {
    version: 1,
    updatedAt: Date.now(),
    skills: {},
    routeSignatures: {},
  };
}

/**
 * 可持久化自适应学习引擎（AdaptiveLearner）：
 * - 落盘 ~/.forkagent/adaptive-routing.json（零第三方依赖、原子写盘、向后兼容）
 * - 回路 A：记录 Skill 选用与成功/失败反馈，持续优化 L0 卡片、$补全与小脑技能路由排序
 * - 回路 B：观测快慢车道实际执行结果，对慢车道过度分配与快车道欠拟合做安全纠偏
 */
export class AdaptiveLearner {
  readonly filePath: string;
  private data: AdaptiveRoutingStoreData;
  private loaded = false;

  constructor(filePath?: string) {
    this.filePath = filePath ?? join(homedir(), ".forkagent", "adaptive-routing.json");
    this.data = emptyStore();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(
        readFileSync(this.filePath, "utf-8"),
      ) as Partial<AdaptiveRoutingStoreData>;
      if (parsed && typeof parsed === "object") {
        this.data = {
          version: 1,
          updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
          skills: parsed.skills && typeof parsed.skills === "object" ? parsed.skills : {},
          routeSignatures:
            parsed.routeSignatures && typeof parsed.routeSignatures === "object"
              ? parsed.routeSignatures
              : {},
        };
      }
    } catch {
      this.data = emptyStore();
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      this.data.updatedAt = Date.now();
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, "utf-8");
      renameSync(tmp, this.filePath);
    } catch {
      // 持久化失败静默降级，绝不影响主流程
    }
  }

  /** 记录一次技能触发或执行结果（selected / success / failure） */
  recordSkillUse(
    skillName: string,
    query: string,
    outcome: "selected" | "success" | "failure",
  ): void {
    const name = skillName.trim();
    if (!name) return;
    this.ensureLoaded();
    const rec = this.data.skills[name] ?? {
      hits: 0,
      successes: 0,
      failures: 0,
      lastUsedAt: 0,
      keywords: {},
    };
    const updateByOutcome: Record<"selected" | "success" | "failure", () => void> = {
      selected: () => {
        rec.hits++;
      },
      success: () => {
        rec.hits = Math.max(1, rec.hits);
        rec.successes++;
      },
      failure: () => {
        rec.failures++;
      },
    };
    updateByOutcome[outcome]();
    rec.lastUsedAt = Date.now();

    if (outcome !== "failure") {
      for (const kw of extractAdaptiveKeywords(query)) {
        rec.keywords[kw] = (rec.keywords[kw] ?? 0) + 1;
      }
      const entries = Object.entries(rec.keywords);
      if (entries.length > MAX_KEYWORDS_PER_SKILL) {
        entries.sort((a, b) => b[1] - a[1]);
        rec.keywords = Object.fromEntries(entries.slice(0, MAX_KEYWORDS_PER_SKILL));
      }
    }
    this.data.skills[name] = rec;
    this.persist();
  }

  /** 计算单个技能在当前查询下的自适应加权分（供 L0 卡片、$补全与 prefilterSkills 复用） */
  scoreSkill(skill: SkillMeta, query = ""): number {
    this.ensureLoaded();
    const rec = this.data.skills[skill.name];
    let score = (skill.confidence ?? 1.0) * 10;
    if (!rec) return score;

    const totalEval = rec.successes + rec.failures;
    const successRate = totalEval > 0 ? rec.successes / totalEval : 0.7;
    const recencyDays = Math.max(0, (Date.now() - rec.lastUsedAt) / (24 * 3600 * 1000));
    // 仅有正向使用/成功记录时才加近期热度，避免刚失败的技能因 recencyBoost 反而排到未失败技能前面
    const recencyBoost =
      rec.successes > 0 || (rec.hits > 0 && rec.failures === 0)
        ? Math.max(0, 6 - recencyDays * 0.4)
        : 0;

    score += Math.min(12, Math.log2(rec.hits + 1) * 4);
    score += (successRate - 0.5) * 10;
    score += recencyBoost;

    if (query.trim()) {
      for (const kw of extractAdaptiveKeywords(query)) {
        const kwHits = rec.keywords[kw];
        if (kwHits) score += Math.min(8, kwHits * 2.5);
      }
    }
    return Number(score.toFixed(2));
  }

  /** 按自适应权重对技能列表排序（不修改原数组） */
  rankSkills(skills: SkillMeta[], query = ""): SkillMeta[] {
    this.ensureLoaded();
    return [...skills].sort((a, b) => {
      const diff = this.scoreSkill(b, query) - this.scoreSkill(a, query);
      if (Math.abs(diff) > 0.01) return diff;
      return a.name.localeCompare(b.name);
    });
  }

  /**
   * 记录单轮快慢车道真实执行结果，自动沉淀纠偏信号：
   * - 慢车道 0 工具调用且回复很短 -> 记录 slowOverkill（累计 >=2 倾向快车道）
   * - 快车道发生工具错误或被拒绝 -> 记录 fastUnderfit（撤销快车道倾向）
   */
  recordRouteOutcome(
    query: string,
    lane: "fast" | "slow",
    outcome: { toolCalls: number; hadToolError: boolean; outputChars: number },
  ): void {
    const sig = buildRouteSignature(query);
    if (!sig) return;
    this.ensureLoaded();

    const isSlowOverkill =
      lane === "slow" && outcome.toolCalls === 0 && !outcome.hadToolError && outcome.outputChars <= 600;
    const isFastUnderfit = lane === "fast" && outcome.hadToolError;
    if (!isSlowOverkill && !isFastUnderfit) return;

    const rec = this.data.routeSignatures[sig] ?? {
      slowOverkill: 0,
      fastUnderfit: 0,
      updatedAt: 0,
    };
    if (isSlowOverkill) rec.slowOverkill++;
    if (isFastUnderfit) rec.fastUnderfit++;
    rec.updatedAt = Date.now();
    this.data.routeSignatures[sig] = rec;

    const keys = Object.keys(this.data.routeSignatures);
    if (keys.length > MAX_ROUTE_SIGNATURES) {
      keys.sort(
        (a, b) =>
          (this.data.routeSignatures[a]?.updatedAt ?? 0) -
          (this.data.routeSignatures[b]?.updatedAt ?? 0),
      );
      for (const k of keys.slice(0, keys.length - MAX_ROUTE_SIGNATURES)) {
        delete this.data.routeSignatures[k];
      }
    }
    this.persist();
  }

  /** 查询历史纠偏建议（安全保守：快车道一旦欠拟合立即回切慢车道；慢车道需多次 0 工具短答才降级快车道） */
  getRouteBias(query: string): "fast" | "slow" | null {
    const sig = buildRouteSignature(query);
    if (!sig) return null;
    this.ensureLoaded();
    const rec = this.data.routeSignatures[sig];
    if (!rec) return null;
    if (rec.fastUnderfit >= 1) {
      return "slow";
    }
    if (rec.slowOverkill >= 2) {
      return "fast";
    }
    return null;
  }

  getSummary(): AdaptiveLearnerSummary {
    this.ensureLoaded();
    const topSkills = Object.entries(this.data.skills)
      .map(([name, rec]) => {
        const evals = rec.successes + rec.failures;
        return {
          name,
          hits: rec.hits,
          successRate: evals > 0 ? Number((rec.successes / evals).toFixed(2)) : 1,
          lastUsedAt: rec.lastUsedAt,
        };
      })
      .sort((a, b) => b.hits - a.hits || b.lastUsedAt - a.lastUsedAt)
      .slice(0, 8);

    let fastBiasCount = 0;
    let slowBiasCount = 0;
    for (const rec of Object.values(this.data.routeSignatures)) {
      if (rec.fastUnderfit >= 1 && rec.fastUnderfit >= rec.slowOverkill) {
        slowBiasCount++;
      } else if (rec.slowOverkill >= 2 && rec.fastUnderfit === 0) {
        fastBiasCount++;
      }
    }

    return {
      filePath: this.filePath,
      trackedSkills: Object.keys(this.data.skills).length,
      trackedRouteSignatures: Object.keys(this.data.routeSignatures).length,
      topSkills,
      fastBiasCount,
      slowBiasCount,
    };
  }

  reset(): void {
    this.loaded = true;
    this.data = emptyStore();
    this.persist();
  }
}
