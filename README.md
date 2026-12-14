# ForkAgent

<p align="center">
  <strong>面向多模型与团队工程落地的零依赖可编程 Agent Harness（Bun + TypeScript）</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/runtime-Bun%20%3E%3D1.2-f472b6?style=flat-square" alt="Bun" />
  <img src="https://img.shields.io/badge/language-TypeScript-3178c6?style=flat-square" alt="TypeScript" />
  <img src="https://img.shields.io/badge/runtime%20deps-0-10b981?style=flat-square" alt="Zero Runtime Dependencies" />
  <img src="https://img.shields.io/badge/tests-216%20passing-22c55e?style=flat-square" alt="Tests" />
  <img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" />
</p>

**ForkAgent** 是一套从零手写的终端 Coding & Multi-Agent 系统：**零第三方运行时依赖**，把 Agent 循环之外真正决定工程可控性的基础设施全部白盒化——包括手写 SSE 拆包与多厂商异构协议、YAML 解析器、树形 JSONL 会话、快慢车道成本与延迟双控路由、工作区自动快照后悔药、零依赖语义代码导航、可插拔长期记忆与用户画像、MCP 客户端、异构多代理调度以及零构建内嵌 Web UI。

---

## 核心产品价值

跑通一个 `while (tool_calls)` 只需要 50 行代码；真正决定你敢不敢把 AI Coding Agent 放进真实项目与团队生产环境的，是循环之外的 **90% 工程控制面**。ForkAgent 围绕四个核心痛点交付产品价值：

- **打破厂商锁定，降本且提速**：不绑定单一模型订阅或闭源客户端，一套工作流自由混搭 DeepSeek / Anthropic / Gemini / OpenAI / OpenRouter / Ollama / 私有网关；快慢车道双控路由自动把简单只读问答交给轻量模型、复杂写入交给强模型，配合首包前容灾与日预算熔断，在保障输出质量的同时显著降低 Token 账单与等待延迟。
- **让 AI 改代码真正“敢进生产仓”**：告别黑盒乱改、改坏难回滚与任务烂尾——先通过 `/grill-me` + `/plan` 对齐设计再动代码；权限边界（`/mode`）与写前自动快照（`/diff` `/undo` `/restore`）兜底，改坏一秒撤回；`/goal` 结合 `--verify` 测试门禁与 DoD 验收，确保交付可验证闭环。
- **把一次性对话沉淀为长期工程资产**：树形会话（`/fork` `/tree` `/checkout`）支持多方案并行试错而不污染主线；可插拔长期记忆（SQLite / MCP）+ 跨项目 `USER.md` 用户画像 + 工程 Skills / 确定性 YAML Workflows / `AGENTS.md`，让规范与经验持续复利，越用越懂你和团队。
- **零黑盒可审计，团队可掌控、可二开**：纯 Bun + TypeScript、零第三方运行时依赖，单文件二进制分发，42 组单测 + 自动无环分层与复杂度门禁；内置 Mini-Cordis 热重载插件、MCP、多代理与 Headless RPC / Web UI，既可开箱即用，也可安全引入内网并按团队研发流程低成本定制。

| 面向人群 | ForkAgent 带来的直接价值 |
| :--- | :--- |
| **个人开发者** | 自由切换/混搭多模型省钱提速；`/grill-me` → `/plan` → `/undo` 安全写代码；记忆与画像跨项目随身携带 |
| **研发团队 / 私有化场景** | 零黑盒代码可审计、内网单文件部署；用 `AGENTS.md` + Skills + YAML Workflow 统一团队 AI 工程规范与验收门禁 |
| **Agent 架构学习与二开者** | 完整白盒实现协议层、上下文工程、树形会话、路由与插件微内核，无框架魔法，可直接二次开发为专属研发底座 |

---

## 核心能力全景

| 维度 | 能力说明 |
| :--- | :--- |
| **零依赖白盒底座** | 纯 Bun + TypeScript，0 运行时第三方依赖，极速冷启动，支持 `bun run build` 编译单文件跨平台二进制 |
| **多厂商异构协议 (`/provider`)** | 独立 `~/.forkagent/provider.yml` 配置；内置零依赖 OpenAI 兼容协议，按需懒加载原生 Anthropic / Gemini 与自定义协议，支持 `<provider>/<model>` 跨厂商混搭大脑与小脑 |
| **成本与延迟双控路由** | 快慢车道自动分流（只读问答快道硬裁剪写工具、写操作零误判直入慢道），全链路 Prompt Caching（Anthropic `ephemeral` 断点 + OpenAI/DeepSeek/Gemini 缓存命中折扣计费与 `/usage` 命中率面板），按模型 ID 固定真实 `/think` 思考级别，支持 `FallbackLLMClient` 首包前容灾、`BudgetGuard` 日预算降级/拦截与 `bun run eval` 60 样本离线回归 |
| **正交多范式引擎 (`/pattern`)** | 内置 `react`、`plan-execute`（规划-执行-重规划）、`reflexion`（执行-批判-反思记忆）、`workflow`（确定性 YAML 流水线，零幻觉直调工具），支持插件扩展 |
| **持久自治闭环 (`/goal`)** | `Goal = Skill + Loop`：多轮自动接力直到交付，支持 `--verify` 硬命令门禁 + 小脑 `done_criteria`（DoD）软验收 + 自动 Compaction 防爆窗 |
| **防呆、护栏与后悔药** | `workspace-snapshot` 自动捕获（`/diff` `/undo` `/restore`）；写后 `<1ms` 实时语法诊断与 `edit` 失败智能行号定位；双层 Loop Guard + 同类报错连败 2 次自动升维诊断/换路 |
| **树形会话 & 无损压缩** | Git 级树形 JSONL 会话（`/tree` `/fork` `/checkout` `/label` `/new` `/rename` `/export`），无损 Compaction 后仍可随时回溯任意历史分支，实时上下文进度条贴底显示 |
| **设计对齐与意图门禁** | 首轮 Intent Gate（`/gate`，明确只读 0ms 直放、模糊单题澄清、高风险建议拷问）；`/mode auto\|plan\|ask`；`/grill-me` 逐题交互卡片 + `/plan` 隔离落盘 + `/proceed` 一键执行 |
| **记忆、画像与工程技能** | 可插拔 `MemoryProvider`（内置 SQLite / 外部 MCP 如 `shared-memory` 一行切换）+ 跨项目 `~/.forkagent/USER.md` 用户画像（`/profile`）；内置 8 套工程 Skills（`diagnosing-bugs`、`tdd`、`codebase-design`、`grilling`、`handoff`、`feature-delivery`、`git-commit-review`、`skill-creator`）+ `/learn` 实战提炼与证伪衰减 |
| **语义导航 & 联网查证** | 零依赖 AST-lite 并发工具 `code_outline` / `find_symbol` / `find_references`（TS/JS/Python/Go/Rust/Java）+ 零配置联网搜索 `web_search` 与防 SSRF 网页阅读 `web_fetch` |
| **多代理 & 插件生态** | 原生 Subagent + 外部 CLI（`claude`/`codex`/`gemini`）+ `git worktree` 隔离；手写 MCP（stdio + Streamable HTTP，支持 `lazy` 会话级按需挂载 `/mcp use\|off`）；Mini-Cordis 可逆热重载插件内核 |
| **全端形态** | 主题化终端 REPL（固定底栏、命令树递归补全、语法高亮、`Ctrl+V` 贴图与内联预览）+ `-p` 无头执行 + `--rpc` JSON-RPC 2.0 + `--serve` 零构建 Web UI |

---

## 快速开始

### 方式一：一键安装单文件二进制（macOS / Linux）

```bash
curl -fsSL https://raw.githubusercontent.com/szzyzy/fork-agent/main/scripts/install.sh | bash
```

> Windows 用户可在 [GitHub Releases](https://github.com/szzyzy/fork-agent/releases) 下载 `forkagent-windows-x64.exe`。

### 方式二：源码运行（推荐二开与跟进最新特性）

需要 [Bun](https://bun.sh/) >= 1.2：

```bash
git clone https://github.com/szzyzy/fork-agent.git
cd fork-agent

# 首次运行交互式配置向导（支持 DeepSeek / Anthropic / Gemini / OpenRouter / OpenAI / Ollama / 自定义网关）
bun start -- --init

# 启动交互式 REPL
bun start
```

### 方式三：本地编译单文件二进制

```bash
bun run build          # 产出独立单文件 dist/forkagent（已内嵌全部内置 Prompts/Themes/Skills/Workflows/Docs）
./dist/forkagent
```

### 配置优先级

`CLI 参数 > 环境变量 (LLM_*) > 项目 forkagent.local.yml > 项目 forkagent.yml > 全局 ~/.forkagent/provider.yml > 全局 ~/.forkagent/config.yml > 默认值`

主策略模板见 [`forkagent.yml`](./forkagent.yml)；所有配置、[`AGENTS.md`](./AGENTS.md)、`prompts/*.md`、`themes/*.yml` 修改保存后**免重启自动热更新**。

---

## 典型实战场景

```bash
# 1. 恢复最近 3 天内的历史会话（上下键选择，或 -s <id前缀>）
bun start -- -s

# 2. 无头单次执行 & 运行确定性 YAML 工作流
bun start -- -p "总结 src/agent/loop.ts 的核心防死循环机制"
bun start -- --pattern workflow -p "repo-check"

# 3. 浏览器打开本地零依赖文档中心（默认 http://127.0.0.1:4322）
bun start -- --doc

# 4. 启动 HTTP/SSE + 内嵌 Web UI（默认 http://127.0.0.1:4321）
bun start -- --serve

# 5. 运行全量单测与路由离线评测
bun test
bun run eval
```

REPL 内高频工作流：

```text
/grill-me 重构认证模块支持多租户        # 只读模式逐题交互拷问，收敛后生成隔离 Plan
/proceed --ask                         # 批准方案，写操作逐次审批执行
/diff                                  # 查看最近改动彩色 unified diff
/undo                                  # 不满意一键回滚（可再用 /restore 救回）
/goal $feature-delivery 补齐 CSV 导出   # 自动多轮接力直到 bun test 与 DoD 全部通过
/think high                            # 按当前模型真实能力切换思考档位并全局记住
/context detail                        # 查看 Token 归因、Slack 缓冲与已挂载 Skills/MCP
/usage                                 # 查看 TTFT、三段耗时瓶颈与当日累计费用
```

---

## 分层架构

严格遵循**无环分层依赖**（由 [`tests/code-quality.test.ts`](./tests/code-quality.test.ts) 在每次 `bun test` 时自动校验，零反向依赖）：

```text
llm/         协议层（OpenAI/Anthropic/Gemini 协议、手写 SSE、定价表、Fallback 容灾、模型能力缓存）
  ↓
tools/       基础能力（read/write/edit/bash/grep/glob、语义索引、web_search/web_fetch、写后语法诊断、输出落盘）
session/     树形会话（JSONL 只追加分叉树、无损 Compaction、窗口 Token 持久化、Markdown 导出）
snapshot/    安全网（Git 隐藏 ref / 文件副本双后端快照、diff 与回滚）
memory/      记忆层（可插拔 MemoryProvider：SQLite / MCP + 跨项目 USER.md 画像）
  ↓
agent/       引擎内核（AgentRuntime、RoutedTurn、ModelRouter、BudgetGuard、AgentLoop、4 大 Pattern、Goal、Trace、Skills）
plugin/      插件内核（Mini-Cordis 可逆生命周期、热重载、MCP / Memory / Subagent 内置插件）
  ↓
cli/ & rpc/  表现接入（DECSTBM 固定底栏 REPL、命令树递归补全、语法高亮、多模态预览、stdio JSON-RPC 2.0、HTTP/SSE Web UI）
```

---

## 常用 CLI 参数速查

| 参数 | 说明 |
| :--- | :--- |
| `-s [id前缀]` | 恢复历史会话（无参弹出上下键选择器） |
| `-p "<任务>"` | 无头 Print/Pipe 模式单次执行（支持 `stdin` 管道输入、`-o text\|json\|jsonl`、`--max-cost`、`--max-steps`、`--var k=v`） |
| `--pattern <name>` | 指定启动执行范式（`react` / `plan-execute` / `reflexion` / `workflow`，兼容 `-p`） |
| `--patterns` | 列出全部执行范式与确定性 YAML 工作流 |
| `--mode <mode>` | 指定启动权限模式（`auto` / `plan` / `ask`） |
| `-m <model>` / `--fast-model <m>` | 临时覆盖大脑 / 小脑模型 |
| `--think <level>` | 指定本次启动思考级别（`auto` / `none` / `low` / `medium` / `high` / `xhigh` / `max`，按当前模型真实能力校验） |
| `--prompt <name>` / `--theme <name>` | 指定 Prompt 预设或终端主题 |
| `-d` / `--debug` | 开启单步上下文调试模式 |
| `--rpc` / `--serve [port]` | 启动 stdio JSON-RPC 2.0 或 HTTP/SSE + Web UI |
| `--doc [port]`（`--docs`） | 在浏览器打开本地零依赖文档中心（默认 `127.0.0.1:4322`，可加 `--no-open`） |
| `--upgrade [check\|apply\|rollback]` | 检查更新、一键安全升级（可加 `--stash`）或回退到升级前版本 |
| `-v` / `--version` | 查看当前版本号、Git 提交与 Bun 运行时信息 |
| `--init` | 交互式首次配置向导（独立生成全局 `~/.forkagent/provider.yml` 或项目 `forkagent.local.yml`） |

---

## 文档导航

| 文档 | 内容 |
| :--- | :--- |
| [**完整使用手册 (`docs/USER_GUIDE.md`)**](./docs/USER_GUIDE.md) | REPL 交互、`/pattern` 四大范式、`/goal`、`/plan`+`/grill-me`、`/undo`+`/diff`、语义索引与全部命令详解 |
| [**插件二次开发指南 (`docs/PLUGIN_DEV.md`)**](./docs/PLUGIN_DEV.md) | Mini-Cordis 微内核 API（`registerTool`/`Hook`/`Command`/`Pattern`/`provide`）与热重载开发 |
| [**MCP 接入指南 (`docs/MCP_GUIDE.md`)**](./docs/MCP_GUIDE.md) | 本地 stdio 与远程 Streamable HTTP（2025/2026）MCP 服务器接入与环境变量注入 |
| [**Subagent 多代理指南 (`docs/SUBAGENT_GUIDE.md`)**](./docs/SUBAGENT_GUIDE.md) | 原生子代理、外部 CLI（Claude/Codex/Gemini）接入、`git worktree` 隔离与后台作业管理 |
| [**Headless RPC & Web UI (`docs/RPC_GUIDE.md`)**](./docs/RPC_GUIDE.md) | stdio JSON-RPC 2.0、HTTP/SSE 接口规范与外部前端/IDE 接入 |
| [**工程规范 (`AGENTS.md`)**](./AGENTS.md) · [**变更日志 (`CHANGELOG.md`)**](./CHANGELOG.md) · [**贡献指南 (`CONTRIBUTING.md`)**](./CONTRIBUTING.md) | 分层与扩展约定、完整版本演进记录与开源贡献规范 |

---

## 开源发布与自动升级

- **开源协议**：[MIT License](./LICENSE)
- **自动化发布**：推送 `v*` 标签（如 `git tag v0.2.0 && git push origin v0.2.0`），[`.github/workflows/release.yml`](./.github/workflows/release.yml) 自动运行全量 `bun test` 并跨平台编译发布 macOS（arm64/x64）、Linux（x64）、Windows（x64）单文件二进制至 GitHub Releases。
- **一键升级与回退**：客户端直接执行 `forkagent --upgrade` 或在 REPL 内输入 `/upgrade` 即可从 `szzyzy/fork-agent` 检查更新、原子替换二进制并支持一键 `rollback`。
