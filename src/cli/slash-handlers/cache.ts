import { getDefaultPromptCacheProfilesPath } from "../../config/prompt-cache-profiles.ts";
import {
  formatPromptCacheStatusLine,
  getPromptCacheManager,
  parsePromptCacheTtlSetting,
  type PromptCacheManager,
} from "../../llm/prompt-cache.ts";
import { ANSI } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

function formatDurationBrief(ms: number | undefined): string {
  if (!ms || ms <= 0) return "-";
  const sec = Math.round(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m${s > 0 ? `${String(s).padStart(2, "0")}s` : ""}` : `${s}s`;
}

function renderCacheStatus(mgr: PromptCacheManager): void {
  const snap = mgr.getSnapshot();
  const cfg = mgr.getConfig();
  const profiles = mgr.listRouteProfiles();

  console.log(`${ANSI.cyan}Prompt Cache 生命周期状态 (/cache)${ANSI.reset}`);
  console.log(`  当前活跃: ${formatPromptCacheStatusLine(snap)}`);
  if (snap.anomalyWarning) {
    console.log(`  ${ANSI.yellow}⚠ 命中异常诊断: ${snap.anomalyWarning}${ANSI.reset}`);
  }
  console.log(
    `  运行配置: ttl=${cfg.ttl} · keepalive=${cfg.keepalive ? "on" : "off"} · 上限=${cfg.maxIdleWarms}次/轮 · 最小保活前缀=${cfg.minWarmTokens} tokens`,
  );
  if (profiles.length === 0) {
    console.log(
      `${ANSI.dim}  已学习路由画像: (暂无，首轮多步对话后将自动按路由学习并落盘)${ANSI.reset}`,
    );
  } else {
    console.log(
      `${ANSI.dim}  已学习路由画像 (${profiles.length} 条 · ${getDefaultPromptCacheProfilesPath()}):${ANSI.reset}`,
    );
    for (const p of profiles.slice(0, 12)) {
      const ttlTag = p.observedTtlMs
        ? `${formatDurationBrief(p.observedTtlMs)}${p.calibrated ? "(实测)" : ""}`
        : "默认";
      const flags: string[] = [];
      if (p.supportsExplicit1h === false) flags.push("no-1h");
      if (p.supportsAnthropicCacheControl === false) flags.push("no-anth-cc");
      if (p.supportsOpenAICacheControl === false) flags.push("no-cc");
      if (p.supportsPromptCacheKey === false) flags.push("no-key");
      const flagText = flags.length > 0 ? ` [${flags.join(",")}]` : "";
      console.log(
        `    - ${ANSI.cyan}${p.provider}/${p.model}${ANSI.reset} ${ANSI.dim}(${p.api}) · TTL=${ttlTag} · hit=${p.hitCount} miss=${p.missCount}${flagText}${ANSI.reset}`,
      );
    }
  }
  console.log(
    `${ANSI.dim}  常用子命令: /cache ttl auto|5m|1h|off | /cache keepalive on|off | /cache reset [模型/路由]${ANSI.reset}\n`,
  );
}

type CacheSubHandler = (mgr: PromptCacheManager, rest: string[]) => void;

const CACHE_SUB_HANDLERS: Record<string, CacheSubHandler> = {
  status: (mgr) => renderCacheStatus(mgr),
  ttl: (mgr, rest) => {
    const raw = rest[1]?.trim().toLowerCase();
    if (!raw || !["auto", "5m", "1h", "off", "none"].includes(raw)) {
      console.log(`${ANSI.yellow}用法: /cache ttl <auto|5m|1h|off>${ANSI.reset}\n`);
      return;
    }
    const next = parsePromptCacheTtlSetting(raw);
    mgr.updateConfig({ ttl: next });
    console.log(
      `${ANSI.green}✓ 已切换本会话 Prompt Cache TTL 策略为 [${next}]${ANSI.reset}\n`,
    );
  },
  keepalive: (mgr, rest) => {
    const raw = rest[1]?.trim().toLowerCase();
    if (raw !== "on" && raw !== "off" && raw !== "true" && raw !== "false") {
      console.log(`${ANSI.yellow}用法: /cache keepalive <on|off>${ANSI.reset}\n`);
      return;
    }
    const enabled = raw === "on" || raw === "true";
    mgr.updateConfig({ keepalive: enabled });
    console.log(
      `${ANSI.green}✓ 已${enabled ? "开启" : "关闭"}本会话 Prompt Cache 空闲/长工具保活${ANSI.reset}\n`,
    );
  },
  reset: (mgr, rest) => {
    const filter = rest.slice(1).join(" ").trim() || undefined;
    const count = mgr.resetProfiles(filter);
    console.log(
      `${ANSI.green}✓ 已重置${filter ? `匹配 "${filter}" 的` : "全部"} Prompt Cache 学习画像与降级标记（清理持久化记录 ${count} 条）。${ANSI.reset}\n`,
    );
  },
};

export async function handleCacheSlashCommand(
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
): Promise<boolean | null> {
  if (parsed.cmd !== "/cache") return null;
  const mgr = getPromptCacheManager(ctx.getClient());
  if (!mgr) {
    console.log(`${ANSI.yellow}当前运行时未启用 Prompt Cache 管理器。${ANSI.reset}\n`);
    return false;
  }
  const sub = parsed.rest[0]?.toLowerCase() || "status";
  const handler = CACHE_SUB_HANDLERS[sub];
  if (!handler) {
    console.log(
      `${ANSI.yellow}未知子命令 "${sub}"。用法: /cache [status | ttl <auto|5m|1h|off> | keepalive <on|off> | reset [路由]]${ANSI.reset}\n`,
    );
    return false;
  }
  handler(mgr, parsed.rest);
  return false;
}
