import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { isReadOnlyBashCommand } from "../src/agent/permission.ts";
import { resolvePlanSlashDirective } from "../src/cli/repl-plan.ts";
import {
  loadUserPreferences,
  saveUserPreferences,
} from "../src/config/preferences.ts";
import { OpenAICompatClient } from "../src/llm/openai-client.ts";
import { anthropicProtocolAdapter } from "../src/llm/protocols/anthropic.ts";
import { toGeminiPayload } from "../src/llm/protocols/gemini.ts";
import type { LLMClient, StreamChatOptions, StreamEvent } from "../src/llm/types.ts";
import { definePlugin, PluginKernel } from "../src/plugin/kernel.ts";
import { SessionTree } from "../src/session/tree.ts";
import { FsSnapshotStore } from "../src/snapshot/fs-store.ts";
import { SnapshotManager } from "../src/snapshot/manager.ts";
import { SubagentManager } from "../src/subagent/runner.ts";
import {
  createSubagentWorktree,
  inspectWorktreeChanges,
  removeSubagentWorktree,
} from "../src/subagent/worktree.ts";
import { createBuiltinRegistry, editTool, readTool } from "../src/tools/builtin.ts";
import { ToolRegistry } from "../src/tools/types.ts";
import { htmlToReadableMarkdown, isBlockedSsrfHost } from "../src/tools/web-fetch.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("10 轮深度审计回归测试套件", () => {
  test("Round 1: Gemini 协议将并发工具调用的多个 tool 消息合并至同一 user turn", () => {
    const payload = toGeminiPayload({
      model: "gemini-2.5-pro",
      messages: [
        { role: "user", content: "检查两个文件" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "c1", name: "read", arguments: '{"path":"a.ts"}' },
            { id: "c2", name: "read", arguments: '{"path":"b.ts"}' },
          ],
        },
        { role: "tool", toolCallId: "c1", name: "read", content: "A" },
        { role: "tool", toolCallId: "c2", name: "read", content: "B" },
      ],
    });
    expect(payload.contents).toHaveLength(3);
    expect(payload.contents[2]?.role).toBe("user");
    expect(payload.contents[2]?.parts).toHaveLength(2);
  });

  test("Round 1: OpenAI & Anthropic SSE 流内 error 事件显式抛出而非静默完成", async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/chat/completions")) {
          const sse = 'data: {"error":{"message":"upstream rate limited"}}\n\n';
          return new Response(sse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        const anthSse =
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
        return new Response(anthSse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }) as typeof fetch;

      const openai = new OpenAICompatClient({
        apiKey: "test-key",
        baseUrl: "https://example.invalid/v1///",
        maxRetries: 0,
      });
      await expect(async () => {
        for await (const _ev of openai.streamChat({
          model: "gpt-test",
          messages: [{ role: "user", content: "hi" }],
        })) {
          // consume
        }
      }).toThrow(/upstream rate limited/);

      const anth = anthropicProtocolAdapter.createClient({
        api: "anthropic",
        apiKey: "test-key",
        baseUrl: "https://example.invalid/v1",
      });
      await expect(async () => {
        for await (const _ev of anth.streamChat({
          model: "claude-test",
          messages: [{ role: "user", content: "hi" }],
        })) {
          // consume
        }
      }).toThrow(/Overloaded/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("Round 2: editTool 保留 $& / $$ / $1 原文不损坏，readTool 优雅拒绝目录，SSRF 与 HTML 实体边界防护", async () => {
    const dir = makeTempDir("fa-r2-");
    const file = join(dir, "sample.txt");
    writeFileSync(file, "PRICE=OLD\nPRICE=OLD\n", "utf-8");

    const editRes = await editTool.execute(
      { path: "sample.txt", oldText: "OLD", newText: "$$100 $& $'", replaceAll: true },
      { cwd: dir },
    );
    expect(editRes.isError).toBeFalsy();
    expect(readFileSync(file, "utf-8")).toBe("PRICE=$$100 $& $'\nPRICE=$$100 $& $'\n");

    const dirRead = await readTool.execute({ path: "." }, { cwd: dir });
    expect(dirRead.isError).toBe(true);
    expect(dirRead.output).toContain("目录");

    expect(isBlockedSsrfHost("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedSsrfHost("::ffff:7f00:1")).toBe(true);
    expect(isBlockedSsrfHost("100.100.100.200")).toBe(true);
    expect(isBlockedSsrfHost("example.com")).toBe(false);

    const md = htmlToReadableMarkdown("<p>ok &#99999999; &#x110000; &#65;</p>");
    expect(md).toContain("ok");
    expect(md).toContain("A");
  });

  test("Round 3: PluginKernel 手动调用工具 disposer 时同步清理 rec.tools 防止重复挂载泄漏", async () => {
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: process.cwd(), tools, hooks });
    let disposeTool: (() => void) | undefined;

    await kernel.register(
      definePlugin({
        name: "dyn-plugin",
        description: "dynamic tool test",
        setup(ctx) {
          disposeTool = ctx.registerTool({
            definition: {
              name: "dyn_echo",
              description: "echo",
              parameters: { type: "object", properties: {} },
            },
            async execute() {
              return { output: "ok" };
            },
          });
        },
      }),
    );

    expect(kernel.list()[0]?.tools).toEqual(["dyn_echo"]);
    disposeTool?.();
    expect(kernel.list()[0]?.tools).toEqual([]);
    expect(tools.get("dyn_echo")).toBeUndefined();
  });

  test("Round 4: Subagent 预中止信号返回 ok=false，worktree 内新建 commit 时判定为 dirty 不误删", async () => {
    const dir = makeTempDir("fa-r4-");
    const dummyClient: LLMClient = {
      async *streamChat(_opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        yield { type: "text_delta", text: "should not run" };
        yield { type: "done", finishReason: "stop" };
      },
    };
    const mgr = new SubagentManager({
      cwd: dir,
      client: dummyClient,
      model: "main",
      fastModel: "fast",
      tools: createBuiltinRegistry(),
      projectStorePath: join(dir, "proj-sub.yml"),
      globalStorePath: join(dir, "glob-sub.yml"),
    });
    const ac = new AbortController();
    ac.abort();
    const res = await mgr.run({
      agent: "researcher",
      task: "test",
      signal: ac.signal,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("中止");

    // 验证 worktree 内 git commit 不会被 inspectWorktreeChanges 误判为干净而删除
    const runGit = (cwd: string, args: string[]) =>
      Bun.spawnSync(["git", ...args], { cwd });
    runGit(dir, ["init"]);
    runGit(dir, ["config", "user.email", "test@example.com"]);
    runGit(dir, ["config", "user.name", "Test"]);
    writeFileSync(join(dir, "init.txt"), "v1\n", "utf-8");
    runGit(dir, ["add", "."]);
    runGit(dir, ["commit", "-m", "init"]);

    const handle = await createSubagentWorktree(dir, "coder");
    try {
      writeFileSync(join(handle.path, "feature.txt"), "committed\n", "utf-8");
      runGit(handle.path, ["add", "."]);
      runGit(handle.path, ["commit", "-m", "feat"]);
      const changes = await inspectWorktreeChanges(handle.path, handle.baseCommit);
      expect(changes.dirty).toBe(true);
      expect(changes.commitsAhead).toBe(1);
    } finally {
      await removeSubagentWorktree(handle);
    }
  });

  test("Round 5: SessionTree 崩溃残缺行容错、FsSnapshotStore 历史快照 diff 与多级过期重挂", async () => {
    const dir = makeTempDir("fa-r5-");
    const tree = SessionTree.create(join(dir, "sessions"), dir, "crash-test");
    tree.appendMessage({ role: "user", content: "hello" });
    appendFileSync(tree.filePath, '{"type":"message","broken_json":', "utf-8");

    const reloaded = SessionTree.load(tree.filePath);
    expect(reloaded.getActiveMessages("SYS")).toHaveLength(2);

    // FsSnapshotStore.diff(snap1, snap2) 应读取 snap2 副本而非实时工作区
    const ws = makeTempDir("fa-r5-fs-");
    const snapDir = join(ws, ".forkagent", "snapshots");
    const store = new FsSnapshotStore(ws, snapDir, [".forkagent/**"]);
    writeFileSync(join(ws, "a.txt"), "v1\n", "utf-8");
    const s1 = await store.capture("s1", null);
    writeFileSync(join(ws, "a.txt"), "v2-updated\n", "utf-8");
    const s2 = await store.capture("s2", {
      dirPath: s1!.dirPath,
      manifestHash: s1!.manifestHash,
    });
    // 修改实时工作区为 v3，确保 diff(s1, s2) 仍对比 v1 -> v2-updated
    writeFileSync(join(ws, "a.txt"), "v3-live\n", "utf-8");
    const diff = await store.diff(
      { dirPath: s1!.dirPath, manifestHash: s1!.manifestHash },
      { dirPath: s2!.dirPath, manifestHash: s2!.manifestHash },
    );
    expect(diff.patch).toContain("+v2-updated");
    expect(diff.patch).not.toContain("v3-live");

    // SnapshotManager 多级祖先连续过期时，存活子节点 parentId 正确上溯至 null
    const mgr = new SnapshotManager({ cwd: ws, dir: join(ws, ".snaps"), retentionDays: 1 });
    writeFileSync(join(ws, "a.txt"), "m1\n", "utf-8");
    const e1 = await mgr.captureIfChanged({ tool: "write", step: 1 });
    writeFileSync(join(ws, "a.txt"), "m2-longer\n", "utf-8");
    const e2 = await mgr.captureIfChanged({ tool: "write", step: 2 });
    writeFileSync(join(ws, "a.txt"), "m3-even-longer\n", "utf-8");
    const e3 = await mgr.captureIfChanged({ tool: "write", step: 3 });
    expect(e1 && e2 && e3).toBeTruthy();
    const pruned = mgr.pruneExpired(Date.now() + 3 * 24 * 60 * 60 * 1000);
    expect(pruned).toBe(2);
    expect(mgr.head()?.parentId).toBeNull();
  });

  test("Round 6: Plan 模式只读 bash 拦截换行注入、后台 &、find -delete/-exec 与 git branch -D", () => {
    expect(isReadOnlyBashCommand("ls -la")).toBe(true);
    expect(isReadOnlyBashCommand("find src -name '*.ts'")).toBe(true);
    expect(isReadOnlyBashCommand("git branch -a")).toBe(true);

    expect(isReadOnlyBashCommand("ls\nrm -rf /")).toBe(false);
    expect(isReadOnlyBashCommand("ls & rm -rf /")).toBe(false);
    expect(isReadOnlyBashCommand("find . -delete")).toBe(false);
    expect(isReadOnlyBashCommand("find . -exec rm {} +")).toBe(false);
    expect(isReadOnlyBashCommand("git branch -D main")).toBe(false);
  });

  test("Round 8 & 9: preferences 含冒号模型 ID 往返无损 & /proceed 阻止目录穿越", () => {
    const dir = makeTempDir("fa-r89-");
    const prefPath = join(dir, "preferences.yml");
    saveUserPreferences(
      { modelReasoning: { "ollama/qwen2.5:14b": "high" } },
      prefPath,
    );
    const loaded = loadUserPreferences(prefPath);
    expect(loaded.modelReasoning?.["ollama/qwen2.5:14b"]).toBe("high");

    const readme = join(dir, "README.md");
    writeFileSync(readme, "# Original README\n", "utf-8");
    const out = resolvePlanSlashDirective({
      trimmed: "/proceed ../../README.md",
      firstTok: "/proceed",
      restToks: ["../../README.md"],
      cwd: dir,
      currentPlanFile: null,
      planRetentionDays: 3,
    });
    expect(out?.executingPlanFile).toBeUndefined();
    expect(readFileSync(readme, "utf-8")).toBe("# Original README\n");
  });
});
