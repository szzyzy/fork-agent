/**
 * 会话级可逆脱敏保险库（Reversible Session Vault / Tokenization）
 *
 * 在 `reversible` 模式下：
 * - 发往外部 LLM 前，将敏感明文确定性替换为 `[VAULT:<TAG>_<N>]` 占位符；
 * - 本地非出站工具（write / edit / 本地 bash）执行前可按需还原真实值；
 * - 任何出站网络/MCP 工具严禁还原，且会拦截携带 `[VAULT:...]` 的外发请求；
 * - 对外展示始终仅返回掩码预览，绝不回显完整明文。
 */

import type { VaultMaskedEntry } from "./types.ts";

interface VaultRecord {
  token: string;
  realValue: string;
  ruleId: string;
  label: string;
  createdAt: string;
}

const VAULT_TOKEN_RE = /\[VAULT:[A-Z0-9_]+_\d+\]/g;

function maskSecretPreview(value: string): string {
  const len = value.length;
  if (len <= 6) return "****";
  if (len <= 12) return `${value.slice(0, 2)}****${value.slice(-2)}`;
  return `${value.slice(0, 4)}****${value.slice(-3)}`;
}

export class ReversibleVault {
  private readonly valueToToken = new Map<string, string>();
  private readonly tokenToRecord = new Map<string, VaultRecord>();
  private readonly tagCounters = new Map<string, number>();

  /**
   * 为敏感明文分配（或复用）确定性会话占位符
   */
  tokenize(realValue: string, ruleId: string, label: string, vaultTag: string): string {
    const existing = this.valueToToken.get(realValue);
    if (existing) return existing;

    const cleanTag = vaultTag.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase() || "SECRET";
    const nextNum = (this.tagCounters.get(cleanTag) ?? 0) + 1;
    this.tagCounters.set(cleanTag, nextNum);

    const token = `[VAULT:${cleanTag}_${nextNum}]`;
    const record: VaultRecord = {
      token,
      realValue,
      ruleId,
      label,
      createdAt: new Date().toISOString(),
    };
    this.valueToToken.set(realValue, token);
    this.tokenToRecord.set(token, record);
    return token;
  }

  /**
   * 将文本中的 `[VAULT:...]` 占位符还原为真实值（仅限本地非出站工具调用）
   */
  detokenize(text: string): { text: string; restoredCount: number } {
    if (!text || !text.includes("[VAULT:")) {
      return { text, restoredCount: 0 };
    }
    let restoredCount = 0;
    const out = text.replace(VAULT_TOKEN_RE, (token) => {
      const rec = this.tokenToRecord.get(token);
      if (!rec) return token;
      restoredCount++;
      return rec.realValue;
    });
    return { text: out, restoredCount };
  }

  /**
   * 检查文本是否包含保险库占位符（用于阻止出站工具外泄占位符或尝试套取真值）
   */
  containsVaultToken(text: string): boolean {
    if (!text || !text.includes("[VAULT:")) return false;
    VAULT_TOKEN_RE.lastIndex = 0;
    return VAULT_TOKEN_RE.test(text);
  }

  listMasked(): VaultMaskedEntry[] {
    return [...this.tokenToRecord.values()].map((r) => ({
      token: r.token,
      ruleId: r.ruleId,
      label: r.label,
      preview: maskSecretPreview(r.realValue),
      createdAt: r.createdAt,
    }));
  }

  size(): number {
    return this.tokenToRecord.size;
  }

  clear(): number {
    const prev = this.tokenToRecord.size;
    this.valueToToken.clear();
    this.tokenToRecord.clear();
    this.tagCounters.clear();
    return prev;
  }
}
