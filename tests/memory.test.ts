import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import type { Message } from "../src/llm/types.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createMemoryPlugin } from "../src/plugin/memory-plugin.ts";
import { ToolRegistry } from "../src/tools/types.ts";

describe("Stage 5: L3 跨会话持久化记忆 (MemoryStore + memory-store 插件)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-memory-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("MemoryStore 项目/全局双库隔离、写入去重、搜索与重启持久化", () => {
    const projectDbPath = join(workDir, "project.db");
    const globalDbPath = join(workDir, "global.db");

    const store = new MemoryStore({ cwd: workDir, projectDbPath, globalDbPath });
    const w1 = store.write({
      scope: "global",
      category: "fact",
      content: "用户本机是 Apple M4 Pro (14 核)",
      pinned: true,
    });
    expect(w1.deduped).toBe(false);

    // 重复写入相同内容应去重
    const w1Dup = store.write({
      scope: "global",
      category: "fact",
      content: "用户本机是 Apple M4 Pro (14 核)",
    });
    expect(w1Dup.deduped).toBe(true);
    expect(w1Dup.item.id).toBe(w1.item.id);

    store.write({
      scope: "project",
      category: "decision",
      content: "ForkAgent 坚持零第三方运行时依赖",
    });

    store.close();

    // 模拟退出重开，验证 SQLite 跨会话持久化完整保留
    const reopened = new MemoryStore({
      cwd: workDir,
      projectDbPath,
      globalDbPath,
    });
    const all = reopened.search("", { scope: "all" });
    expect(all).toHaveLength(2);
    // 置顶条目排最前
    expect(all[0]?.content).toContain("Apple M4 Pro");

    const hit = reopened.search("零第三方", { scope: "project" });
    expect(hit).toHaveLength(1);

    expect(reopened.forget(hit[0]!.id, "project")).toBe(true);
    expect(reopened.search("零第三方", { scope: "project" })).toHaveLength(0);
    reopened.close();
  });

  test("memory-store 插件挂载工具/Hook/服务/命令，首步注入记忆，卸载后零残留", async () => {
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

    await kernel.register(
      createMemoryPlugin({
        projectDbPath: join(workDir, "p.db"),
        globalDbPath: join(workDir, "g.db"),
      }),
    );

    expect(kernel.getService("memory")).toBeDefined();
    expect(tools.get("memory_write")).toBeDefined();
    expect(tools.get("memory_search")).toBeDefined();
    expect(tools.get("memory_forget")).toBeDefined();
    expect(kernel.getCommand("/memory")).toBeDefined();

    // 通过大模型工具写入一条长期记忆
    const writeRes = await tools.execute(
      "memory_write",
      JSON.stringify({
        content: "所有 git commit 必须使用中文",
        scope: "project",
        category: "preference",
        pinned: true,
      }),
      { cwd: workDir },
    );
    expect(writeRes.isError).toBeUndefined();

    // 验证 beforeModel Hook 在 step=1 将记忆注入 user 消息前（不改 messages[0] 保缓存）
    const msgs: Message[] = [
      { role: "system", content: "STATIC_SYS" },
      { role: "user", content: "帮我提交代码" },
    ];
    await hooks.runBeforeModel({
      step: 1,
      model: "mock",
      messages: msgs,
      cwd: workDir,
    });
    expect(msgs[0]?.content).toBe("STATIC_SYS");
    expect(msgs[1]?.content).toContain("<long_term_memory>");
    expect(msgs[1]?.content).toContain("所有 git commit 必须使用中文");

    // 卸载插件后彻底清理工具、Hook、命令与服务
    await kernel.unmount("memory-store");
    expect(tools.get("memory_write")).toBeUndefined();
    expect(hooks.list()).toHaveLength(0);
    expect(kernel.getCommand("/memory")).toBeUndefined();
    expect(kernel.getService("memory")).toBeUndefined();
  });

  test("LIKE 通配符安全转义、按 query 精准召回注入与重复 close() 幂等", () => {
    const store = new MemoryStore({
      cwd: workDir,
      projectDbPath: join(workDir, "proj-esc.db"),
      globalDbPath: join(workDir, "glob-esc.db"),
    });
    store.write({ content: "折扣率 100% 封顶", scope: "project" });
    store.write({ content: "普通数字 1000 测试", scope: "project" });
    store.write({ content: "Redis 集群超时配置 5s", scope: "project" });

    // 搜索 "100%" 不应把 "%" 当成通配符误命中 "1000"
    const hits = store.search("100%", { scope: "project" });
    expect(hits.some((h) => h.content.includes("100%"))).toBe(true);
    expect(hits.some((h) => h.content.includes("1000"))).toBe(false);

    // formatContextBlock(limit=1, undefined, query) 应优先命中 query 相关记忆
    const block = store.formatContextBlock(1, undefined, "Redis");
    expect(block).toContain("Redis 集群超时配置");

    // 重复 close() 不抛异常
    store.close();
    expect(() => store.close()).not.toThrow();
  });
});
