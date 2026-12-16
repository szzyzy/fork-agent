# ForkAgent Subagent 多代理协作指南

ForkAgent 的 Subagent 系统以标准插件 `subagent`（`src/plugin/subagent-plugin.ts`）挂载在 Mini-Cordis 内核中，核心设计目标是**一套统一的编排协议同时驾驭两类子代理**：

1. **原生内置子代理（`backend: native`）**：直接复用 ForkAgent 自身的 `runAgentLoop` + 独立消息上下文 + `prompts/*.md` 角色模板 + 工具白名单，自动过滤递归调度工具防止套娃。
2. **外部 CLI Agent（`backend: cli`）**：通过 `Bun.spawn` 安全数组传参（零 Shell 注入），无缝调度本机安装的 **Claude Code (`claude`)、OpenAI Codex (`codex`)、Gemini CLI (`gemini`)、Aider、甚至自定义脚本或其他 ForkAgent 实例**。

两类子代理共享同一套 **`git worktree` 独立分支隔离**、超时控制、**并发扇出 (`parallel_subagents`)** 与结果汇总格式。

![Subagent, MCP and LSP ecosystem](./assets/subagent-mcp-ecosystem.svg)

---

## 1. 开箱即用的内置角色

启动 ForkAgent 后，在 REPL 输入 `/subagent` 即可查看全部可用角色及外部 CLI 检测状态（`✓` 已就绪 / `✗` 未安装）：

| 角色名 | Backend | 默认模型 / 命令 | 定位 |
| :--- | :--- | :--- | :--- |
| `researcher` | `native` | `fast`（小脑模型） | 只读代码库调研（默认 `readOnly: true` 硬隔离，自动拦截非只读 `bash`） |
| `coder` | `native` | `main`（主模型） | 全功能代码编写与测试（推荐搭配 `worktree: true`） |
| `reviewer` | `native` | `main`（主模型） | 只读代码审查专家（默认 `readOnly: true` 硬隔离，找 bug、架构风险、边界条件） |
| `claude` | `cli` | `claude -p "{{task}}" --output-format json` | Claude Code 无头模式（自动解析 JSON `result` 字段） |
| `codex` | `cli` | `codex exec "{{task}}"` | OpenAI Codex CLI |
| `gemini` | `cli` | `gemini -p "{{task}}"` | Gemini CLI |

---

## 2. 在 `forkagent.yml` 中自定义或接入任意 CLI

在项目根目录的 `forkagent.yml`（或私有的 `forkagent.local.yml`）中配置 `subagents:`，可覆盖内置角色或新增任意角色：

```yaml
subagents:
  # 示例 A：自定义原生角色（例如专注安全的只读审计员）
  security-auditor:
    backend: native
    description: 专注认证鉴权、注入漏洞与密钥泄露的只读审计子代理
    prompt: review          # 复用 prompts/review.md；也可用 system_prompt 内联写死
    model: main             # 支持 "main" / "fast" / 具体模型名（如 auto/deepseek-v4-pro）
    readOnly: true          # 强制只读隔离：自动剔除写工具并拦截非只读 bash 命令
    tools: [read, grep, glob, code_outline, bash]
    max_steps: 8
    timeout_ms: 90000

  # 示例 B：覆盖内置 claude CLI，默认开启 worktree 隔离并注入特定环境变量
  claude:
    backend: cli
    command: claude
    args: ["-p", "{{task}}", "--output-format", "json"]
    output_mode: json       # 自动从 JSON/JSONL 中提取 result/content/text 字段
    worktree: true
    timeout_ms: 180000
    env:
      ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}"

  # 示例 C：通过 stdin 传超长任务给任意自定义 CLI 或其他 Agent
  my-cli-agent:
    backend: cli
    description: 自定义外部 CLI 分析脚本
    command: bun
    args: ["run", "scripts/custom-agent.ts", "--cwd", "{{cwd}}"]
    input_mode: stdin       # 将完整 prompt 写入子进程 stdin 并关闭流
    output_mode: text
```

### 参数模板与安全说明
- `args` 支持 `{{task}}`、`{{prompt}}`（等价于 `{{task}}`）与 `{{cwd}}` 占位符。
- 底层使用 `Bun.spawn([command, ...resolvedArgs])` **直接数组传参**，绝不拼接 `sh -c`，彻底杜绝多行代码、引号或反引号引发的命令注入。
- `env` 支持 `${ENV_VAR}` 占位符展开，避免将 API Key 写入受版本控制的 `forkagent.yml`。

---

## 3. 主代理自动调度、自然语言拆任务与 `@subagent` 点名

挂载插件后，主代理会自动获得 `delegate_subagent` 与 `parallel_subagents`，并在 `prompts/*.md` 中内置了多代理分治准则。支持 3 种自然触发方式：

1. **自然语言直接说数量或意图**：
   - *“帮我开 3 个子任务来做 XXX”* → 主脑严格拆分为 **恰好 3 个** 互不重叠的子任务调用 `parallel_subagents` 并发执行并汇总。
   - *“用子任务来做 XXX”* → 主脑自动调用 `delegate_subagent`（调研选 `researcher`、写代码选 `coder`+`worktree: true`、审查选 `reviewer`）。
2. **行内 `@subagent` 精准点名（支持 `@` 交互式 Tab 补全）**：
   - 单点委派：`@researcher 帮我梳理 src/session/ 的数据流`
   - 多点自动并行：`@reviewer @claude 分别从架构和安全角度审一下 src/mcp/`
3. **终端快捷直达（零主脑开销）**：
   - `/subagent researcher 分析 src/mcp/`（可省略 `run`，敲 `/subagent ` + Tab 直接选角色！）
   - `/subagent coder --bg --worktree 给 xxx 补单测`

---

## 4. `git worktree` 隔离机制

当角色配置 `worktree: true` 或调用时传入 `worktree: true`：
1. 自动在 `.forkagent/worktrees/<agent>-<ts>` 基于当前 `HEAD` 创建独立工作目录和分支 `subagent/<agent>-<ts>`。
2. 无论是 `native` 还是外部 `cli` 子代理，其 `cwd` 都会自动切到该隔离目录，**不会污染主工作区，也不会与并发子代理互相覆盖文件**。
3. 执行结束后：
   - **无文件改动**（如纯只读调研；内部 `.forkagent/tool-outputs/` 溢出日志会自动忽略）：自动销毁 worktree 和临时分支，零残留。
   - **有代码改动**：保留分支和目录，并在返回结果中附上分支名、`git status --short` / `git diff --stat` 与 `git diff HEAD..<branch>` 审查提示。
4. **独立缓存通道与费用统一入账**：原生子代理使用独立 `purpose: "subagent"` 缓存粘性槽位（绝不干扰主会话 Prompt Cache 时钟），同时每步 Token 与预估 USD 成本会自动汇总至返回卡片并落盘 `.forkagent/traces/subagents.jsonl`，纳入 `/usage` 与 `BudgetGuard` 每日预算熔断保护。

---

## 5. 让 AI 自动帮你对接外部 CLI 或新建子代理

你不需要手写 YAML！通过内置的 `manage_subagent` 工具，你可以直接用自然语言让 ForkAgent 自己完成对接：

- **「帮我扫描一下本机装了哪些 AI CLI，把 `opencode` 接进来当全局 subagent」**
- **「帮我把 `aider` 接进来，顺便测试一下能不能跑通」**
- **「帮我配一个叫 `test-writer` 的原生子代理，用小脑模型，专门给代码补单元测试」**

AI 会自动按以下闭环执行：
1. 调用 `manage_subagent(action="scan")` 或 `probe(command="...")` 自动查找可执行路径并阅读目标 CLI 的 `--help` 与 `--version`；
2. 根据 `--help` 解析出正确的非交互参数模板（如 `-p "{{task}}"` / `--output-format json` / `stdin`），调用 `manage_subagent(action="upsert", scope="project"|"global")` 持久化写入 `.forkagent/subagents.yml` 或 `~/.forkagent/subagents.yml` 并**立刻热生效**；
3. 自动调用 `manage_subagent(action="test", name="...")` 发一条极简验证指令确认连通！

> 配置合并优先级（低 → 高）：`内置预设 < 全局 ~/.forkagent/subagents.yml < 项目 .forkagent/subagents.yml < forkagent.yml / forkagent.local.yml`。

---

## 6. 当前 CLI 下的全生命周期管理（`/subagent`）

在 REPL 输入 `/subagent ` 按 **Tab** 即可上下键选择全部子命令：

```text
/subagent                                       # 查看所有原生 & 外部 CLI 角色及可用状态
/subagent scan                                  # 一键扫描本机 PATH 中已安装的外部 AI CLI
/subagent show <name>                           # 查看指定子代理的完整配置详情
/subagent add <name> --cli <cmd> [args...] [-g] # 快速接入外部 CLI（-g/--global 写入全局）
/subagent add <name> --native --prompt review   # 快速创建原生子代理
/subagent enable <name> | disable <name>        # 启停指定子代理（持久化生效）
/subagent remove <name> [--global]              # 删除托管配置（内置角色恢复默认）
/subagent run <name> [--bg] [--worktree] <任务>  # 前台或后台(--bg)运行指定子代理
/subagent jobs                                  # 查看运行中与历史子代理任务台账（runId/状态/耗时）
/subagent logs <runId>                          # 查看指定任务的完整输出与 diff 摘要
/subagent stop <runId>                          # 立即强杀中止正在运行的后台子代理
/subagent worktrees | /subagent clean           # 查看或一键清理隔离分支
```
