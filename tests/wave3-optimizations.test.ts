import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { loadConfig } from "../src/config.ts";
import type { LLMClient } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { RpcEngine } from "../src/rpc/engine.ts";
import { WEB_UI_HTML } from "../src/rpc/web-ui.ts";
import { SessionTree } from "../src/session/tree.ts";
import { BUILTIN_SUBAGENT_PROFILES } from "../src/subagent/runner.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

describe("Wave-3 优化：Subagent 语义工具升级、跨会话检索与 Web UI 对齐", () => {
  test("内置 researcher / reviewer / coder 均已装配 batch_read、git_info 与语义导航工具", () => {
    for (const name of ["researcher", "reviewer", "coder"]) {
      const profile = BUILTIN_SUBAGENT_PROFILES.find((p) => p.name === name);
      expect(profile).toBeDefined();
      expect(profile?.tools).toContain("batch_read");
      expect(profile?.tools).toContain("git_info");
      expect(profile?.tools).toContain("code_outline");
      expect(profile?.tools).toContain("find_symbol");
      expect(profile?.tools).toContain("find_references");
    }
    // 确保只读角色不含 write / edit
    for (const roName of ["researcher", "reviewer"]) {
      const profile = BUILTIN_SUBAGENT_PROFILES.find((p) => p.name === roName);
      expect(profile?.tools).not.toContain("write");
      expect(profile?.tools).not.toContain("edit");
    }
  });

  test("SessionTree.searchSessions 与 RPC session.search 支持跨会话标题与正文全文检索", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-sess-search-"));
    try {
      const sessionsDir = join(dir, "sessions");
      const s1 = SessionTree.create(sessionsDir, dir);
      s1.setTitle("Prompt Caching 架构讨论");
      s1.appendMessage({ role: "user", content: "我们来优化 Anthropic ephemeral cache" });
      s1.appendMessage({ role: "assistant", content: "已落地 Prompt Caching 折扣计费。" });

      const s2 = SessionTree.create(sessionsDir, dir);
      s2.setTitle("其他会话也提到了 ephemeral");
      s2.appendMessage({ role: "user", content: "今天天气不错" });

      const hits = SessionTree.searchSessions(sessionsDir, "ephemeral");
      expect(hits.length).toBe(2);
      expect(hits.some((h) => h.summary.sessionId === s1.sessionId)).toBe(true);
      expect(hits[0]?.snippet.toLowerCase()).toContain("ephemeral");

      const config = loadConfig({ cwd: dir });
      const tools = createBuiltinRegistry();
      const hooks = new HookManager();
      const plugins = new PluginKernel({ cwd: dir, tools, hooks });
      const dummyClient: LLMClient = {
        async *streamChat() {
          yield { type: "done", finishReason: "stop" };
        },
      };
      const engine = new RpcEngine({
        client: dummyClient,
        config,
        tools,
        hooks,
        plugins,
        sessionsDir,
      });

      const rpcRes = await engine.dispatch({
        jsonrpc: "2.0",
        id: 1,
        method: "session.search",
        params: { query: "Prompt Caching" },
      });
      expect("result" in rpcRes).toBe(true);
      if ("result" in rpcRes) {
        const payload = rpcRes.result as { hits: Array<{ summary: { sessionId: string } }> };
        expect(payload.hits.length).toBe(1);
        expect(payload.hits[0]?.summary.sessionId).toBe(s1.sessionId);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Web UI 已包含小脑健康状态徽章与诊断渲染逻辑", () => {
    expect(WEB_UI_HTML).toContain("meta-fast-health");
    expect(WEB_UI_HTML).toContain("fastModelHealth");
    expect(WEB_UI_HTML).toContain("小脑根因分析");
  });
});
