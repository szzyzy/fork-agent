/**
 * 零依赖中英文混合文本特征、相似度与时间衰减原语（基础算法层）
 *
 * 严格位于无环分层最底层，供 memory/、agent/、tools/ 共同复用，
 * 消除各模块重复手写正则分词、停用词表与半衰期衰减公式。
 */

export const DEFAULT_STOP_WORDS = new Set<string>([
  // 中文高频虚词与口语前缀
  "的",
  "了",
  "是",
  "在",
  "我",
  "你",
  "他",
  "她",
  "它",
  "们",
  "帮我",
  "帮忙",
  "一下",
  "看看",
  "请",
  "麻烦",
  "给我",
  "用",
  "来做",
  "这个",
  "那个",
  "一个",
  "一些",
  "可以",
  "需要",
  "如何",
  "怎么",
  "什么",
  "哪些",
  // 英文高频停用词
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "have",
  "are",
  "was",
  "were",
  "been",
  "will",
  "can",
  "could",
  "should",
  "would",
  "into",
  "about",
  "skill",
]);

export interface ExtractTermsOptions {
  maxTerms?: number;
  stopWords?: ReadonlySet<string>;
  /** 是否保留中文连续词元本身（除 bigram 外）用于短词精确匹配，默认 false */
  includeWholeCjk?: boolean;
}

/**
 * 统一中英文混合分词：
 * - 英文/数字/标识符按词提取（长度 >= 2）
 * - 中文连续片段按滑动 2-gram 切片（解决正则硬切 2~4 字导致的跨词碎片化）
 * - 自动过滤停用词并去重保序
 */
export function extractTextTerms(
  text: string,
  options?: ExtractTermsOptions,
): string[] {
  const lower = text.toLowerCase();
  const stopWords = options?.stopWords ?? DEFAULT_STOP_WORDS;
  const maxTerms = options?.maxTerms ?? 64;
  const includeWholeCjk = options?.includeWholeCjk ?? false;

  const out: string[] = [];
  const seen = new Set<string>();

  const push = (tok: string): boolean => {
    if (!tok || stopWords.has(tok) || seen.has(tok)) return false;
    seen.add(tok);
    out.push(tok);
    return out.length >= maxTerms;
  };

  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_.-]{1,}/g)) {
    const tok = m[0]!.replace(/^[._-]+|[._-]+$/g, "");
    if (tok.length >= 2 && push(tok)) return out;
  }

  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0]!;
    if (seg.length === 1) continue;
    if (includeWholeCjk && seg.length <= 4) {
      if (push(seg)) return out;
    }
    for (let i = 0; i < seg.length - 1; i++) {
      const bg = seg.slice(i, i + 2);
      if (push(bg)) return out;
    }
  }

  return out;
}

/**
 * 归一化文本用于近重复比对：转小写、去除空白与常见中英文标点
 */
export function normalizeComparableText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s,，。！？；;、:："'`()（）\[\]【】{}<>《》\-—_~·•]+/g, "");
}

/**
 * 提取文本中的数值/版本号指纹（用于防止把“阈值 80%”与“阈值 100%”这类事实变更误合并为重复记忆）
 */
export function extractNumericTokens(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[^\d.])(\d+(?:\.\d+)*%?)/g)) {
    if (m[1]) out.add(m[1]);
  }
  return [...out].sort();
}

/**
 * 计算两个集合的 Jaccard 相似度（0 ~ 1）
 */
export function jaccardSimilarity(
  a: Iterable<string>,
  b: Iterable<string>,
): number {
  const setA = a instanceof Set ? a : new Set(a);
  const setB = b instanceof Set ? b : new Set(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const item of smaller) {
    if (larger.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function toCharBigrams(normText: string): Set<string> {
  const grams = new Set<string>();
  if (normText.length <= 2) {
    if (normText) grams.add(normText);
    return grams;
  }
  for (let i = 0; i < normText.length - 1; i++) {
    grams.add(normText.slice(i, i + 2));
  }
  return grams;
}

/**
 * 计算两段中英文短文本的综合相似度（0 ~ 1）：
 * 融合归一化字符 2-gram Jaccard（0.65）与词元 Jaccard（0.35），兼顾中文语序与英文词汇匹配。
 */
export function computeTextSimilarity(a: string, b: string): number {
  const normA = normalizeComparableText(a);
  const normB = normalizeComparableText(b);
  if (!normA && !normB) return 1;
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const charSim = jaccardSimilarity(toCharBigrams(normA), toCharBigrams(normB));
  const termsA = extractTextTerms(a, { maxTerms: 48 });
  const termsB = extractTextTerms(b, { maxTerms: 48 });
  if (termsA.length === 0 || termsB.length === 0) {
    return charSim;
  }
  const termSim = jaccardSimilarity(termsA, termsB);
  return Number((charSim * 0.65 + termSim * 0.35).toFixed(4));
}

/**
 * 计算查询词元在目标文档中的覆盖度得分（0 ~ 1.5）：
 * 兼顾「命中的不同查询词比例（覆盖度）」与「标题/标签等短文本紧凑度」，弥补 SQLite LIKE 无排序的缺陷。
 */
export function computeTermOverlapScore(
  queryTerms: readonly string[],
  docText: string,
): number {
  if (queryTerms.length === 0 || !docText) return 0;
  const lowerDoc = docText.toLowerCase();
  let matched = 0;
  for (const term of queryTerms) {
    if (lowerDoc.includes(term)) {
      matched++;
    }
  }
  if (matched === 0) return 0;
  const coverage = matched / queryTerms.length;
  const densityBonus = Math.min(0.5, matched * 0.1);
  return Number((coverage + densityBonus).toFixed(4));
}

/**
 * 统一指数时间半衰期衰减函数（返回 0 ~ 1）：
 * `0.5 ^ (ageDays / halfLifeDays)`
 */
export function computeHalfLifeDecay(
  timestampMs: number,
  nowMs: number,
  halfLifeDays: number,
): number {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 0.5;
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0) return 1;
  const ageDays = Math.max(0, (nowMs - timestampMs) / (24 * 3600 * 1000));
  return Math.pow(0.5, ageDays / halfLifeDays);
}

export interface Bm25Field {
  text: string;
  weight: number;
}

export interface Bm25Document {
  id: string;
  fields: Bm25Field[];
}

/**
 * 提取保留词频（TF）的中英文混合词元序列（英文词元 + 中文滑动 2-gram，过滤停用词）
 */
function extractTermFrequencies(
  text: string,
  stopWords: ReadonlySet<string> = DEFAULT_STOP_WORDS,
): { counts: Map<string, number>; length: number } {
  const lower = text.toLowerCase();
  const counts = new Map<string, number>();
  let length = 0;

  const add = (tok: string) => {
    if (!tok || stopWords.has(tok)) return;
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
    length++;
  };

  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_-]{1,}/g)) {
    add(m[0]!);
  }
  for (const m of lower.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const seg = m[0]!;
    for (let i = 0; i < seg.length - 1; i++) {
      add(seg.slice(i, i + 2));
    }
  }
  return { counts, length };
}

/**
 * 零依赖多字段 BM25 检索打分器（含平滑 IDF 与文档长度归一化）：
 * 解决朴素命中计数中“高频通用词权重过高、超长描述天然霸榜”的问题。
 */
export function scoreBm25Documents(
  documents: readonly Bm25Document[],
  query: string,
  options?: { k1?: number; b?: number },
): Map<string, number> {
  const scores = new Map<string, number>();
  if (documents.length === 0) return scores;

  const queryTerms = extractTextTerms(query, { maxTerms: 48 });
  if (queryTerms.length === 0) {
    for (const doc of documents) scores.set(doc.id, 0);
    return scores;
  }

  const k1 = options?.k1 ?? 1.2;
  const b = options?.b ?? 0.75;
  const N = documents.length;

  const docStats: Array<{
    id: string;
    tf: Map<string, number>;
    dl: number;
  }> = [];
  const df = new Map<string, number>();
  let totalDl = 0;

  for (const doc of documents) {
    const tf = new Map<string, number>();
    let dl = 0;
    for (const field of doc.fields) {
      const { counts, length } = extractTermFrequencies(field.text);
      dl += length;
      for (const [tok, cnt] of counts) {
        tf.set(tok, (tf.get(tok) ?? 0) + cnt * field.weight);
      }
    }
    totalDl += dl;
    for (const tok of tf.keys()) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    docStats.push({ id: doc.id, tf, dl });
  }

  const avgDl = Math.max(1, totalDl / N);

  for (const doc of docStats) {
    let score = 0;
    const normFactor = 1 - b + (b * doc.dl) / avgDl;
    for (const qTerm of queryTerms) {
      const freq = doc.tf.get(qTerm) ?? 0;
      if (freq <= 0) continue;
      const docFreq = df.get(qTerm) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((freq * (k1 + 1)) / (freq + k1 * normFactor));
    }
    scores.set(doc.id, Number(score.toFixed(4)));
  }

  return scores;
}
