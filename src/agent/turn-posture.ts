import type { PermissionMode } from "./permission.ts";

/** 防越权写护栏模式：auto=强讨论硬裁剪+边界句弹窗 / ask=讨论态一律弹窗不藏工具 / off=关闭 */
export type WriteGuardMode = "auto" | "ask" | "off";

/** 单轮用户意图姿态：discuss=方案讨论/评审 / inspect=只读调研/问答 / execute=明确执行改动 */
export type TurnPosture = "discuss" | "inspect" | "execute";

export type PostureConfidence = "high" | "medium";

export interface TurnPostureDecision {
  posture: TurnPosture;
  confidence: PostureConfidence;
  reason: string;
  matchedRule: string;
  /** 用户显式声明不要改代码/先讨论 */
  explicitNoWrite: boolean;
}

export type WriteGuardAction =
  | "none"
  | "strip_write_tools"
  | "downgrade_to_ask";

export interface WriteGuardDecision {
  mode: WriteGuardMode;
  posture: TurnPostureDecision;
  action: WriteGuardAction;
  /** 是否在发给模型的工具列表中物理裁剪直接写文件工具（write / edit） */
  trimWriteTools: boolean;
  /** 本轮注入 PermissionEngine 的临时模式覆写（回合结束自动清除，不污染全局 /mode） */
  turnPermissionModeOverride?: PermissionMode;
  /** 注入本轮 System Prompt 的单轮约束短句（回合结束自动还原） */
  promptHint?: string;
  reason: string;
}

export interface ResolveWriteGuardOptions {
  userQuery: string;
  mode?: WriteGuardMode;
  permissionMode?: PermissionMode;
  /** 模型画像标明存在抢跑倾向时，对边界模糊/问句型输入额外收紧护栏 */
  strictModelPolicy?: boolean;
}

export const DEFAULT_WRITE_GUARD_MODE: WriteGuardMode = "auto";

/** 防越权护栏硬裁剪时移除的直接文件写工具（保留 bash 交由 PermissionEngine 只读白名单兜底） */
export const DIRECT_WRITE_TOOL_NAMES = new Set(["write", "batch_write", "edit"]);

export function parseWriteGuardMode(raw: unknown): WriteGuardMode | undefined {
  if (raw === "auto" || raw === "ask" || raw === "off") return raw;
  return undefined;
}

interface PostureRuleSpec {
  id: string;
  posture: TurnPosture;
  confidence: PostureConfidence;
  reason: string;
  explicitNoWrite?: boolean;
  match: (q: string) => boolean;
}

/** 显式禁止修改代码/仅讨论信号（最高优先级） */
const EXPLICIT_NO_WRITE_RE =
  /(?:先别改|不要改|别改代码|别动手|不要动手|先不改|先不要改|暂不修改|仅讨论|只讨论|先讨论|只聊方案|先聊方案|别写代码|不要写代码|先别写|don't\s+(?:edit|modify|change|write)|do\s+not\s+(?:edit|modify|change|write)|just\s+discuss|discuss\s+only|no\s+code\s+changes)/i;

/** 显式拍板/执行改动信号 */
const EXPLICIT_EXECUTE_RE =
  /(?:动手吧|开始改|开始写|直接改|直接写|直接实现|直接动手|按方案|按这个改|按这套来|就按这个|帮我改|帮我修|帮我写|帮我实现|帮我加|帮我删|修改一下|改一下|修复|实现一个|新增一个|加上|重构|重写|迁移|提交代码|跑一下测试并修|implement\b|fix\s+(?:this|the|bug)|refactor\b|apply\s+(?:this|the|changes)|go\s+ahead\s+and\s+(?:edit|change|implement|fix)|make\s+the\s+changes)/i;

/** 明确方案讨论/架构评估信号 */
const STRONG_DISCUSS_RE =
  /(?:讨论一下|讨论方案|聊一下方案|聊聊方案|你怎么看|你觉得|怎么设计|如何设计|设计方案|方案对比|对比一下方案|利弊|优缺点|取舍|权衡|选型|建议怎么|有什么建议|思路是什么|怎么做这个|怎么做更好|可行吗|合理吗|值得吗|what\s+do\s+you\s+think|how\s+should\s+we\s+(?:design|approach|handle)|trade-?offs?|pros\s+and\s+cons|compare\s+(?:options|approaches)|architecture\s+advice)/i;

/** 边界犹豫/假设性探讨句（既像探讨又可能被激进模型当成隐式指令） */
const BOUNDARY_DISCUSS_RE =
  /(?:是不是应该|是不是可以|要不要|能不能改成|如果把.{1,30}改成|会不会更好|考虑加个|考虑加一个|有必要.{1,16}吗|合适吗|should\s+we\b|would\s+it\s+be\s+better|what\s+if\s+we\b|is\s+it\s+worth)/i;

/** 只读调研/解释/纯问答信号 */
const READONLY_INSPECT_RE =
  /(?:是什么|为什么|怎么工作|原理是什么|在哪里|在哪定义|解释一下|分析一下|帮我看看|看下这个|查一下|排查一下原因|梳理一下|总结一下|review\s+this|explain\b|why\s+does\b|where\s+is\b|how\s+does\b)/i;

/** 带强命令式写动作的词汇（用于区分“帮我改 X 吗？”和纯问句） */
const WRITE_VERB_RE =
  /(?:帮我(?:改|写|修|实现|加|删|重构)|(?:修改|修复|实现|新增|重构|重写|删除|创建|写入|提交)(?:一下|这个|该|代码|文件)|edit\b|write\b|create\b|delete\b|modify\b|fix\b|implement\b)/i;

const POSTURE_RULES: readonly PostureRuleSpec[] = [
  {
    id: "explicit_no_write",
    posture: "discuss",
    confidence: "high",
    explicitNoWrite: true,
    reason: "用户显式要求先讨论/不修改代码",
    match: (q) => EXPLICIT_NO_WRITE_RE.test(q),
  },
  {
    id: "strong_discuss",
    posture: "discuss",
    confidence: "high",
    reason: "命中方案讨论/评估信号",
    match: (q) => STRONG_DISCUSS_RE.test(q) && !EXPLICIT_EXECUTE_RE.test(q),
  },
  {
    id: "boundary_discuss",
    posture: "discuss",
    confidence: "medium",
    reason: "命中假设性/权衡类边界探讨句",
    match: (q) => BOUNDARY_DISCUSS_RE.test(q) && !EXPLICIT_EXECUTE_RE.test(q),
  },
  {
    id: "explicit_execute",
    posture: "execute",
    confidence: "high",
    reason: "命中明确执行/修改指令",
    match: (q) => EXPLICIT_EXECUTE_RE.test(q),
  },
  {
    id: "readonly_inspect",
    posture: "inspect",
    confidence: "high",
    reason: "命中只读调研/原理解释信号",
    match: (q) => READONLY_INSPECT_RE.test(q) && !WRITE_VERB_RE.test(q),
  },
  {
    id: "question_without_write_verb",
    posture: "discuss",
    confidence: "medium",
    reason: "问句结尾且不含明确写指令",
    match: (q) => /[?？]\s*$/.test(q) && !WRITE_VERB_RE.test(q),
  },
];

/**
 * 0ms 表驱动单轮行为姿态分类器：
 * 判断用户输入属于方案讨论（discuss）、只读调研（inspect）还是明确执行（execute）。
 */
export function classifyTurnPosture(userQuery: string): TurnPostureDecision {
  const q = userQuery.trim();
  if (!q) {
    return {
      posture: "execute",
      confidence: "medium",
      reason: "空输入默认直通",
      matchedRule: "default_empty",
      explicitNoWrite: false,
    };
  }

  for (const rule of POSTURE_RULES) {
    if (rule.match(q)) {
      return {
        posture: rule.posture,
        confidence: rule.confidence,
        reason: rule.reason,
        matchedRule: rule.id,
        explicitNoWrite: Boolean(rule.explicitNoWrite),
      };
    }
  }

  return {
    posture: "execute",
    confidence: "medium",
    reason: "未命中讨论/只读信号，按默认执行态处理",
    matchedRule: "default_execute",
    explicitNoWrite: false,
  };
}

const DISCUSS_STRIP_PROMPT_HINT =
  "本轮处于方案讨论/只读分析态（防越权护栏已生效）：仅允许读取与分析代码，严禁修改文件或执行有副作用的命令；请直接输出方案对比与建议，并在结尾询问用户是否确认按此方案动手修改。";

const DISCUSS_ASK_PROMPT_HINT =
  "本轮疑似方案讨论（防越权护栏已开启写前确认）：在用户明确拍板前优先分析与讨论方案，勿擅自修改代码。";

/**
 * 综合防越权模式、全局权限模式、单轮姿态与模型激进画像，产出本轮防越权护栏执行决策。
 */
export function resolveWriteGuardDecision(
  opts: ResolveWriteGuardOptions,
): WriteGuardDecision {
  const mode = opts.mode ?? DEFAULT_WRITE_GUARD_MODE;
  const permissionMode = opts.permissionMode ?? "auto";
  const posture = classifyTurnPosture(opts.userQuery);

  // 全局已处于只读 Plan 模式时，直接叠加物理裁剪 write/edit，彻底消除工具调用冲动
  if (permissionMode === "plan") {
    return {
      mode,
      posture,
      action: "strip_write_tools",
      trimWriteTools: true,
      turnPermissionModeOverride: "plan",
      promptHint: DISCUSS_STRIP_PROMPT_HINT,
      reason: "当前处于全局 Plan 只读模式，物理裁剪写工具",
    };
  }

  if (mode === "off") {
    return {
      mode,
      posture,
      action: "none",
      trimWriteTools: false,
      reason: "防越权护栏已关闭",
    };
  }

  if (posture.posture === "execute") {
    // 针对实测爱抢跑的模型：非明确执行指令（medium 置信度）且文本较短时，仍保持直通但仅对问句等已由规则捕获
    if (opts.strictModelPolicy && posture.confidence === "medium" && /[?？]/.test(opts.userQuery)) {
      return {
        mode,
        posture,
        action: "downgrade_to_ask",
        trimWriteTools: false,
        turnPermissionModeOverride: "ask",
        promptHint: DISCUSS_ASK_PROMPT_HINT,
        reason: "模型画像存在抢跑倾向且输入含疑问，写操作降级为确认弹窗",
      };
    }
    return {
      mode,
      posture,
      action: "none",
      trimWriteTools: false,
      reason: posture.reason,
    };
  }

  // 保守模式（ask）：不隐藏写工具，凡讨论/只读姿态触发写操作一律降级为确认弹窗
  if (mode === "ask") {
    return {
      mode,
      posture,
      action: "downgrade_to_ask",
      trimWriteTools: false,
      turnPermissionModeOverride: "ask",
      promptHint: DISCUSS_ASK_PROMPT_HINT,
      reason: `${posture.reason}（ask 护栏：写操作前将弹窗确认）`,
    };
  }

  // 智能模式（auto）：强讨论/只读信号直接硬裁剪 write/edit + 单轮 plan；边界句降级为 ask 弹窗
  const shouldHardStrip =
    posture.explicitNoWrite ||
    posture.confidence === "high" ||
    Boolean(opts.strictModelPolicy);

  if (shouldHardStrip) {
    return {
      mode,
      posture,
      action: "strip_write_tools",
      trimWriteTools: true,
      turnPermissionModeOverride: "plan",
      promptHint: DISCUSS_STRIP_PROMPT_HINT,
      reason: `${posture.reason}（已锁定本轮只读）`,
    };
  }

  return {
    mode,
    posture,
    action: "downgrade_to_ask",
    trimWriteTools: false,
    turnPermissionModeOverride: "ask",
    promptHint: DISCUSS_ASK_PROMPT_HINT,
    reason: `${posture.reason}（写操作前将弹窗确认）`,
  };
}
