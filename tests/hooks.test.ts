import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bashGuardHook,
  createDefaultHookManager,
  redactSecrets,
  secretRedactorHook,
  toolOutputSpillerHook,
} from "../src/agent/builtin-hooks.ts";
import {
  defineHook,
  discoverCustomHooks,
  HookManager,
} from "../src/agent/hooks.ts";
import {
  createPermissionHook,
  isReadOnlyBashCommand,
  type PermissionMode,
} from "../src/agent/permission.ts";
import { runAgentLoop } from "../src/agent/loop.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

class DangerousBashMockLLM implements LLMClient {
  private calls = 0;
  public lastMessages: Message[] = [];

  async *streamChat(options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    this.calls++;
    this.lastMessages = structuredClone(options.messages);
    if (this.calls === 1) {
      yield {
        type: "tool_call_delta",
        index: 0,
        id: "c_rm",
        name: "bash",
        argumentsDelta: '{"command":"rm -rf /"}',
      };
      yield { type: "done", finishReason: "tool_calls" };
      return;
    }
    yield { type: "text_delta", text: "好的，我改用安全命令。" };
    yield { type: "done", finishReason: "stop" };
  }
}

describe("上下文 Hook 管道 (HookManager + 内置护栏 + 自定义扩展)", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-hooks-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("bashGuardHook 拦截高危命令且放行正常命令，并在 AgentLoop 中把拒绝原因喂回模型自纠", async () => {
    const safeRes = await bashGuardHook.beforeTool!({
      step: 1,
      call: { id: "1", name: "bash", arguments: '{"command":"git status"}' },
      cwd: workDir,
    });
    expect(safeRes).toBeUndefined();

    const blockedRes = await bashGuardHook.beforeTool!({
      step: 1,
      call: { id: "2", name: "bash", arguments: '{"command":"git push --force origin main"}' },
      cwd: workDir,
    });
    expect(blockedRes?.block).toBe(true);

    // 端到端验证：AgentLoop 中拦截 rm -rf /，不会执行命令，而是把安全报错作为 tool 结果喂给第 2 轮
    const llm = new DangerousBashMockLLM();
    const messages: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "清一下根目录" },
    ];
    for await (const _ev of runAgentLoop({
      client: llm,
      model: "mock",
      messages,
      tools: createBuiltinRegistry(),
      hooks: createDefaultHookManager(),
      cwd: workDir,
    })) {
      // consume
    }

    const toolMsg = llm.lastMessages.find((m) => m.role === "tool");
    expect(toolMsg?.content).toContain("bash-guard");
    expect(messages[messages.length - 1]?.content).toBe("好的，我改用安全命令。");
  });

  test("secretRedactorHook 自动脱敏 sk-/ghp_/AKIA/.env 密钥", async () => {
    const raw = [
      "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop",
      "GITHUB_TOKEN=ghp_1234567890abcdefghijklmnop",
      "AWS=AKIAIOSFODNN7EXAMPLE",
      "MY_SECRET=super_secret_value_123",
    ].join("\n");

    const { text, count } = redactSecrets(raw);
    expect(count).toBeGreaterThanOrEqual(4);
    expect(text).not.toContain("1234567890abcdefghijklmnop");
    expect(text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(text).not.toContain("super_secret_value_123");
    expect(text).toContain("[REDACTED");

    const manager = new HookManager().use(secretRedactorHook);
    const after = await manager.runAfterTool({
      step: 1,
      call: { id: "1", name: "read", arguments: "{}" },
      result: { output: raw },
      durationMs: 1,
      cwd: workDir,
    });
    expect(after.result.output).not.toContain("super_secret_value_123");
  });

  test("HookManager 故障隔离：单个异常 Hook 不会拖垮后续 Hook 执行", async () => {
    const manager = new HookManager()
      .use(
        defineHook({
          name: "broken-hook",
          description: "故意抛错",
          afterTool() {
            throw new Error("boom");
          },
        }),
      )
      .use(
        defineHook({
          name: "append-tag",
          description: "追加标记",
          afterTool({ result }) {
            return { result: { ...result, output: `${result.output} [OK]` } };
          },
        }),
      );

    const out = await manager.runAfterTool({
      step: 1,
      call: { id: "1", name: "read", arguments: "{}" },
      result: { output: "hello" },
      durationMs: 1,
      cwd: workDir,
    });

    expect(out.result.output).toBe("hello [OK]");
    expect(toolOutputSpillerHook.name).toBe("tool-output-spiller");
  });

  test("discoverCustomHooks 自动动态加载项目 hooks/*.ts 自定义扩展", async () => {
    await mkdir(join(workDir, "hooks"), { recursive: true });
    await writeFile(
      join(workDir, "hooks", "demo-hook.ts"),
      `export default {
        name: "demo-custom",
        description: "测试自定义 Hook",
        afterTool({ result }) {
          return { result: { ...result, output: result.output + " [CUSTOM]" } };
        }
      };`,
    );

    const custom = await discoverCustomHooks(workDir, { includeGlobal: false });
    expect(custom).toHaveLength(1);
    expect(custom[0]?.name).toBe("demo-custom");
    expect(custom[0]?.source).toBe("custom");
  });

  test("P1-1 permission-guard：plan 模式拦截写工具并放行只读命令；ask 模式支持一次性/会话级审批与拒绝", async () => {
    expect(isReadOnlyBashCommand("git status")).toBe(true);
    expect(isReadOnlyBashCommand("ls -la src")).toBe(true);
    expect(isReadOnlyBashCommand("echo hi > a.txt")).toBe(false);
    expect(isReadOnlyBashCommand("ls | tee evil.txt")).toBe(false);
    expect(isReadOnlyBashCommand("rm -rf tmp")).toBe(false);

    let mode: PermissionMode = "plan";
    let askCount = 0;
    const permHook = createPermissionHook({
      getMode: () => mode,
      askApproval: async (call) => {
        askCount++;
        return call.name === "write" ? "allow_session" : "deny";
      },
    });
    const hm = new HookManager().use(permHook);

    // plan 模式：拦截 write，放行只读 bash
    const blockedWrite = await hm.runBeforeTool({
      step: 1,
      call: { id: "1", name: "write", arguments: '{"path":"a.ts","content":"x"}' },
      cwd: workDir,
    });
    expect(blockedWrite.blocked).toBe(true);
    expect(blockedWrite.reason).toContain("Plan 只读模式");

    const okReadonlyBash = await hm.runBeforeTool({
      step: 1,
      call: { id: "2", name: "bash", arguments: '{"command":"git status"}' },
      cwd: workDir,
    });
    expect(okReadonlyBash.blocked).toBe(false);

    // ask 模式：write 选 allow_session 后第二次不再弹窗；edit 选 deny 被拦截
    mode = "ask";
    const w1 = await hm.runBeforeTool({
      step: 2,
      call: { id: "3", name: "write", arguments: '{"path":"a.ts","content":"x"}' },
      cwd: workDir,
    });
    const w2 = await hm.runBeforeTool({
      step: 3,
      call: { id: "4", name: "write", arguments: '{"path":"b.ts","content":"y"}' },
      cwd: workDir,
    });
    expect(w1.blocked).toBe(false);
    expect(w2.blocked).toBe(false);
    expect(askCount).toBe(1);

    const deniedEdit = await hm.runBeforeTool({
      step: 4,
      call: { id: "5", name: "edit", arguments: "{}" },
      cwd: workDir,
    });
    expect(deniedEdit.blocked).toBe(true);
    expect(deniedEdit.reason).toContain("用户已拒绝");
  });
});
