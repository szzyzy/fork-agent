export type MetaIntentKind = "skill_picker";

export interface MetaIntentMatch {
  kind: MetaIntentKind;
  title: string;
  reason: string;
}

interface MetaIntentRule {
  id: string;
  kind: MetaIntentKind;
  title: string;
  match: (query: string, historyLength: number) => boolean;
}

const HAS_CONCRETE_TASK_ANCHOR =
  /(?:@[^\s]+|\$[^\s]+|\b[\w./-]+\.(?:ts|tsx|js|jsx|json|yml|yaml|md|py|go|rs|css|html|sh)\b|提交|推送|github|gitee|重构|修复|报错|单测|审查|pr|commit|push|debug|bug|性能|部署)/i;

const SKILL_LIST_QUERY_REGEX =
  /^(?:请|帮我|帮忙|给我|麻烦)?(?:看看|查看|列出|展示|介绍下?|说说)?(?:当前|现在|这里|我们)?(?:有哪些|有什么|能用什么|可以用什么|用什么|用哪个|推荐什么)(?:的)?(?:技能|skill|skills)(?:来做|来干|可以用|可用|吗|呢)?[?？!！。.\s]*$/i;

const META_INTENT_RULES: MetaIntentRule[] = [
  {
    id: "meta-skill-picker",
    kind: "skill_picker",
    title: "选择要启用的 Skill（或选「其他」直接输入任务）",
    match: (query, historyLength) => {
      if (query.length > 36) return false;
      if (HAS_CONCRETE_TASK_ANCHOR.test(query)) return false;
      // 有多轮上文时仅拦截明确问“有哪些/有什么技能”；首轮无上文时一并拦截“帮我看看用什么技能来做”
      if (historyLength > 0 && /用什么|用哪个/.test(query)) return false;
      return SKILL_LIST_QUERY_REGEX.test(query);
    },
  },
];

/**
 * L0 0ms 本地元意图检测器（表驱动，零 LLM 延迟）：
 * 在调用大模型或 IntentGate 之前拦截“问系统有哪些/用什么技能”的空问，直接弹出交互式选择卡片。
 */
export function detectMetaIntent(
  userQuery: string,
  historyLength = 0,
): MetaIntentMatch | null {
  const trimmed = userQuery.trim();
  if (!trimmed || trimmed.startsWith("/")) return null;
  for (const rule of META_INTENT_RULES) {
    if (rule.match(trimmed, historyLength)) {
      return { kind: rule.kind, title: rule.title, reason: rule.id };
    }
  }
  return null;
}
