import { randomBytes } from "node:crypto";
import type {
  ApprovalDecision,
  ApprovalPromptContext,
  DeniedOverrideDecision,
} from "../agent/permission.ts";
import type { ToolCall } from "../llm/types.ts";
import type { AskUserRequest } from "../tools/ask-user.ts";

export type RpcInteractionKind = "approval" | "denied_override" | "ask_user";

export interface RpcInteractionItem {
  id: string;
  kind: RpcInteractionKind;
  createdAt: number;
  /** approval / denied_override 时的工具调用 */
  call?: ToolCall;
  context?: ApprovalPromptContext;
  /** ask_user 时的结构化提问载荷 */
  askUser?: AskUserRequest;
}

export interface RpcInteractionResponsePayload {
  /** approval / denied_override 决定 */
  decision?: ApprovalDecision | DeniedOverrideDecision;
  /** ask_user 回答文本 */
  answer?: string;
  cancelled?: boolean;
  skipToPlan?: boolean;
}

export interface RpcNotificationEvent {
  method:
    | "interaction.requested"
    | "interaction.resolved"
    | "tasks.updated"
    | "graph.updated";
  params: Record<string, unknown>;
}

interface PendingEntry {
  item: RpcInteractionItem;
  resolve: (payload: RpcInteractionResponsePayload) => void;
  cleanup?: () => void;
}

/**
 * 零依赖双向人机交互代理（HITL Broker）：
 * 供外部控制面（fork-agent-lead / IDE / PWA）在无头 RPC/HTTP 模式下承接：
 * - 工具写审批（ask 模式）
 * - deny 规则人工覆盖确认
 * - ask_user / grill-me 交互式选择卡片
 *
 * 向后兼容：仅当控制面显式开启 `interactiveEnabled = true` 时才会挂起等待外部回复，
 * 默认关闭时保持原有无头行为（不阻塞无人值守脚本与旧单测）。
 */
export class RpcInteractionBroker {
  private interactiveEnabled = false;
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<(ev: RpcNotificationEvent) => void>();

  isInteractive(): boolean {
    return this.interactiveEnabled;
  }

  setInteractive(enabled: boolean): void {
    this.interactiveEnabled = enabled;
    if (!enabled) {
      this.cancelAll("interactive_disabled");
    }
  }

  subscribe(fn: (ev: RpcNotificationEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(ev: RpcNotificationEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // 忽略单个监听者异常
      }
    }
  }

  listPending(): RpcInteractionItem[] {
    return [...this.pending.values()]
      .map((e) => e.item)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  getPendingCount(): number {
    return this.pending.size;
  }

  private enqueue(
    item: Omit<RpcInteractionItem, "id" | "createdAt">,
    signal?: AbortSignal,
  ): Promise<RpcInteractionResponsePayload> {
    if (signal?.aborted) {
      return Promise.resolve({ cancelled: true, decision: "abort" });
    }
    const id = `hitl_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    const fullItem: RpcInteractionItem = {
      ...item,
      id,
      createdAt: Date.now(),
    };

    return new Promise<RpcInteractionResponsePayload>((resolve) => {
      let settled = false;
      const finish = (payload: RpcInteractionResponsePayload) => {
        if (settled) return;
        settled = true;
        const entry = this.pending.get(id);
        this.pending.delete(id);
        entry?.cleanup?.();
        this.emit({
          method: "interaction.resolved",
          params: { id, kind: fullItem.kind, response: payload },
        });
        resolve(payload);
      };

      const onAbort = () => finish({ cancelled: true, decision: "abort" });
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        item: fullItem,
        resolve: finish,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });

      this.emit({
        method: "interaction.requested",
        params: { interaction: fullItem },
      });
    });
  }

  async requestApproval(
    call: ToolCall,
    context?: ApprovalPromptContext,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    const res = await this.enqueue({ kind: "approval", call, context }, signal);
    if (res.cancelled) return "deny";
    return (res.decision as ApprovalDecision | undefined) ?? "deny";
  }

  async requestDeniedOverride(
    call: ToolCall,
    context: ApprovalPromptContext,
    signal?: AbortSignal,
  ): Promise<DeniedOverrideDecision> {
    const res = await this.enqueue({ kind: "denied_override", call, context }, signal);
    if (res.cancelled) return "skip";
    return (res.decision as DeniedOverrideDecision | undefined) ?? "skip";
  }

  async requestAskUser(
    req: AskUserRequest,
    signal?: AbortSignal,
  ): Promise<{ cancelled: boolean; answer: string; skipToPlan?: boolean }> {
    const res = await this.enqueue({ kind: "ask_user", askUser: req }, signal);
    return {
      cancelled: Boolean(res.cancelled),
      answer: typeof res.answer === "string" ? res.answer : "",
      ...(res.skipToPlan ? { skipToPlan: true } : {}),
    };
  }

  respond(
    id: string,
    payload: RpcInteractionResponsePayload,
  ): { ok: boolean; error?: string } {
    const entry = this.pending.get(id);
    if (!entry) {
      return { ok: false, error: `未找到挂起的交互请求: ${id}` };
    }
    entry.resolve(payload);
    return { ok: true };
  }

  cancelAll(reason = "aborted"): number {
    const ids = [...this.pending.keys()];
    for (const id of ids) {
      const entry = this.pending.get(id);
      if (!entry) continue;
      entry.resolve({
        cancelled: true,
        decision: reason === "aborted" ? "abort" : "skip",
      });
    }
    return ids.length;
  }
}
