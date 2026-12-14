import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getForkAgentHome } from "../embedded-assets.ts";
import {
  normalizeModelProfileKey,
  type ModelProfile,
  type ModelProfileL0,
  type ModelProfileL1,
  type ModelProfileL2,
} from "../llm/model-probe.ts";

export interface ModelProfileStoreData {
  version: 1;
  updatedAt: number;
  profiles: Record<string, ModelProfile>;
}

export function getDefaultModelProfilesPath(): string {
  return join(getForkAgentHome(), "model-profiles.json");
}

function isValidL1(val: unknown): val is ModelProfileL1 {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const o = val as Record<string, unknown>;
  return (
    (o.toolCalling === "native" || o.toolCalling === "loose" || o.toolCalling === "none") &&
    typeof o.parallelTools === "boolean" &&
    typeof o.supportsReasoning === "boolean" &&
    typeof o.canDisableReasoning === "boolean" &&
    typeof o.reasoningParamRejected === "boolean" &&
    typeof o.strictJson === "boolean" &&
    typeof o.supportsVision === "boolean"
  );
}

function sanitizeProfile(raw: unknown): ModelProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.key !== "string" || !o.key.trim() || !isValidL1(o.l1)) return null;
  const key = normalizeModelProfileKey(o.key);
  if (!key) return null;

  const l0Raw = (o.l0 && typeof o.l0 === "object" ? o.l0 : {}) as Record<string, unknown>;
  const l0: ModelProfileL0 = {
    ...(typeof l0Raw.contextWindow === "number" && l0Raw.contextWindow > 1000
      ? { contextWindow: Math.round(l0Raw.contextWindow) }
      : {}),
    ...(Array.isArray(l0Raw.reasoningLevels)
      ? {
          reasoningLevels: l0Raw.reasoningLevels.filter(
            (x): x is string => typeof x === "string" && x.trim().length > 0,
          ),
        }
      : {}),
    ...(l0Raw.pricing && typeof l0Raw.pricing === "object"
      ? {
          pricing: l0Raw.pricing as { inputPer1M: number; outputPer1M: number },
        }
      : {}),
  };

  let l2: ModelProfileL2 | undefined;
  if (o.l2 && typeof o.l2 === "object" && !Array.isArray(o.l2)) {
    const r = o.l2 as Record<string, unknown>;
    if (
      typeof r.chatNoToolDiscipline === "boolean" &&
      typeof r.errorRecovery === "boolean" &&
      typeof r.editPrecision === "boolean"
    ) {
      l2 = {
        chatNoToolDiscipline: r.chatNoToolDiscipline,
        errorRecovery: r.errorRecovery,
        editPrecision: r.editPrecision,
      };
    }
  }

  return {
    version: 1,
    key,
    lastModelId:
      typeof o.lastModelId === "string" && o.lastModelId.trim()
        ? o.lastModelId.trim()
        : key,
    probedAt: typeof o.probedAt === "number" ? o.probedAt : Date.now(),
    depth: o.depth === "deep" || l2 ? "deep" : "fast",
    l0,
    l1: {
      ...o.l1,
      returnsUsage: Boolean(o.l1.returnsUsage),
      supportsPromptCache: Boolean(o.l1.supportsPromptCache),
    },
    ...(l2 ? { l2 } : {}),
    ...(o.telemetry && typeof o.telemetry === "object"
      ? { telemetry: o.telemetry as ModelProfile["telemetry"] }
      : {}),
  };
}

function writeStoreAtomic(filePath: string, data: ModelProfileStoreData): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
  renameSync(tmpPath, filePath);
}

/** 读取全部已探测模型档案（按归一化纯模型名索引，0ms 同步加载） */
export function loadModelProfiles(
  filePath = getDefaultModelProfilesPath(),
): Record<string, ModelProfile> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rawMap =
      "profiles" in parsed &&
      parsed.profiles &&
      typeof parsed.profiles === "object" &&
      !Array.isArray(parsed.profiles)
        ? (parsed.profiles as Record<string, unknown>)
        : (parsed as Record<string, unknown>);
    const out: Record<string, ModelProfile> = {};
    for (const val of Object.values(rawMap)) {
      const clean = sanitizeProfile(val);
      if (clean) out[clean.key] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

/** 按模型 ID 查询对应档案（自动剥离提供商前缀） */
export function getModelProfile(
  modelId: string,
  filePath = getDefaultModelProfilesPath(),
): ModelProfile | undefined {
  const key = normalizeModelProfileKey(modelId);
  if (!key) return undefined;
  return loadModelProfiles(filePath)[key];
}

/** 保存或更新单条模型档案（原子写盘） */
export function saveModelProfile(
  profile: ModelProfile,
  filePath = getDefaultModelProfilesPath(),
): ModelProfile {
  const key = normalizeModelProfileKey(profile.key || profile.lastModelId);
  const normalized: ModelProfile = { ...profile, version: 1, key };
  const current = loadModelProfiles(filePath);
  current[key] = normalized;
  writeStoreAtomic(filePath, {
    version: 1,
    updatedAt: Date.now(),
    profiles: current,
  });
  return normalized;
}

/** 将补测的 L2 结果无损合并到已有 L1 档案中 */
export function mergeModelProfileL2(
  existing: ModelProfile,
  supplement: ModelProfile,
): ModelProfile {
  return {
    ...existing,
    lastModelId: supplement.lastModelId || existing.lastModelId,
    probedAt: supplement.probedAt,
    depth: "deep",
    l0: {
      ...existing.l0,
      ...supplement.l0,
    },
    l2: supplement.l2 ?? existing.l2,
    telemetry: {
      ...(existing.telemetry ?? {}),
      ...(supplement.telemetry ?? {}),
    },
  };
}

/** 删除指定模型档案（返回是否实际删除） */
export function deleteModelProfile(
  modelId: string,
  filePath = getDefaultModelProfilesPath(),
): boolean {
  const key = normalizeModelProfileKey(modelId);
  if (!key) return false;
  const current = loadModelProfiles(filePath);
  if (!(key in current)) return false;
  delete current[key];
  writeStoreAtomic(filePath, {
    version: 1,
    updatedAt: Date.now(),
    profiles: current,
  });
  return true;
}

/** 列出所有已探测模型档案（按探测时间倒序） */
export function listModelProfiles(
  filePath = getDefaultModelProfilesPath(),
): ModelProfile[] {
  return Object.values(loadModelProfiles(filePath)).sort(
    (a, b) => b.probedAt - a.probedAt,
  );
}
