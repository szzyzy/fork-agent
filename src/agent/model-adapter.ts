import {
  getModelProfile,
} from "../config/model-profiles.ts";
import {
  normalizeModelProfileKey,
  type ModelProfile,
} from "../llm/model-probe.ts";
import type { Message, ModelInfo } from "../llm/types.ts";

export interface ModelAutoTuning {
  hasProfile: boolean;
  profileKey?: string;
  /** 模型不支持工具调用：不向网关下发 tools 字段 */
  disableTools: boolean;
  /** 模型工具参数遵循较弱：强制只读裁剪并附加格式约束提示 */
  forceReadonlyToolTrim: boolean;
  /** L2 检出纯问答工具惯性：强化快车道 noTools 裁剪 */
  aggressiveNoTools: boolean;
  /** L2 检出高主动抢跑倾向：收紧防越权写护栏（边界讨论句也优先只读/写前确认） */
  strictWriteGuard: boolean;
  /** 模型非思考模型或拒收 reasoning_effort：禁止传参 */
  disableReasoningParam: boolean;
  /** 思考模型是否支持通过 none 关闭思考 */
  canDisableReasoning: boolean;
  /** 纯 JSON 输出不稳定：若作为小脑，优先 0ms 规则快路径，避免反复解析失败 */
  preferRulesOverFastClassifier: boolean;
  /** 模型不支持图片输入：前置拦截贴图避免 400 报错 */
  blockImages: boolean;
  /** L0 探测到的真实上下文窗口 */
  contextWindow?: number;
  /** 小窗口模型（<=32k）提前至 0.65 触发压缩 */
  compactThresholdOverride?: number;
  /** 注入本轮 System Prompt 的针对性约束短句 */
  systemPromptHints: string[];
  /** 面向用户展示的生效调优说明 */
  appliedReasons: string[];
}

const DEFAULT_TUNING: ModelAutoTuning = {
  hasProfile: false,
  disableTools: false,
  forceReadonlyToolTrim: false,
  aggressiveNoTools: false,
  strictWriteGuard: false,
  disableReasoningParam: false,
  canDisableReasoning: true,
  preferRulesOverFastClassifier: false,
  blockImages: false,
  systemPromptHints: [],
  appliedReasons: [],
};

const SMALL_CONTEXT_WINDOW_THRESHOLD = 32_768;
const SMALL_CONTEXT_COMPACT_THRESHOLD = 0.65;
const HINTS_BLOCK_TAG = "<model_runtime_hints>";

/**
 * 在内存映射或默认磁盘档案中按纯模型名查找档案：
 * - 当传入 `profiles` 时严格只查内存映射（便于单元测试隔离磁盘）；
 * - 省略 `profiles` 时按需读取 `~/.forkagent/model-profiles.json`。
 */
export function lookupModelProfile(
  modelId: string,
  profiles?: Record<string, ModelProfile>,
): ModelProfile | undefined {
  const key = normalizeModelProfileKey(modelId);
  if (!key) return undefined;
  if (profiles !== undefined) {
    return profiles[key] ?? profiles[modelId];
  }
  return getModelProfile(modelId);
}

/**
 * 纯函数：将 ModelProfile 翻译为可执行的 ForkAgent 运行时调优补丁。
 * 原则：保守、有确凿探测依据、绝不覆盖用户显式配置。
 */
export function resolveModelTuning(profile?: ModelProfile): ModelAutoTuning {
  if (!profile) return { ...DEFAULT_TUNING, systemPromptHints: [], appliedReasons: [] };

  const { l0, l1, l2 } = profile;
  const disableTools = l1.toolCalling === "none";
  const forceReadonlyToolTrim = l1.toolCalling === "loose";
  const aggressiveNoTools = l2?.chatNoToolDiscipline === false;
  const strictWriteGuard = l2?.chatNoToolDiscipline === false;
  const disableReasoningParam = !l1.supportsReasoning || l1.reasoningParamRejected;
  const canDisableReasoning = l1.canDisableReasoning;
  const preferRulesOverFastClassifier = !l1.strictJson;
  const blockImages = !l1.supportsVision;
  const contextWindow = l0.contextWindow;
  const compactThresholdOverride =
    contextWindow && contextWindow <= SMALL_CONTEXT_WINDOW_THRESHOLD
      ? SMALL_CONTEXT_COMPACT_THRESHOLD
      : undefined;

  const systemPromptHints: string[] = [];
  const appliedReasons: string[] = [];

  if (disableTools) {
    appliedReasons.push("不支持工具调用 → 自动关闭 tools 下发，降级纯对话");
  }
  if (forceReadonlyToolTrim) {
    systemPromptHints.push(
      "调用工具时严格遵守参数 JSON Schema 的字段名、必填项与数据类型，禁止在正文中手写工具调用 JSON。",
    );
    appliedReasons.push("工具参数遵循较弱 → 强制只读裁剪并注入 Schema 防错提示");
  }
  if (!disableTools && !l1.parallelTools) {
    systemPromptHints.push(
      "每次回复优先调用单个最关键的工具，避免在单轮中并发发起多个工具调用。",
    );
    appliedReasons.push("不支持并行工具调用 → 引导单步串行调用");
  }
  if (disableReasoningParam) {
    appliedReasons.push(
      l1.reasoningParamRejected
        ? "网关拒收 reasoning_effort → 自动屏蔽思考档位传参"
        : "非思考模型 → 自动屏蔽 reasoning_effort 传参",
    );
  } else if (!canDisableReasoning) {
    appliedReasons.push("思考无法用 none 关闭 → 快车道自动取最低合法档位");
  }
  if (preferRulesOverFastClassifier) {
    appliedReasons.push("纯 JSON 不稳定 → 作为小脑时优先走 0ms 规则快路径");
  }
  if (blockImages) {
    appliedReasons.push("不支持视觉输入 → 贴图时前置拦截提示，避免 400 报错");
  }
  if (compactThresholdOverride !== undefined) {
    appliedReasons.push(
      `小上下文窗口 (${Math.round((contextWindow ?? 0) / 1000)}k) → 压缩阈值提前至 ${Math.round(compactThresholdOverride * 100)}%`,
    );
  }
  if (aggressiveNoTools) {
    appliedReasons.push("L2 检出纯问答工具惯性 → 强化快车道 noTools 裁剪并收紧防越权写护栏");
  }
  if (l2?.editPrecision === false) {
    systemPromptHints.push(
      "修改代码时务必提供文件内精确存在的最小局部原片段，严禁编造行或整段重写。",
    );
    appliedReasons.push("L2 局部编辑偏弱 → 注入严格局部替换防幻觉提示");
  }
  if (l2?.errorRecovery === false) {
    systemPromptHints.push(
      "工具返回报错时先仔细阅读错误信息与候选路径，修正参数后再重试，禁止重复相同错误调用。",
    );
    appliedReasons.push("L2 报错自纠偏弱 → 注入报错修正提示");
  }

  return {
    hasProfile: true,
    profileKey: profile.key,
    disableTools,
    forceReadonlyToolTrim,
    aggressiveNoTools,
    strictWriteGuard,
    disableReasoningParam,
    canDisableReasoning,
    preferRulesOverFastClassifier,
    blockImages,
    contextWindow,
    compactThresholdOverride,
    systemPromptHints,
    appliedReasons,
  };
}

/**
 * 结合实测档案与网关元数据，产出供 `resolveRouteDecision` / `/think` 使用的能力对象。
 */
export function mergeCapabilityWithProfile(
  baseCap: Pick<ModelInfo, "supportsReasoning" | "reasoningLevels"> | undefined,
  profile?: ModelProfile,
): Pick<ModelInfo, "supportsReasoning" | "reasoningLevels"> | undefined {
  if (!profile) return baseCap;
  const tuning = resolveModelTuning(profile);
  if (tuning.disableReasoningParam) {
    return { supportsReasoning: false, reasoningLevels: [] };
  }
  const mergedLevels =
    baseCap?.reasoningLevels && baseCap.reasoningLevels.length > 0
      ? baseCap.reasoningLevels
      : profile.l0.reasoningLevels;
  const filteredLevels =
    mergedLevels && !tuning.canDisableReasoning
      ? mergedLevels.filter((l) => l !== "none")
      : mergedLevels;
  return {
    supportsReasoning: true,
    ...(filteredLevels && filteredLevels.length > 0
      ? { reasoningLevels: filteredLevels }
      : {}),
  };
}

/**
 * 无副作用地向消息数组首条 system 消息追加模型自适应约束提示（不修改原数组元素）。
 */
export function applyModelPromptHints(
  messages: Message[],
  hints: string[],
): Message[] {
  if (hints.length === 0) return messages;
  const block = `${HINTS_BLOCK_TAG}\n${hints.map((h) => `- ${h}`).join("\n")}\n</model_runtime_hints>`;
  const first = messages[0];
  if (first && first.role === "system") {
    if (first.content.includes(HINTS_BLOCK_TAG)) return messages;
    return [
      { role: "system", content: `${first.content}\n\n${block}` },
      ...messages.slice(1),
    ];
  }
  return [{ role: "system", content: block }, ...messages];
}
