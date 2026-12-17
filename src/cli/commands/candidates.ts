import type { CommandCompleteContext } from "../../command/tree.ts";
import type { ModelInfo } from "../../llm/types.ts";
import { formatRelativeTime } from "../session-picker.ts";
import type { CompletionCandidate, CompletionContext } from "./types.ts";

export function getHostCtx(ctx: CommandCompleteContext): CompletionContext {
  return (ctx.host?.completionCtx ?? {}) as CompletionContext;
}

export const sessionCandidates = (ctx: CommandCompleteContext): CompletionCandidate[] => {
  const host = getHostCtx(ctx);
  const sessions = host.getSessions ? host.getSessions() : [];
  return sessions.map((s) => ({
    value: s.sessionId,
    label: s.sessionId,
    desc: `${s.title} · ${formatRelativeTime(s.updatedAt)} · ${s.nodeCount}节点`,
    submitOnEnter: true,
  }));
};

export const pluginCandidates = (ctx: CommandCompleteContext): CompletionCandidate[] => {
  const host = getHostCtx(ctx);
  const plugins = host.getPlugins ? host.getPlugins() : [];
  return plugins.map((p) => ({
    value: p.name,
    label: p.name,
    desc: `${p.enabled ? "[ON]" : "[OFF]"} ${p.description}`,
    submitOnEnter: true,
  }));
};

export function prioritizeCurrentCandidate(
  items: CompletionCandidate[],
  currentValue?: string,
): CompletionCandidate[] {
  const active = currentValue?.trim();
  if (!active) return items;
  const annotated = items.map((item) => {
    if (item.value.trim() !== active) return item;
    return {
      ...item,
      isCurrent: true,
      desc: item.desc ? `✓ 当前 · ${item.desc}` : "✓ 当前",
    };
  });
  const currentIdx = annotated.findIndex((it) => it.isCurrent);
  if (currentIdx <= 0) return annotated;
  const [cur] = annotated.splice(currentIdx, 1);
  return [cur!, ...annotated];
}

export const providerCandidates = (ctx: CommandCompleteContext): CompletionCandidate[] => {
  const host = getHostCtx(ctx);
  const providers = host.getProviders ? host.getProviders() : [];
  return prioritizeCurrentCandidate(
    providers.map((p) => ({
      value: p.name,
      label: p.name,
      desc: `[${p.api}] ${p.baseUrl}`,
      submitOnEnter: true,
    })),
    host.getCurrentProvider?.(),
  );
};

export const PROTOCOL_CHOICES: CompletionCandidate[] = [
  { value: "openai", label: "openai", desc: "OpenAI 兼容 /v1/chat/completions（核心内置）", submitOnEnter: false },
  { value: "anthropic", label: "anthropic", desc: "Anthropic 原生 /v1/messages（按需懒加载）", submitOnEnter: false },
  { value: "gemini", label: "gemini", desc: "Google Gemini 原生协议（按需懒加载）", submitOnEnter: false },
];

export function buildModelCandidates(
  ctx: CommandCompleteContext,
  role: "model" | "fast-model",
): CompletionCandidate[] {
  const host = getHostCtx(ctx);
  const currentModel = host.getCurrentModel?.()?.trim() ?? "";
  const currentFastModel = host.getCurrentFastModel?.()?.trim() ?? "";
  const activeId = role === "fast-model" ? currentFastModel : currentModel;
  const otherId = role === "fast-model" ? currentModel : currentFastModel;
  const activeTag = role === "fast-model" ? "✓ 当前小脑" : "✓ 当前大脑";
  const otherTag = role === "fast-model" ? "当前大脑" : "当前小脑";

  const cached = host.getCachedModels?.() ?? [];
  const byId = new Map<string, ModelInfo>();
  for (const m of cached) {
    if (m.id && !byId.has(m.id)) byId.set(m.id, m);
  }

  // 顺序：当前命令对应生效模型置顶，其次为另一角色当前模型，最后为其余可用模型
  const orderedIds: string[] = [];
  const pushId = (id: string) => {
    if (!id || orderedIds.includes(id)) return;
    orderedIds.push(id);
  };
  pushId(activeId);
  pushId(otherId);
  for (const m of cached) pushId(m.id);

  return orderedIds.map((id) => {
    const info = byId.get(id);
    const baseDesc = info?.label || info?.displayName || "";
    const isActive = Boolean(activeId && id === activeId);
    const isOther = Boolean(otherId && id === otherId);

    const parts: string[] = [];
    if (isActive) parts.push(activeTag);
    if (isOther) parts.push(otherTag);
    if (baseDesc) parts.push(baseDesc);

    return {
      value: id,
      label: id,
      desc: parts.length > 0 ? parts.join(" · ") : "可用模型",
      submitOnEnter: true,
      isCurrent: isActive,
    };
  });
}
