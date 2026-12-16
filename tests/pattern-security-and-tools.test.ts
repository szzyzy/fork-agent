import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planExecutePattern } from "../src/agent/patterns/plan-execute.ts";
import {
  reflexionPattern,
  summarizeIterationToolEvidence,
} from "../src/agent/patterns/reflexion.ts";
import type { PatternEvent } from "../src/agent/patterns/types.ts";
import { PermissionEngine } from "../src/agent/permission-engine.ts";
import type {
  LLMClient,
  Message,
  StreamChatOptions,
  StreamEvent,
} from "../src/llm/types.ts";
import {
  createBuiltinRegistry,
  editTool,
  grepTool,
  writeTool,
} from "../src/tools/builtin.ts";
import { createCodeOutlineTool } from "../src/tools/code-index.ts";
import {
  pruneExpiredToolOutputs,
  spillLargeToolOutput,
} from "../src/tools/output-spill.ts";

async function collectPatternEvents(
  gen: AsyncGenerator<PatternEvent>,
): Promise<PatternEvent[]> {
  const out: PatternEvent[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

describe("权限多路径防绕过、连续状态范式与工具缓存/溢出闭环测试", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "fa-pat-sec-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("Upgrade 1: PermissionEngine 拦截 batch_read 多路径与派生读工具（code_outline/grep/lsp_*）对 read(...) deny 规则的绕过", () => {
    const engine = new PermissionEngine({
      cwd: workDir,
      getMode: () => "auto",
      getRules: () => ({
        allow: [],
        deny: ["read(.env*)", "read(secrets/*)"],
      }),
    });

    // 1) batch_read 混入第 2 个违规文件 .env.production -> 必须硬拦截且精确指向违规目标 .env.production
    const batchBlocked = engine.evaluate({
      id: "b1",
      name: "batch_read",
      arguments: JSON.stringify({
        files: [{ path: "README.md" }, { path: "./.env.production" }, { path: "src/index.ts" }],
      }),
    });
    expect(batchBlocked.action).toBe("deny");
    expect(batchBlocked.source).toBe("deny_rule");
    expect(batchBlocked.normalizedTarget).toBe(".env.production");
    expect(batchBlocked.matchedRule).toBe("read(.env*)");

    // 2) batch_read 全为安全文件 -> 正常放行
    const batchSafe = engine.evaluate({
      id: "b2",
      name: "batch_read",
      arguments: JSON.stringify({
        files: [{ path: "README.md" }, { path: "src/index.ts" }],
      }),
    });
    expect(batchSafe.action).toBe("allow");

    // 3) 派生源码读取工具（code_outline / grep 指定敏感文件 / lsp_hover）自动继承 read(...) deny 保护
    for (const [toolName, args] of [
      ["code_outline", { path: "secrets/keys.ts" }],
      ["grep", { pattern: "TOKEN", path: ".env.local" }],
      ["lsp_hover", { path: join(workDir, "secrets/keys.ts"), line: 1, character: 1 }],
    ] as const) {
      const res = engine.evaluate({
        id: `eq_${toolName}`,
        name: toolName,
        arguments: JSON.stringify(args),
      });
      expect(res.action).toBe("deny");
    }

    // 4) 用户通过人工弹窗添加 override read(.env*) 后，batch_read 一致放行并精确归因到被放行的 .env.production
    engine.addOverrideRule("read(.env*)");
    const batchOverridden = engine.evaluate({
      id: "b3",
      name: "batch_read",
      arguments: JSON.stringify({
        files: [{ path: "README.md" }, { path: ".env.production" }],
      }),
    });
    expect(batchOverridden.action).toBe("allow");
    expect(batchOverridden.source).toBe("user_override");
    expect(batchOverridden.normalizedTarget).toBe(".env.production");

    // 5) batch_read 若包含项目目录外路径，auto 模式下也精确标记 outside_project
    const batchOutside = engine.evaluate({
      id: "b4",
      name: "batch_read",
      arguments: JSON.stringify({
        files: [{ path: "README.md" }, { path: "/etc/hosts" }],
      }),
    });
    expect(batchOutside.action).toBe("allow");
    expect(batchOutside.pathRelation).toBe("outside_project");
  });

  test("Upgrade 2: Plan-Execute 透传前序对话背景、跨步共享已读工具结果、证据化 Re-plan 且不残留内部导航 user 消息", async () => {
    await writeFile(join(workDir, "auth.ts"), "export const JWT_TTL = 3600;\n", "utf-8");
    const tools = createBuiltinRegistry();
    tools.register({
      definition: {
        name: "verify_step",
        description: "模拟报错工具",
        parameters: { type: "object", properties: {} },
      },
      async execute() {
        return { output: "Error: token_ttl_too_short in auth.ts", isError: true };
      },
    });

    let plannerSawHistory = false;
    let step2SawStep1ReadOutput = false;
    let replannerSawToolErrorEvidence = false;
    let callIdx = 0;

    const client: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        callIdx++;
        const allText = opts.messages.map((m) => `${m.role}:${m.content}`).join("\n");

        if (callIdx === 1) {
          plannerSawHistory = allText.includes("我们刚才商定采用方案B");
          yield {
            type: "text_delta",
            text: JSON.stringify([
              { title: "读取并校验 auth.ts", objective: "读取 auth.ts 并运行 verify_step" },
              { title: "汇总结论", objective: "基于已读内容总结" },
            ]),
          };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        if (callIdx === 2) {
          // Step 1: 读取 auth.ts + 调用失败的 verify_step
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "pe_r1",
            name: "read",
            argumentsDelta: JSON.stringify({ path: "auth.ts" }),
          };
          yield {
            type: "tool_call_delta",
            index: 1,
            id: "pe_v1",
            name: "verify_step",
            argumentsDelta: "{}",
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        if (callIdx === 3) {
          yield { type: "text_delta", text: "第 1 步读取完成但校验报错" };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        if (allText.includes("Re-planner")) {
          replannerSawToolErrorEvidence = allText.includes("token_ttl_too_short");
          yield {
            type: "text_delta",
            text: JSON.stringify([{ title: "基于已读源码给出修复结论", objective: "直接复用已读 auth.ts" }]),
          };
          yield { type: "done", finishReason: "stop" };
          return;
        }
        // Step 2: 验证无需重读即可直接在共享消息链中看到 Step 1 的 JWT_TTL = 3600
        step2SawStep1ReadOutput = opts.messages.some(
          (m) => m.role === "tool" && m.content.includes("JWT_TTL = 3600"),
        );
        yield { type: "text_delta", text: "已复用 Step 1 读取的 JWT_TTL 完成分析" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const messages: Message[] = [
      { role: "system", content: "SYS" },
      { role: "user", content: "讨论鉴权改造方案" },
      { role: "assistant", content: "我们刚才商定采用方案B（调整 JWT_TTL）" },
      { role: "user", content: "按刚才定的方案执行计划" },
    ];

    await collectPatternEvents(
      planExecutePattern.run({
        client,
        model: "main",
        fastModel: "fast",
        messages,
        tools,
        cwd: workDir,
      }),
    );

    expect(plannerSawHistory).toBe(true);
    expect(replannerSawToolErrorEvidence).toBe(true);
    expect(step2SawStep1ReadOutput).toBe(true);
    // 主会话历史保留真实 tool 轨迹，且无合成的 [Plan-and-Execute · 当前执行第 ...] user 消息污染
    expect(
      messages.some(
        (m) => m.role === "user" && m.content.includes("[Plan-and-Execute · 当前执行第"),
      ),
    ).toBe(false);
    expect(messages.some((m) => m.role === "tool" && m.toolCallId === "pe_r1")).toBe(true);
    expect(messages.at(-1)?.role).toBe("assistant");
  });

  test("Upgrade 3: Reflexion 提炼客观工具证据喂给 Critic，并在写盘后保持跨轮工具状态连续（消除磁盘与记忆分裂）", async () => {
    const tools = createBuiltinRegistry();
    let actorRound = 0;
    let round2SawRound1WriteTool = false;
    let criticSawModifiedFileEvidence = false;

    const client: LLMClient = {
      async *streamChat(opts: StreamChatOptions): AsyncGenerator<StreamEvent> {
        const joined = opts.messages.map((m) => m.content).join("\n");
        if (joined.includes("Reflexion 批判评审专家")) {
          criticSawModifiedFileEvidence =
            joined.includes("已修改文件: calc.ts") &&
            joined.includes("客观工具执行证据");
          yield {
            type: "text_delta",
            text:
              actorRound === 1
                ? '{"score":6,"passed":false,"critique":"缺少除零保护","reflection":"在 calc.ts 基础上补充 b===0 判断"}'
                : '{"score":9,"passed":true,"critique":"已补齐边界","reflection":""}',
          };
          yield { type: "done", finishReason: "stop" };
          return;
        }

        actorRound++;
        if (actorRound === 1) {
          // 第 1 轮第 1 步：写盘 calc.ts
          const hasToolResult = opts.messages.some((m) => m.role === "tool" && m.toolCallId === "rf_w1");
          if (!hasToolResult) {
            yield {
              type: "tool_call_delta",
              index: 0,
              id: "rf_w1",
              name: "write",
              argumentsDelta: JSON.stringify({
                path: "calc.ts",
                content: "export const div = (a: number, b: number) => a / b;\n",
              }),
            };
            yield { type: "done", finishReason: "tool_calls" };
            return;
          }
          yield { type: "text_delta", text: "已完成初版 calc.ts" };
          yield { type: "done", finishReason: "stop" };
          return;
        }

        // 第 2 轮：必须能在上下文中看到第 1 轮已写入 calc.ts 的真实 tool 记录！
        round2SawRound1WriteTool = opts.messages.some(
          (m) => m.role === "tool" && m.toolCallId === "rf_w1",
        );
        const hasEditResult = opts.messages.some((m) => m.role === "tool" && m.toolCallId === "rf_e2");
        if (!hasEditResult) {
          yield {
            type: "tool_call_delta",
            index: 0,
            id: "rf_e2",
            name: "edit",
            argumentsDelta: JSON.stringify({
              path: "calc.ts",
              oldText: "export const div = (a: number, b: number) => a / b;",
              newText: "export const div = (a: number, b: number) => (b === 0 ? 0 : a / b);",
            }),
          };
          yield { type: "done", finishReason: "tool_calls" };
          return;
        }
        yield { type: "text_delta", text: "已增量补齐除零保护" };
        yield { type: "done", finishReason: "stop" };
      },
    };

    const messages: Message[] = [{ role: "user", content: "实现安全除法 calc.ts" }];
    await collectPatternEvents(
      reflexionPattern.run({
        client,
        model: "main",
        fastModel: "fast",
        messages,
        tools,
        cwd: workDir,
      }),
    );

    expect(criticSawModifiedFileEvidence).toBe(true);
    expect(round2SawRound1WriteTool).toBe(true);
    expect(
      messages.some((m) => m.role === "user" && m.content.includes("[Reflexion 反思记忆")),
    ).toBe(false);
    expect(messages.at(-1)?.content).toContain("已增量补齐除零保护");

    // 单元测试 summarizeIterationToolEvidence 错误自纠消除判定
    const ev = summarizeIterationToolEvidence(
      [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "t1", name: "edit", arguments: '{"path":"x.ts"}' }],
        },
        { role: "tool", toolCallId: "t1", name: "edit", content: "Error: miss" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "t2", name: "edit", arguments: '{"path":"x.ts"}' }],
        },
        { role: "tool", toolCallId: "t2", name: "edit", content: "已更新 x.ts" },
      ],
      tools,
    );
    expect(ev.mutatedWorkspace).toBe(true);
    expect(ev.unresolvedErrors).toEqual([]);
  });

  test("Upgrade 4: spillLargeToolOutput 同毫秒并发无碰撞、二次调用幂等防重落盘，且 pruneExpiredToolOutputs 按天数与数量上限清理", async () => {
    const spillDir = join(workDir, ".forkagent", "tool-outputs");
    const huge = Array.from({ length: 600 }, (_, i) => `line-${i}-${"x".repeat(30)}`).join("\n");

    // 1) 同批次连续 5 次落盘文件名绝不碰撞覆盖
    const batch = Array.from({ length: 5 }, () =>
      spillLargeToolOutput(huge, { spillDir, toolName: "read", maxInlineChars: 2000 }),
    );
    const uniquePaths = new Set(batch.map((b) => b.spilledPath));
    expect(uniquePaths.size).toBe(5);
    expect((await readdir(spillDir)).length).toBe(5);

    // 2) 已落盘输出再次经过 spillLargeToolOutput（如 afterTool Hook）保持幂等，不新增第 6 个文件
    const secondPass = spillLargeToolOutput(batch[0]!.output, {
      spillDir,
      toolName: "read",
      maxInlineChars: 2000,
    });
    expect(secondPass.output).toBe(batch[0]!.output);
    expect(secondPass.spilledPath).toBeUndefined();
    expect((await readdir(spillDir)).length).toBe(5);

    // 3) 将其中 2 个文件 mtime 设为 10 天前，并设置 maxFiles=2 -> 过期 2 个 + 超量最旧 1 个共清理 3 个
    const files = await readdir(spillDir);
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(join(spillDir, files[0]!), oldDate, oldDate);
    await utimes(join(spillDir, files[1]!), oldDate, oldDate);

    const removed = pruneExpiredToolOutputs(spillDir, 3, 2);
    expect(removed).toBe(3);
    expect((await readdir(spillDir)).length).toBe(2);
  });

  test("Upgrade 5: write/edit 改写同字节长度文件立即刷新 code_outline AST-lite 缓存、动态 relPath 与 grep contextLines 上下文合并", async () => {
    const subDir = join(workDir, "pkg");
    await mkdir(subDir, { recursive: true });
    const target = join(subDir, "mod.ts");

    await writeTool.execute(
      {
        path: target,
        content: [
          "// header line 1",
          "export function alphaFn() {",
          "  const stepA = 1;",
          "  const hitOne = true;",
          "  const hitTwo = true;",
          "  return stepA;",
          "}",
        ].join("\n"),
      },
      { cwd: workDir },
    );

    const outlineTool = createCodeOutlineTool();
    const firstOutline = await outlineTool.execute({ path: "pkg/mod.ts" }, { cwd: workDir });
    expect(firstOutline.output).toContain("alphaFn");
    expect(firstOutline.output).toContain("[pkg/mod.ts]");

    // 从子目录 cwd 调用同一文件缓存时，relPath 动态更新为 mod.ts 而非陈旧的 pkg/mod.ts
    const subOutline = await outlineTool.execute({ path: "mod.ts" }, { cwd: subDir });
    expect(subOutline.output).toContain("[mod.ts]");

    // 同长度原地重命名 alphaFn -> omegaFn（7 字符对 7 字符，文件字节数完全不变），缓存必须立即失效并反映新符号
    await editTool.execute(
      { path: target, oldText: "alphaFn", newText: "omegaFn" },
      { cwd: workDir },
    );
    const afterEditOutline = await outlineTool.execute({ path: "pkg/mod.ts" }, { cwd: workDir });
    expect(afterEditOutline.output).toContain("omegaFn");
    expect(afterEditOutline.output).not.toContain("alphaFn");

    // grepTool contextLines: 相邻命中行自动合并上下文区间，命中行用 `:`、上下文行用 `-`
    const grepRes = await grepTool.execute(
      { pattern: "hit", path: "pkg/mod.ts", contextLines: 1 },
      { cwd: workDir },
    );
    expect(grepRes.isError).toBeFalsy();
    expect(grepRes.output).toContain("pkg/mod.ts-3-   const stepA = 1;");
    expect(grepRes.output).toContain("pkg/mod.ts:4:   const hitOne = true;");
    expect(grepRes.output).toContain("pkg/mod.ts:5:   const hitTwo = true;");
    expect(grepRes.output).toContain("pkg/mod.ts-6-   return stepA;");
  });
});
