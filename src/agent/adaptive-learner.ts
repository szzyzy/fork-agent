import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getGlobalDataPath, getProjectDataDir } from "../paths.ts";
import {
  computeHalfLifeDecay,
  extractTextTerms,
  jaccardSimilarity,
} from "../text/search-primitives.ts";
import type { SkillMeta } from "./skills.ts";

export type SkillManualOverride = "pin" | "mute";

export interface SkillAdaptiveRecord {
  hits: number;
  successes: number;
  failures: number;
  /** 最近连续结果：正数=连胜，负数=连败（用于连续失误熔断，防一根筋） */
  recentStreak: number;
  lastUsedAt: number;
  /** 人工显式纠偏（pin 置顶 / mute 屏蔽） */
  override?: SkillManualOverride;
  /** 与该技能高频共现的查询关键词及出现次数 */
  keywords: Record<string, number>;
}

export interface RouteBiasRecord {
  /** 慢车道 1 步 0 工具短答次数 */
  slowOverkill: number;
  /** 快车道欠拟合次数 */
  fastUnderfit: number;
  /** 最近一次快车道欠拟合时间戳（用于冷却恢复，避免单次偶然报错永久锁死慢车道） */
  lastUnderfitAt?: number;
  updatedAt: number;
}

export interface AdaptiveRoutingStoreData {
  version: 2;
  updatedAt: number;
  envTags: string[];
  skills: Record<string, SkillAdaptiveRecord>;
  routeSignatures: Record<string, RouteBiasRecord>;
}

/** 脱敏便携导出包：不含任何本机绝对路径、密钥或原始对话，可安全跨机/团队复制 */
export interface PortableAdaptiveBundle {
  format: "forkagent-adaptive-bundle";
  version: 2;
  exportedAt: string;
  envTags: string[];
  skills: Record<string, SkillAdaptiveRecord>;
  routeSignatures: Record<string, RouteBiasRecord>;
}

export interface AdaptiveLearnerSummary {
  globalFilePath: string;
  projectFilePath?: string;
  envTags: string[];
  trackedSkills: number;
  trackedRouteSignatures: number;
  topSkills: Array<{
    name: string;
    hits: number;
    successRate: number;
    recentStreak: number;
    override?: SkillManualOverride;
    lastUsedAt: number;
  }>;
  fastBiasCount: number;
  slowBiasCount: number;
}

export interface AdaptiveLearnerOptions {
  /** 当前项目根目录（传入后自动启用 <cwd>/.forkagent/adaptive-routing.json 项目层隔离） */
  cwd?: string;
  globalFilePath?: string;
  projectFilePath?: string;
}

const MAX_KEYWORDS_PER_SKILL = 24;
const MAX_ROUTE_SIGNATURES = 120;
const HALF_LIFE_DAYS = 14;
const UNDERFIT_COOLDOWN_MS = 7 * 24 * 3600 * 1000;
const ROUTE_SIMILARITY_THRESHOLD = 0.45;
const ROUTE_OVERLAP_THRESHOLD = 0.6;
const ROUTE_MIN_SHARED_TERMS = 2;

const ENV_MARKERS: Array<{ file: string; tag: string }> = [
  { file: "bun.lock", tag: "bun" },
  { file: "bun.lockb", tag: "bun" },
  { file: "package.json", tag: "node" },
  { file: "tsconfig.json", tag: "typescript" },
  { file: "go.mod", tag: "go" },
  { file: "Cargo.toml", tag: "rust" },
  { file: "pyproject.toml", tag: "python" },
  { file: "requirements.txt", tag: "python" },
  { file: ".git", tag: "git" },
];

/** 0ms 轻量探测当前 CLI 工作区技术栈特征（用于冷启动加权与便携包元信息） */
export function detectCliEnvironment(cwd?: string): string[] {
  if (!cwd) return [];
  const root = resolve(cwd);
  const tags = new Set<string>();
  for (const m of ENV_MARKERS) {
    if (existsSync(join(root, m.file))) {
      tags.add(m.tag);
    }
  }
  return [...tags].sort();
}

/** 从自然语言查询中提取稳定的中英文关键词特征（英文词元 + 中文滑动 bigram，避免正则硬切跨词碎片化） */
export function extractAdaptiveKeywords(text: string): string[] {
  return extractTextTerms(text, { maxTerms: 10 });
}

/** 生成用于快慢车道纠偏的轻量查询特征签名 */
export function buildRouteSignature(query: string): string {
  const keywords = extractAdaptiveKeywords(query).sort();
  if (keywords.length === 0) return "";
  return keywords.join("+");
}

function findMatchingRouteBiasRecord(
  store: AdaptiveRoutingStoreData | null,
  exactSig: string,
  queryTerms: readonly string[],
): RouteBiasRecord | null {
  if (!store) return null;
  const exact = store.routeSignatures[exactSig];
  if (exact) return exact;
  if (queryTerms.length < ROUTE_MIN_SHARED_TERMS) return null;

  const querySet = new Set(queryTerms);
  let bestRec: RouteBiasRecord | null = null;
  let bestScore = 0;

  for (const [sig, rec] of Object.entries(store.routeSignatures)) {
    const sigTerms = sig.split("+").filter(Boolean);
    if (sigTerms.length === 0) continue;
    let shared = 0;
    for (const t of sigTerms) {
      if (querySet.has(t)) shared++;
    }
    if (shared < ROUTE_MIN_SHARED_TERMS) continue;
    const jaccard = jaccardSimilarity(querySet, sigTerms);
    const overlap = shared / Math.min(querySet.size, sigTerms.length);
    const matched =
      jaccard >= ROUTE_SIMILARITY_THRESHOLD ||
      (shared >= 3 && overlap >= ROUTE_OVERLAP_THRESHOLD);
    const score = Math.max(jaccard, overlap * 0.9);
    if (matched && score > bestScore) {
      bestScore = score;
      bestRec = rec;
    }
  }
  return bestRec;
}

function emptyStore(envTags: string[] = []): AdaptiveRoutingStoreData {
  return {
    version: 2,
    updatedAt: Date.now(),
    envTags,
    skills: {},
    routeSignatures: {},
  };
}

function normalizeSkillRecord(raw: Partial<SkillAdaptiveRecord>): SkillAdaptiveRecord {
  return {
    hits: typeof raw.hits === "number" ? Math.max(0, raw.hits) : 0,
    successes: typeof raw.successes === "number" ? Math.max(0, raw.successes) : 0,
    failures: typeof raw.failures === "number" ? Math.max(0, raw.failures) : 0,
    recentStreak: typeof raw.recentStreak === "number" ? raw.recentStreak : 0,
    lastUsedAt: typeof raw.lastUsedAt === "number" ? raw.lastUsedAt : 0,
    ...(raw.override === "pin" || raw.override === "mute" ? { override: raw.override } : {}),
    keywords: raw.keywords && typeof raw.keywords === "object" ? { ...raw.keywords } : {},
  };
}

function loadStoreFile(filePath: string, fallbackEnvTags: string[]): AdaptiveRoutingStoreData {
  if (!existsSync(filePath)) return emptyStore(fallbackEnvTags);
  try {
    const parsed = JSON.parse(
      readFileSync(filePath, "utf-8"),
    ) as Partial<AdaptiveRoutingStoreData>;
    const skills: Record<string, SkillAdaptiveRecord> = {};
    if (parsed.skills && typeof parsed.skills === "object") {
      for (const [k, v] of Object.entries(parsed.skills)) {
        if (v && typeof v === "object") skills[k] = normalizeSkillRecord(v);
      }
    }
    const routeSignatures: Record<string, RouteBiasRecord> = {};
    if (parsed.routeSignatures && typeof parsed.routeSignatures === "object") {
      for (const [k, v] of Object.entries(parsed.routeSignatures)) {
        if (v && typeof v === "object") {
          routeSignatures[k] = {
            slowOverkill: typeof v.slowOverkill === "number" ? v.slowOverkill : 0,
            fastUnderfit: typeof v.fastUnderfit === "number" ? v.fastUnderfit : 0,
            ...(typeof v.lastUnderfitAt === "number" ? { lastUnderfitAt: v.lastUnderfitAt } : {}),
            updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : Date.now(),
          };
        }
      }
    }
    return {
      version: 2,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      envTags: Array.isArray(parsed.envTags)
        ? parsed.envTags.filter((x): x is string => typeof x === "string")
        : fallbackEnvTags,
      skills,
      routeSignatures,
    };
  } catch {
    return emptyStore(fallbackEnvTags);
  }
}

function saveStoreFile(filePath: string, data: AdaptiveRoutingStoreData): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    data.updatedAt = Date.now();
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
    renameSync(tmp, filePath);
  } catch {
    // 持久化失败静默降级，绝不影响主流程
  }
}

function decayFactor(lastTs: number, nowMs: number): number {
  return computeHalfLifeDecay(lastTs, nowMs, HALF_LIFE_DAYS);
}

function mergeSkillRecords(
  base: SkillAdaptiveRecord | undefined,
  incoming: SkillAdaptiveRecord,
): SkillAdaptiveRecord {
  if (!base) return normalizeSkillRecord(incoming);
  const mergedKw: Record<string, number> = { ...base.keywords };
  for (const [k, v] of Object.entries(incoming.keywords)) {
    mergedKw[k] = (mergedKw[k] ?? 0) + v;
  }
  const topKw = Object.entries(mergedKw)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_KEYWORDS_PER_SKILL);
  const newer = incoming.lastUsedAt >= base.lastUsedAt ? incoming : base;
  return {
    hits: base.hits + incoming.hits,
    successes: base.successes + incoming.successes,
    failures: base.failures + incoming.failures,
    recentStreak: newer.recentStreak,
    lastUsedAt: Math.max(base.lastUsedAt, incoming.lastUsedAt),
    ...(incoming.override ?? base.override
      ? { override: incoming.override ?? base.override }
      : {}),
    keywords: Object.fromEntries(topKw),
  };
}

/**
 * 可持久化、双层隔离、防一根筋、可复制的自适应学习引擎（AdaptiveLearner）：
 * - 双层作用域：项目层 (<cwd>/.forkagent/adaptive-routing.json，2x 权重) + 全局层 (~/.forkagent/adaptive-routing.json，1x 权重)
 * - 防一根筋：14 天时间半衰期 + 连续失误熔断 + 7 天欠拟合冷却恢复 + pin/mute 人工纠偏
 * - CLI 环境感知：自动识别当前项目技术栈特征，冷启动更准
 * - 可复制性：纯脱敏 JSON 导出/无损合并导入，支持跨机与团队共享
 */
export class AdaptiveLearner {
  readonly filePath: string;
  readonly projectFilePath?: string;
  readonly envTags: string[];

  private globalData: AdaptiveRoutingStoreData;
  private projectData: AdaptiveRoutingStoreData | null = null;
  private loaded = false;

  constructor(options?: string | AdaptiveLearnerOptions) {
    const opts: AdaptiveLearnerOptions =
      typeof options === "string" ? { globalFilePath: options } : (options ?? {});
    this.filePath =
      opts.globalFilePath ?? getGlobalDataPath("adaptive-routing.json");
    this.projectFilePath =
      opts.projectFilePath ??
      (opts.cwd ? getProjectDataDir(opts.cwd, "adaptive-routing.json") : undefined);
    this.envTags = detectCliEnvironment(opts.cwd);
    this.globalData = emptyStore(this.envTags);
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.globalData = loadStoreFile(this.filePath, this.envTags);
    if (this.projectFilePath) {
      this.projectData = loadStoreFile(this.projectFilePath, this.envTags);
      if (this.envTags.length > 0) this.projectData.envTags = this.envTags;
    }
  }

  private persist(target: "both" | "project" | "global" = "both"): void {
    if (target === "both" || target === "global") {
      saveStoreFile(this.filePath, this.globalData);
    }
    if ((target === "both" || target === "project") && this.projectFilePath && this.projectData) {
      saveStoreFile(this.projectFilePath, this.projectData);
    }
  }

  private applySkillUseToStore(
    store: AdaptiveRoutingStoreData,
    name: string,
    query: string,
    outcome: "selected" | "success" | "failure",
  ): void {
    const rec = store.skills[name] ?? {
      hits: 0,
      successes: 0,
      failures: 0,
      recentStreak: 0,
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
        rec.recentStreak = rec.recentStreak >= 0 ? rec.recentStreak + 1 : 1;
      },
      failure: () => {
        rec.failures++;
        rec.recentStreak = rec.recentStreak <= 0 ? rec.recentStreak - 1 : -1;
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
    store.skills[name] = rec;
  }

  /** 记录一次技能触发或执行结果（同步沉淀到项目层与全局层） */
  recordSkillUse(
    skillName: string,
    query: string,
    outcome: "selected" | "success" | "failure",
  ): void {
    const name = skillName.trim();
    if (!name) return;
    this.ensureLoaded();
    this.applySkillUseToStore(this.globalData, name, query, outcome);
    if (this.projectData) {
      this.applySkillUseToStore(this.projectData, name, query, outcome);
    }
    this.persist("both");
  }

  /** 人工显式纠偏技能优先级：pin（置顶）/ mute（屏蔽）/ clear（取消覆盖） */
  setSkillOverride(
    skillName: string,
    override: SkillManualOverride | null,
    scope: "project" | "global" = this.projectData ? "project" : "global",
  ): void {
    const name = skillName.trim();
    if (!name) return;
    this.ensureLoaded();
    const targetStore =
      scope === "project" && this.projectData ? this.projectData : this.globalData;
    const rec = targetStore.skills[name] ?? {
      hits: 0,
      successes: 0,
      failures: 0,
      recentStreak: 0,
      lastUsedAt: Date.now(),
      keywords: {},
    };
    if (override) {
      rec.override = override;
    } else {
      delete rec.override;
    }
    targetStore.skills[name] = rec;
    this.persist(scope === "project" && this.projectData ? "project" : "global");
  }

  private scoreRecordDelta(
    rec: SkillAdaptiveRecord,
    queryKeywords: string[],
    nowMs: number,
  ): number {
    if (rec.override === "mute") return -100;
    let delta = rec.override === "pin" ? 40 : 0;

    // 连续失误熔断：最近连续失败 >= 2 次直接大幅降权，绝不死赖榜首
    if (rec.recentStreak <= -2) {
      return delta - 25;
    }

    const decay = decayFactor(rec.lastUsedAt, nowMs);
    const totalEval = rec.successes + rec.failures;
    const successRate = totalEval > 0 ? rec.successes / totalEval : 0.7;
    const recencyBoost =
      rec.successes > 0 || (rec.hits > 0 && rec.failures === 0) ? 6 * decay : 0;

    delta += Math.min(12, Math.log2(rec.hits + 1) * 4) * decay;
    delta += (successRate - 0.5) * 10;
    delta += recencyBoost;

    for (const kw of queryKeywords) {
      const kwHits = rec.keywords[kw];
      if (kwHits) delta += Math.min(8, kwHits * 2.5) * decay;
    }
    return delta;
  }

  private scoreSkillWithKeywords(
    skill: SkillMeta,
    queryKeywords: readonly string[],
    nowMs: number,
  ): number {
    let score = (skill.confidence ?? 1.0) * 10;

    // 冷启动 CLI 环境感知：描述或名称命中当前工作区技术栈特征时给予轻度加成
    if (this.envTags.length > 0) {
      const text = `${skill.name} ${skill.description}`.toLowerCase();
      for (const tag of this.envTags) {
        if (text.includes(tag)) {
          score += 2;
          break;
        }
      }
    }

    const projRec = this.projectData?.skills[skill.name];
    const globRec = this.globalData.skills[skill.name];

    if (projRec?.override === "mute" || (!projRec?.override && globRec?.override === "mute")) {
      return -100;
    }
    if (projRec) {
      score += this.scoreRecordDelta(projRec, queryKeywords as string[], nowMs) * 2.0;
    }
    if (globRec) {
      score += this.scoreRecordDelta(globRec, queryKeywords as string[], nowMs) * 1.0;
    }
    return Number(score.toFixed(2));
  }

  /** 计算单个技能在当前项目与查询下的自适应加权分（项目层 2x + 全局层 1x + 环境栈匹配） */
  scoreSkill(skill: SkillMeta, query = "", nowMs = Date.now()): number {
    this.ensureLoaded();
    const queryKeywords = query.trim() ? extractAdaptiveKeywords(query) : [];
    return this.scoreSkillWithKeywords(skill, queryKeywords, nowMs);
  }

  /** 按自适应权重对技能列表排序（不修改原数组，Schwartzian 预计算避免 sort 比较器内重复分词） */
  rankSkills(skills: SkillMeta[], query = "", nowMs = Date.now()): SkillMeta[] {
    this.ensureLoaded();
    const queryKeywords = query.trim() ? extractAdaptiveKeywords(query) : [];
    const scored = skills.map((skill) => ({
      skill,
      score: this.scoreSkillWithKeywords(skill, queryKeywords, nowMs),
    }));
    scored.sort((a, b) => {
      const diff = b.score - a.score;
      if (Math.abs(diff) > 0.01) return diff;
      return a.skill.name.localeCompare(b.skill.name);
    });
    return scored.map((entry) => entry.skill);
  }

  private applyRouteOutcomeToStore(
    store: AdaptiveRoutingStoreData,
    sig: string,
    isSlowOverkill: boolean,
    isFastUnderfit: boolean,
    nowMs: number,
  ): void {
    const rec = store.routeSignatures[sig] ?? {
      slowOverkill: 0,
      fastUnderfit: 0,
      updatedAt: 0,
    };
    if (isSlowOverkill) rec.slowOverkill++;
    if (isFastUnderfit) {
      rec.fastUnderfit++;
      rec.lastUnderfitAt = nowMs;
    }
    rec.updatedAt = nowMs;
    store.routeSignatures[sig] = rec;

    const keys = Object.keys(store.routeSignatures);
    if (keys.length > MAX_ROUTE_SIGNATURES) {
      keys.sort(
        (a, b) =>
          (store.routeSignatures[a]?.updatedAt ?? 0) -
          (store.routeSignatures[b]?.updatedAt ?? 0),
      );
      for (const k of keys.slice(0, keys.length - MAX_ROUTE_SIGNATURES)) {
        delete store.routeSignatures[k];
      }
    }
  }

  /** 记录单轮快慢车道真实执行结果（同步更新项目层与全局层；外部工具错误不误判为快车道欠拟合） */
  recordRouteOutcome(
    query: string,
    lane: "fast" | "slow",
    outcome: {
      toolCalls: number;
      hadToolError: boolean;
      outputChars: number;
      /** 区分外部环境/路径错误（external）与模型参数/能力欠拟合（model），避免误锁慢车道 */
      toolErrorKind?: "model" | "external";
      /** 快车道触发了自动升档（如只读权限不足或明确能力不足） */
      escalated?: boolean;
    },
    nowMs = Date.now(),
  ): void {
    const sig = buildRouteSignature(query);
    if (!sig) return;
    this.ensureLoaded();

    const isSlowOverkill =
      lane === "slow" &&
      outcome.toolCalls === 0 &&
      !outcome.hadToolError &&
      outcome.outputChars <= 600;
    const isFastUnderfit =
      lane === "fast" &&
      (outcome.escalated === true ||
        (outcome.hadToolError && outcome.toolErrorKind !== "external"));
    if (!isSlowOverkill && !isFastUnderfit) return;

    this.applyRouteOutcomeToStore(
      this.globalData,
      sig,
      isSlowOverkill,
      isFastUnderfit,
      nowMs,
    );
    if (this.projectData) {
      this.applyRouteOutcomeToStore(
        this.projectData,
        sig,
        isSlowOverkill,
        isFastUnderfit,
        nowMs,
      );
    }
    this.persist("both");
  }

  /**
   * 查询历史纠偏建议（优先项目层，回退全局层；带 7 天欠拟合冷却与净分恢复，绝不永久锁死）：
   * - 近期（7 天内）发生过快车道欠拟合且净分未反转 -> 保守回切 slow
   * - 冷却期已过或慢车道连续 overkill 显著超过 underfit（>= underfit + 2） -> 恢复 fast
   */
  getRouteBias(query: string, nowMs = Date.now()): "fast" | "slow" | null {
    const sig = buildRouteSignature(query);
    if (!sig) return null;
    this.ensureLoaded();
    const queryTerms = extractAdaptiveKeywords(query);
    const rec =
      findMatchingRouteBiasRecord(this.projectData, sig, queryTerms) ??
      findMatchingRouteBiasRecord(this.globalData, sig, queryTerms);
    if (!rec) return null;

    const underfitActive =
      rec.fastUnderfit >= 1 &&
      nowMs - (rec.lastUnderfitAt ?? rec.updatedAt) < UNDERFIT_COOLDOWN_MS;
    if (underfitActive && rec.slowOverkill < rec.fastUnderfit + 3) {
      return "slow";
    }
    if (rec.slowOverkill >= Math.max(2, rec.fastUnderfit + 2)) {
      return "fast";
    }
    return null;
  }

  /** 导出脱敏便携包（不含本机路径、密钥或对话原文，可直接复制到其他机器或团队共享） */
  exportPortable(
    scope: "project" | "global" | "merged" = "merged",
  ): PortableAdaptiveBundle {
    this.ensureLoaded();
    const pickMerged = (): AdaptiveRoutingStoreData => {
      if (scope === "project" && this.projectData) return this.projectData;
      if (scope === "global" || !this.projectData) return this.globalData;
      const mergedSkills: Record<string, SkillAdaptiveRecord> = {};
      for (const [k, v] of Object.entries(this.globalData.skills)) {
        mergedSkills[k] = normalizeSkillRecord(v);
      }
      for (const [k, v] of Object.entries(this.projectData.skills)) {
        mergedSkills[k] = mergeSkillRecords(mergedSkills[k], v);
      }
      const mergedRoutes: Record<string, RouteBiasRecord> = {
        ...this.globalData.routeSignatures,
        ...this.projectData.routeSignatures,
      };
      return {
        version: 2,
        updatedAt: Date.now(),
        envTags: [...new Set([...this.envTags, ...this.projectData.envTags])],
        skills: mergedSkills,
        routeSignatures: mergedRoutes,
      };
    };

    const src = pickMerged();
    return {
      format: "forkagent-adaptive-bundle",
      version: 2,
      exportedAt: new Date().toISOString(),
      envTags: [...src.envTags],
      skills: src.skills,
      routeSignatures: src.routeSignatures,
    };
  }

  exportToFile(
    outPath: string,
    scope: "project" | "global" | "merged" = "merged",
  ): PortableAdaptiveBundle {
    const bundle = this.exportPortable(scope);
    const abs = resolve(outPath);
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(bundle, null, 2)}\n`, "utf-8");
    renameSync(tmp, abs);
    return bundle;
  }

  /** 从脱敏便携包导入学习经验（默认无损合并 merge，也可 replace 替换） */
  importFromFile(
    inPath: string,
    opts?: { mode?: "merge" | "replace"; scope?: "project" | "global" | "both" },
  ): { skillsImported: number; routesImported: number } {
    const abs = resolve(inPath);
    const parsed = JSON.parse(
      readFileSync(abs, "utf-8"),
    ) as Partial<PortableAdaptiveBundle>;
    if (!parsed || typeof parsed !== "object" || !parsed.skills) {
      throw new Error("无效的自适应学习包格式（缺少 skills 字段）");
    }
    this.ensureLoaded();
    const mode = opts?.mode ?? "merge";
    const scope = opts?.scope ?? (this.projectData ? "project" : "global");

    const applyTo = (target: AdaptiveRoutingStoreData) => {
      if (mode === "replace") {
        target.skills = {};
        target.routeSignatures = {};
      }
      for (const [k, v] of Object.entries(parsed.skills ?? {})) {
        if (!v || typeof v !== "object") continue;
        target.skills[k] =
          mode === "replace"
            ? normalizeSkillRecord(v)
            : mergeSkillRecords(target.skills[k], normalizeSkillRecord(v));
      }
      for (const [k, v] of Object.entries(parsed.routeSignatures ?? {})) {
        if (!v || typeof v !== "object") continue;
        const prev = target.routeSignatures[k];
        target.routeSignatures[k] =
          mode === "replace" || !prev
            ? {
                slowOverkill: typeof v.slowOverkill === "number" ? v.slowOverkill : 0,
                fastUnderfit: typeof v.fastUnderfit === "number" ? v.fastUnderfit : 0,
                ...(typeof v.lastUnderfitAt === "number" ? { lastUnderfitAt: v.lastUnderfitAt } : {}),
                updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : Date.now(),
              }
            : {
                slowOverkill: prev.slowOverkill + (v.slowOverkill ?? 0),
                fastUnderfit: prev.fastUnderfit + (v.fastUnderfit ?? 0),
                ...(Math.max(prev.lastUnderfitAt ?? 0, v.lastUnderfitAt ?? 0) > 0
                  ? { lastUnderfitAt: Math.max(prev.lastUnderfitAt ?? 0, v.lastUnderfitAt ?? 0) }
                  : {}),
                updatedAt: Math.max(prev.updatedAt, v.updatedAt ?? 0),
              };
      }
    };

    if (scope === "global" || scope === "both") applyTo(this.globalData);
    if ((scope === "project" || scope === "both") && this.projectData) {
      applyTo(this.projectData);
    }
    this.persist(scope === "both" ? "both" : scope === "project" && this.projectData ? "project" : "global");

    return {
      skillsImported: Object.keys(parsed.skills ?? {}).length,
      routesImported: Object.keys(parsed.routeSignatures ?? {}).length,
    };
  }

  getSummary(): AdaptiveLearnerSummary {
    this.ensureLoaded();
    const merged = this.exportPortable("merged");
    const topSkills = Object.entries(merged.skills)
      .map(([name, rec]) => {
        const evals = rec.successes + rec.failures;
        return {
          name,
          hits: rec.hits,
          successRate: evals > 0 ? Number((rec.successes / evals).toFixed(2)) : 1,
          recentStreak: rec.recentStreak,
          ...(rec.override ? { override: rec.override } : {}),
          lastUsedAt: rec.lastUsedAt,
        };
      })
      .sort((a, b) => b.hits - a.hits || b.lastUsedAt - a.lastUsedAt)
      .slice(0, 8);

    let fastBiasCount = 0;
    let slowBiasCount = 0;
    const nowMs = Date.now();
    for (const sig of Object.keys(merged.routeSignatures)) {
      const bias = this.getRouteBias(sig.replace(/\+/g, " "), nowMs);
      if (bias === "fast") fastBiasCount++;
      else if (bias === "slow") slowBiasCount++;
    }

    return {
      globalFilePath: this.filePath,
      ...(this.projectFilePath ? { projectFilePath: this.projectFilePath } : {}),
      envTags: this.envTags,
      trackedSkills: Object.keys(merged.skills).length,
      trackedRouteSignatures: Object.keys(merged.routeSignatures).length,
      topSkills,
      fastBiasCount,
      slowBiasCount,
    };
  }

  reset(scope: "both" | "project" | "global" = "both"): void {
    this.ensureLoaded();
    if (scope === "both" || scope === "global") {
      this.globalData = emptyStore(this.envTags);
    }
    if ((scope === "both" || scope === "project") && this.projectData) {
      this.projectData = emptyStore(this.envTags);
    }
    this.persist(scope);
  }
}
