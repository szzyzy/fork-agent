import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookManager } from "../src/agent/hooks.ts";
import { loadConfig } from "../src/config.ts";
import type { ChatStreamParams, LLMClient, StreamEvent } from "../src/llm/types.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createSubagentPlugin } from "../src/plugin/subagent-plugin.ts";
import { computeSlashCompletions } from "../src/cli/commands.ts";
import {
  extractInlineSubagentMentions,
  formatSubagentDirectiveForTurn,
  SubagentManager,
} from "../src/subagent/runner.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

/**
 * 轻量 Mock LLMClient：记录每次调用的模型名与可见工具清单，并返回预设回复
 */
function createMockLLMClient(
  handler: (params: ChatStreamParams) => string,
): { client: LLMClient; calls: ChatStreamParams[] } {
  const calls: ChatStreamParams[] = [];
  const client: LLMClient = {
    async *streamChat(params: ChatStreamParams): AsyncGenerator<StreamEvent> {
      calls.push(params);
      const text = handler(params);
      yield { type: "text_delta", text };
      yield { type: "done", finishReason: "stop" };
    },
    async listModels() {
      return [];
    },
  };
  return { client, calls };
}

async function initTempGitRepo(dir: string): Promise<void> {
  const cmds = [
    ["git", "init"],
    ["git", "config", "user.email", "test@forkagent.local"],
    ["git", "config", "user.name", "ForkAgent Test"],
  ];
  for (const cmd of cmds) {
    const p = Bun.spawn(cmd, { cwd: dir, stdout: "pipe", stderr: "pipe" });
    await p.exited;
  }
  await writeFile(join(dir, "README.md"), "# Demo Repo\n", "utf-8");
  for (const cmd of [
    ["git", "add", "-A"],
    ["git", "commit", "-m", "init"],
  ]) {
    const p = Bun.spawn(cmd, { cwd: dir, stdout: "pipe", stderr: "pipe" });
    await p.exited;
  }
}

describe("Stage 6: Subagent 多代理协作（原生引擎 + 外部 CLI + git worktree）", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "forkagent-subagent-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  test("原生 native 子代理：路由小脑模型、严格遵守工具白名单并自动屏蔽递归工具", async () => {
    const tools = createBuiltinRegistry();
    const hooks = new HookManager();
    const { client, calls } = createMockLLMClient((params) => {
      const toolNames = (params.tools ?? []).map((t) => t.name).join(",");
      return `调研完成|model=${params.model}|tools=${toolNames}`;
    });

    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });
    await kernel.register(
      createSubagentPlugin({
        client,
        model: "brain-model",
        fastModel: "cerebellum-fast",
        tools,
        hooks,
      }),
    );

    expect(tools.get("delegate_subagent")).toBeDefined();
    expect(tools.get("parallel_subagents")).toBeDefined();
    const subagentCmd = kernel.getCommand("/subagent");
    expect(subagentCmd).toBeDefined();
    expect(typeof subagentCmd?.execute).toBe("function");
    expect(subagentCmd?.desc.length).toBeGreaterThan(0);
    await subagentCmd!.execute("list");

    const res = await tools.execute(
      "delegate_subagent",
      JSON.stringify({
        agent: "researcher",
        task: "分析项目结构",
        context: "重点关注 src/",
      }),
      { cwd: workDir },
    );

    expect(res.isError).toBe(false);
    expect(res.output).toContain("model=cerebellum-fast");
    expect(res.output).toContain("read");
    expect(res.output).toContain("batch_read");
    expect(res.output).toContain("git_info");
    expect(res.output).toContain("bash");
    expect(res.output).not.toContain("write");
    // 确认未将递归工具暴露给子代理
    expect(res.output).not.toContain("delegate_subagent");
    expect(res.output).not.toContain("parallel_subagents");
    expect(calls.length).toBe(1);

    // 热卸载插件后工具与命令零残留
    await kernel.unmount("subagent");
    expect(tools.get("delegate_subagent")).toBeUndefined();
    expect(tools.get("parallel_subagents")).toBeUndefined();
    expect(kernel.getCommand("/subagent")).toBeUndefined();
  });

  test("外部 CLI 子代理：支持 arg 模板、stdin 传参、JSON 解析、环境变量展开与超时强杀", async () => {
    process.env.SUBAGENT_TEST_KEY = "cli-secret-888";
    const mockCliPath = join(workDir, "mock-cli.ts");
    await writeFile(
      mockCliPath,
      `
const args = process.argv.slice(2);
const mode = args[0];
if (mode === "json-arg") {
  const task = args[1] ?? "";
  console.log(JSON.stringify({
    type: "final",
    result: \`CLI_OK:\${task}|KEY=\${process.env.INJECTED_KEY}|CWD=\${process.cwd()}\`
  }));
} else if (mode === "stdin") {
  const input = await new Response(Bun.stdin.stream()).text();
  console.log("STDIN_ECHO:" + input.trim());
} else if (mode === "hang") {
  await Bun.sleep(5000);
}
`,
      "utf-8",
    );

    try {
      const { client } = createMockLLMClient(() => "unused");
      const manager = new SubagentManager({
        cwd: workDir,
        client,
        model: "brain",
        fastModel: "fast",
        tools: createBuiltinRegistry(),
        customProfiles: {
          "mock-claude": {
            backend: "cli",
            command: process.execPath,
            args: ["run", mockCliPath, "json-arg", "{{task}}"],
            outputMode: "json",
            env: { INJECTED_KEY: "${SUBAGENT_TEST_KEY}" },
          },
          "mock-stdin": {
            backend: "cli",
            command: process.execPath,
            args: ["run", mockCliPath, "stdin"],
            inputMode: "stdin",
            outputMode: "text",
          },
          "mock-slow": {
            backend: "cli",
            command: process.execPath,
            args: ["run", mockCliPath, "hang"],
            timeoutMs: 250,
          },
        },
      });

      const r1 = await manager.run({ agent: "mock-claude", task: "检查安全漏洞" });
      expect(r1.ok).toBe(true);
      expect(r1.backend).toBe("cli");
      expect(r1.output).toContain("CLI_OK:检查安全漏洞|KEY=cli-secret-888");

      const r2 = await manager.run({ agent: "mock-stdin", task: "通过标准输入传递的多行任务" });
      expect(r2.ok).toBe(true);
      expect(r2.output).toBe("STDIN_ECHO:通过标准输入传递的多行任务");

      const r3 = await manager.run({ agent: "mock-slow", task: "触发超时" });
      expect(r3.ok).toBe(false);
      expect(r3.error).toContain("执行超时");
    } finally {
      delete process.env.SUBAGENT_TEST_KEY;
    }
  });

  test("git worktree 隔离：无改动自动回收，有代码改动保留独立分支且不污染主工作区", async () => {
    await initTempGitRepo(workDir);

    const writerCli = join(workDir, "writer-cli.ts");
    await writeFile(
      writerCli,
      `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const mode = process.argv[2];
if (mode === "write") {
  writeFileSync(join(process.cwd(), "feature.txt"), "hello from worktree\\n", "utf-8");
  console.log("已写入 feature.txt");
} else {
  console.log("只读检查完毕");
}
`,
      "utf-8",
    );

    const { client } = createMockLLMClient(() => "unused");
    const manager = new SubagentManager({
      cwd: workDir,
      client,
      model: "brain",
      fastModel: "fast",
      tools: createBuiltinRegistry(),
      customProfiles: {
        "cli-readonly": {
          backend: "cli",
          command: process.execPath,
          args: ["run", writerCli, "readonly"],
          worktree: true,
        },
        "cli-writer": {
          backend: "cli",
          command: process.execPath,
          args: ["run", writerCli, "write"],
          worktree: true,
        },
      },
    });

    // 1. 只读任务：无文件改动 -> 自动回收 worktree
    const cleanRes = await manager.run({ agent: "cli-readonly", task: "只读" });
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.worktreeKept).toBe(false);
    expect((await manager.listWorktrees()).length).toBe(0);

    // 2. 写代码任务：产生新文件 -> 保留独立 worktree，主工作区保持干净
    const dirtyRes = await manager.run({ agent: "cli-writer", task: "写新功能" });
    expect(dirtyRes.ok).toBe(true);
    expect(dirtyRes.worktreeKept).toBe(true);
    expect(dirtyRes.worktreeBranch).toStartWith("subagent/cli-writer-");
    expect(dirtyRes.gitDiffStat).toContain("feature.txt");
    expect(existsSync(join(workDir, "feature.txt"))).toBe(false);
    expect(existsSync(join(dirtyRes.worktreePath!, "feature.txt"))).toBe(true);

    // 3. cleanWorktrees 一键清理
    const cleaned = await manager.cleanWorktrees();
    expect(cleaned).toBe(1);
    expect((await manager.listWorktrees()).length).toBe(0);
  });

  test("parallel_subagents 混合并发扇出（native + 外部 CLI 同时执行）", async () => {
    const echoCli = join(workDir, "echo-cli.ts");
    await writeFile(
      echoCli,
      `console.log("EXTERNAL:" + (process.argv[2] ?? ""));`,
      "utf-8",
    );

    const tools = createBuiltinRegistry();
    const hooks = new HookManager();
    const { client } = createMockLLMClient(() => "NATIVE_REPORT_OK");
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

    await kernel.register(
      createSubagentPlugin({
        client,
        model: "brain",
        fastModel: "fast",
        tools,
        hooks,
        customProfiles: {
          "ext-cli": {
            backend: "cli",
            command: process.execPath,
            args: ["run", echoCli, "{{task}}"],
          },
        },
      }),
    );

    const res = await tools.execute(
      "parallel_subagents",
      JSON.stringify({
        tasks: [
          { agent: "researcher", task: "调研模块 A" },
          { agent: "ext-cli", task: "外部评审 B" },
        ],
      }),
      { cwd: workDir },
    );

    expect(res.isError).toBe(false);
    expect(res.output).toContain("2/2 成功");
    expect(res.output).toContain("NATIVE_REPORT_OK");
    expect(res.output).toContain("EXTERNAL:外部评审 B");
  });

  test("loadConfig 正确解析 forkagent.yml 中的 subagents 配置块", async () => {
    await writeFile(
      join(workDir, "forkagent.yml"),
      `
subagents:
  sec-audit:
    backend: native
    description: 安全审计员
    prompt: review
    model: fast
    tools: [read, bash]
    max_steps: 6
  claude:
    command: claude
    args: ["-p", "{{task}}", "--output-format", "json"]
    output_mode: json
    worktree: true
    timeout_ms: 90000
`,
      "utf-8",
    );

    const cfg = loadConfig({ cwd: workDir });
    expect(cfg.subagents["sec-audit"]).toEqual({
      backend: "native",
      description: "安全审计员",
      promptProfile: "review",
      model: "fast",
      tools: ["read", "bash"],
      maxSteps: 6,
    });
    expect(cfg.subagents.claude).toEqual({
      command: "claude",
      args: ["-p", "{{task}}", "--output-format", "json"],
      outputMode: "json",
      worktree: true,
      timeoutMs: 90000,
    });
  });

  test("AI 自助对接闭环 (manage_subagent): probe 探测 --help -> upsert 持久化热生效 -> test 验证 -> 启停与删除", async () => {
    const projectStore = join(workDir, ".forkagent", "subagents.yml");
    const globalStore = join(workDir, "fake-global-subagents.yml");
    const mockTool = join(workDir, "my-agent-cli.ts");
    await writeFile(
      mockTool,
      `
const arg = process.argv[2] ?? "";
if (arg === "--help") {
  console.log("Usage: my-agent-cli --prompt <task>");
} else {
  console.log("MY_AGENT_REPLY:" + (process.argv[3] ?? arg));
}
`,
      "utf-8",
    );

    const tools = createBuiltinRegistry();
    const hooks = new HookManager();
    const { client } = createMockLLMClient(() => "ok");
    const kernel = new PluginKernel({ cwd: workDir, tools, hooks });

    await kernel.register(
      createSubagentPlugin({
        client,
        model: "brain",
        fastModel: "fast",
        tools,
        hooks,
        projectStorePath: projectStore,
        globalStorePath: globalStore,
      }),
    );

    // 1. probe 探测本机可执行命令
    const probeRes = await tools.execute(
      "manage_subagent",
      JSON.stringify({ action: "probe", command: process.execPath }),
      { cwd: workDir },
    );
    expect(probeRes.isError).toBe(false);
    expect(probeRes.output).toContain("路径:");

    // 2. upsert 持久化写入项目级 subagents.yml 并立刻热生效
    const upsertRes = await tools.execute(
      "manage_subagent",
      JSON.stringify({
        action: "upsert",
        name: "my-cli",
        scope: "project",
        backend: "cli",
        description: "AI 自动对接的测试 CLI",
        command: process.execPath,
        args: ["run", mockTool, "--prompt", "{{task}}"],
      }),
      { cwd: workDir },
    );
    expect(upsertRes.isError).toBe(false);
    expect(existsSync(projectStore)).toBe(true);

    // 3. test 连通性自检直接走刚热生效的角色
    const testRes = await tools.execute(
      "manage_subagent",
      JSON.stringify({ action: "test", name: "my-cli" }),
      { cwd: workDir },
    );
    expect(testRes.isError).toBe(false);
    expect(testRes.output).toContain("MY_AGENT_REPLY:");

    // 4. disable 后拒绝执行，enable 后恢复，remove 后彻底移除
    await tools.execute(
      "manage_subagent",
      JSON.stringify({ action: "disable", name: "my-cli" }),
      { cwd: workDir },
    );
    const blocked = await tools.execute(
      "delegate_subagent",
      JSON.stringify({ agent: "my-cli", task: "hi" }),
      { cwd: workDir },
    );
    expect(blocked.isError).toBe(true);
    expect(blocked.output).toContain("已禁用");

    await tools.execute(
      "manage_subagent",
      JSON.stringify({ action: "remove", name: "my-cli" }),
      { cwd: workDir },
    );
    const listRes = await tools.execute(
      "manage_subagent",
      JSON.stringify({ action: "list" }),
      { cwd: workDir },
    );
    expect(listRes.output).not.toContain("my-cli");
  });

  test("后台异步运行 + 任务台账 (jobs / logs) + stop 强杀中止", async () => {
    const slowCli = join(workDir, "slow-cli.ts");
    await writeFile(
      slowCli,
      `await Bun.sleep(4000); console.log("DONE");`,
      "utf-8",
    );

    const { client } = createMockLLMClient(() => "unused");
    const manager = new SubagentManager({
      cwd: workDir,
      client,
      model: "brain",
      fastModel: "fast",
      tools: createBuiltinRegistry(),
      projectStorePath: join(workDir, ".forkagent", "subagents.yml"),
      globalStorePath: join(workDir, "fake-global.yml"),
      customProfiles: {
        "bg-slow": {
          backend: "cli",
          command: process.execPath,
          args: ["run", slowCli],
          timeoutMs: 10_000,
        },
      },
    });

    const job = manager.startBackground({ agent: "bg-slow", task: "长任务" });
    expect(job.status).toBe("running");
    expect(manager.listJobs().length).toBe(1);

    // 立即强杀中止
    expect(manager.stopJob(job.runId)).toBe(true);
    await Bun.sleep(80);
    const updated = manager.getJob(job.runId)!;
    expect(updated.status).toBe("aborted");
  });

  test("行内 @subagent 点名解析、强制路由指令与 @ / /subagent Tab 补全", () => {
    const valid = ["researcher", "coder", "reviewer", "claude"];

    // 单个点名（忽略邮箱地址 foo@claude.com）
    expect(
      extractInlineSubagentMentions(
        "请联系 foo@claude.com 并让 @researcher 分析结构",
        valid,
      ),
    ).toEqual(["researcher"]);

    // 多个点名去重 -> 生成 parallel_subagents 指令
    const multi = extractInlineSubagentMentions(
      "@reviewer @claude @reviewer 分别审一下 src/mcp/",
      valid,
    );
    expect(multi).toEqual(["reviewer", "claude"]);
    const directive = formatSubagentDirectiveForTurn(multi, "审代码");
    expect(directive).toContain("parallel_subagents");
    expect(directive).toContain('"reviewer", "claude"');

    // @ 行内补全与 /subagent 角色补全
    const compCtx = {
      getPromptProfiles: () => [],
      getSkills: () => [],
      getCachedModels: () => [],
      getSubagents: () => [
        {
          profile: {
            name: "researcher",
            description: "调研员",
            backend: "native" as const,
            source: "builtin" as const,
          },
          available: true,
        },
        {
          profile: {
            name: "claude",
            description: "Claude Code",
            backend: "cli" as const,
            source: "builtin" as const,
          },
          available: true,
        },
      ],
      getPluginCommands: () => [
        {
          name: "/subagent",
          desc: "Subagent 管理",
          takesArgs: true,
          complete: () => [
            { value: "researcher ", label: "researcher", desc: "调研员", submitOnEnter: false },
            { value: "claude ", label: "claude", desc: "Claude Code", submitOnEnter: false },
          ],
          subcommands: [
            { name: "list", desc: "列出子代理" },
            {
              name: "run",
              desc: "运行子代理",
              takesArgs: true,
              args: [
                {
                  name: "角色名",
                  desc: "子代理名",
                  required: true,
                  complete: () => [
                    { value: "claude ", label: "claude", desc: "Claude Code", submitOnEnter: false },
                  ],
                },
              ],
              options: [{ flag: "--bg", desc: "后台运行" }],
            },
          ],
          execute() {},
        },
      ],
    };

    const atComp = computeSlashCompletions("帮我用 @re", compCtx);
    expect(atComp.completions).toEqual(["@researcher "]);

    const subComp = computeSlashCompletions("/subagent cla", compCtx);
    expect(subComp.completions).toEqual(["claude "]);

    const runOptComp = computeSlashCompletions("/subagent run claude --", compCtx);
    expect(runOptComp.candidates.some((c) => c.value.trim() === "--bg")).toBe(true);
  });

  test("创建子代理时支持由 AI / 调用方按次传入 model 覆盖（优先级：本次传入 > 角色默认 > 主会话模型）", async () => {
    const seenModels: string[] = [];
    const { client: mockClient } = createMockLLMClient((opts) => {
      seenModels.push(opts.model);
      return `ok:${opts.model}`;
    });

    const manager = new SubagentManager({
      cwd: workDir,
      client: mockClient,
      model: "main-default",
      fastModel: "fast-default",
      tools: createBuiltinRegistry(),
    });

    // 1. 未传 model -> 走 researcher 角色默认 fast
    const r1 = await manager.run({ agent: "researcher", task: "查结构" });
    expect(r1.ok).toBe(true);
    expect(r1.model).toBe("fast-default");

    // 2. AI 显式指定具体跨厂商模型 -> 覆盖角色默认
    const r2 = await manager.run({
      agent: "researcher",
      task: "深度分析",
      model: "claude/claude-sonnet-4",
    });
    expect(r2.ok).toBe(true);
    expect(r2.model).toBe("claude/claude-sonnet-4");

    // 3. 运行期主会话切模型后，传入 "main" 或回退默认立即可见新模型
    manager.updateRuntimeLLM({ model: "auto/glm-5.4" });
    const r3 = await manager.run({ agent: "researcher", task: "用主模型", model: "main" });
    expect(r3.model).toBe("auto/glm-5.4");
    expect(seenModels).toEqual(["fast-default", "claude/claude-sonnet-4", "auto/glm-5.4"]);
  });
});
