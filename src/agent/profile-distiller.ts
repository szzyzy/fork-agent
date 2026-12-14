import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { completeText } from "../llm/complete.ts";
import { isFastModelFatallyUnhealthy } from "../llm/health.ts";
import type { LLMClient } from "../llm/types.ts";
import { MAX_USER_PROFILE_CHARS } from "../memory/profile-store.ts";

/**
 * 0ms 本地信号检测：判断用户输入是否可能包含值得沉淀的长期身份/偏好/工程红线信号，
 * 避免每轮无关对话都触发小脑蒸馏请求。
 */
export function hasProfileSignal(userText: string): boolean {
  const t = userText.trim();
  if (t.length < 4 || t.startsWith("/")) return false;
  return /我叫|我在|我住|我是|我喜欢|我偏好|我习惯|以后|不要再|记住|默认用|我的习惯|城市|时区|风格|架构|画.*画像|原则|红线/.test(
    t,
  );
}

/**
 * 扫描最近若干条历史会话 JSONL 的用户输入，组装供 /profile distill 使用的对话样本
 */
export function collectRecentSessionSnippets(
  sessionsDir: string,
  maxSessions = 5,
  maxChars = 6000,
): string {
  if (!existsSync(sessionsDir)) return "";
  const files = readdirSync(sessionsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const p = join(sessionsDir, f);
      return { path: p, mtime: statSync(p).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxSessions);

  const chunks: string[] = [];
  for (const f of files) {
    try {
      const lines = readFileSync(f.path, "utf-8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      const userLines: string[] = [];
      for (const line of lines) {
        const rec = JSON.parse(line) as {
          type?: string;
          message?: { role?: string; content?: string };
        };
        if (rec.type === "message" && rec.message?.role === "user") {
          const text = (rec.message.content ?? "").replace(/\s+/g, " ").trim();
          if (text && !text.startsWith("/")) {
            userLines.push(`- ${text.slice(0, 220)}`);
          }
        }
      }
      if (userLines.length > 0) {
        chunks.push(userLines.slice(-12).join("\n"));
      }
    } catch {
      // 忽略损坏会话文件
    }
  }
  return chunks.join("\n\n").slice(-maxChars);
}

/**
 * 使用小脑模型（fastModel）将新对话信号增量蒸馏合并到 USER.md 画像：
 * - 若没有新的稳定长期个人特征，返回 null（不覆写原文件）；
 * - 若有更新，返回完整合并、去重且解决冲突后的精简 Markdown（<= MAX_USER_PROFILE_CHARS）。
 */
export async function distillProfileWithFastModel(options: {
  client: LLMClient;
  fastModel: string;
  existingProfile: string;
  conversationText: string;
  userName?: string;
  timeoutMs?: number;
}): Promise<string | null> {
  const snippet = options.conversationText.trim();
  if (!snippet || isFastModelFatallyUnhealthy(options.client)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 12_000);

  try {
    const { text } = await completeText({
      client: options.client,
      model: options.fastModel,
      temperature: 0,
      signal: controller.signal,
      systemPrompt: [
        "你是一个严谨的「用户画像蒸馏器」，负责维护用户的跨项目长期个人画像（USER.md）。",
        "规则：",
        "1. 只提炼稳定、可复用的长期信息：身份/称呼/所在城市、沟通偏好、工程与架构品味、常用工具/技术栈、近期关注方向。",
        "2. 绝不记录一次性临时任务、报错日志、API Key/密钥或无依据的臆测。",
        "3. 若新对话与旧画像冲突，以新事实覆盖旧事实（禁止保留矛盾条目）；合并去重，保持极度精炼（总字数严格 <= 1200 字）。",
        "4. 若新对话中没有任何值得写入长期画像的新信息，只输出单个词：NO_UPDATE",
        "5. 有更新时直接输出完整 Markdown（固定使用以下 5 个二级标题，空节可留空或简略）：",
        "   # 用户画像（USER.md）",
        "   ## 身份与基础信息",
        "   ## 沟通与输出风格",
        "   ## 工程与架构品味",
        "   ## 常用工具与环境",
        "   ## 近期关注焦点",
      ].join("\n"),
      prompt: [
        options.userName ? `已知用户称呼：${options.userName}` : "",
        `现有画像：\n${options.existingProfile || "（暂无）"}`,
        `近期用户对话样本：\n${snippet}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });

    const cleaned = text
      .replace(/^```(?:markdown|md)?\s*/i, "")
      .replace(/```\s*$/, "")
      .trim();
    if (!cleaned || cleaned === "NO_UPDATE" || cleaned.length < 20) {
      return null;
    }
    if (!cleaned.includes("#")) return null;
    return cleaned.slice(0, MAX_USER_PROFILE_CHARS);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
