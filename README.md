# ForkAgent

> **面向多模型与团队工程落地的零依赖可编程 Agent Harness（Bun + TypeScript）**

ForkAgent 是从零手写的终端 Coding & Multi-Agent 系统：**零第三方运行时依赖**，覆盖 SSE 拆包解析、手写 YAML 解析器、树形 JSONL 会话、多范式执行引擎、工作区自动快照后悔药、零依赖语义代码索引、MCP 客户端、异构多代理调度与内嵌 Web UI。

---

## 核心特性

| 维度 | 能力说明 |
| :--- | :--- |
| **零依赖白盒底座** | 纯 Bun + TypeScript，0 运行时第三方依赖，极速冷启动，内网/私有化部署易审计、易二开 |
| **大脑 / 小脑双模型** | 任意 OpenAI 兼容网关（Magpie / DeepSeek / GLM / 私有部署）；重推理给大脑，起标题、Skill 路由、压缩、Critique、DoD 审核给小脑 |
| **可插拔多范式引擎 (`/pattern`)** | 内置 `react`、`plan-execute`（规划-执行-重规划）、`reflexion`（执行-批判-反思记忆）、`workflow`（确定性 YAML 流水线，零幻觉直调工具） |
| **持久自治闭环 (`/goal`)** | `Goal = Skill + Loop`：多轮自动接力，支持 `--verify` 硬验收门禁 + 小脑 `done_criteria`（DoD）软验收 + 自动 Compaction 防爆窗 |
| **一键后悔药 (`/undo` · `/diff`)** | `workspace-snapshot` 自动捕获（Git 走独立隐藏 ref 不污染 HEAD，非 Git 走文件副本），支持按步回滚、彩色 diff 审阅与 `/restore` 救回 |
| **语义代码与联网阅读** | 内置只读并发工具 `code_outline`、`find_symbol`、`find_references`（TS/JS/Python/Go/Rust/Java）与防 SSRF 网页抓取工具 `web_fetch`（HTML 自动转干净 Markdown） |
| **树形会话 & 无损压缩** | Git 级会话树（`/tree` `/fork` `/checkout` `/label` `/new` `/rename` `/export`），无损 Compaction 后仍可回溯任意历史分支 |
| **设计对齐工作流** | `/mode auto\|plan\|ask`、`/grill-me` 逐题交互卡片（鼠标点击 + `↑/↓` + 自定义输入）、`/plan` 隔离落盘与 `/proceed` 一键执行 |
| **渐进式 Skills & 自学习** | `$skill` 行内触发、小脑动态路由、`/learn` 从实战对话沉淀与增量更新 `SKILL.md` |
| **异构多代理 & 扩展生态** | 原生 Subagent + 外部 CLI（`claude`/`codex`/`gemini`）+ `git worktree` 隔离；手写 MCP（stdio + Streamable HTTP）；Mini-Cordis 可逆热重载插件内核 |
| **全端形态** | 主题化终端 REPL（多行输入、语法高亮、`Ctrl+V` 贴图与内联预览）+ `-p` 无头单次 + `--rpc` JSON-RPC 2.0 + `--serve` 零构建 Web UI |

---

## 5 分钟快速上手

### 1. 环境要求
- [Bun](https://bun.sh/) >= 1.2（推荐最新稳定版）

### 2. 配置模型网关
推荐首次运行交互式向导（一键选择 DeepSeek / Anthropic / Gemini / OpenRouter / OpenAI / Ollama / 自定义网关，独立写入全局 `~/.forkagent/provider.yml`，跨所有项目目录生效）：

```bash
bun start -- --init   # 或进入 REPL 后输入 /init
```

主配置在 [`forkagent.yml`](./forkagent.yml)。如需放项目级私有 API Key，可新建 `forkagent.local.yml`（已被 `.gitignore` 忽略）：

```yaml
llm:
  base_url: https://api.openai.com/v1   # 或本地 Magpie / 任意 OpenAI 兼容网关
  api_key: sk-your-key
  model: auto/deepseek-v4.1-flash       # 大脑模型
  fast_model: auto/deepseek-v4.1-flash  # 小脑模型
```

配置优先级：`CLI 参数 > 环境变量 (LLM_*) > 项目 forkagent.local.yml > 项目 forkagent.yml > 全局 ~/.forkagent/provider.yml > 全局 ~/.forkagent/config.yml > 默认值`（修改保存自动热更新；支持 `/provider` 管理多厂商与按需加载的原生 Anthropic / Gemini / 自定义协议）。

### 3. 启动与验证

```bash
# 启动交互式 REPL
bun start

# 恢复最近 3 天内的历史会话（上下键选择，或 -s <id前缀>）
bun start -- -s

# 无头单次执行 / 运行确定性 YAML 工作流
bun start -- -p "总结 src/agent/loop.ts 的核心机制"
bun start -- --pattern workflow -p "repo-check"

# 在浏览器打开本地文档中心（默认 http://127.0.0.1:4322，支持 npm run start -- --doc）
bun start -- --doc

# 启动 HTTP/SSE + 内嵌 Web UI（默认 http://127.0.0.1:4321）
bun start -- --serve

# 运行全量单元测试
bun test
```

---

## 分层架构

严格遵循**无环分层依赖**，所有核心引擎与表现层解耦：

```text
llm/         协议层（OpenAI 兼容客户端、手写 SSE 拆包、指数退避重试、多模态消息）
  ↓
tools/       工具层（read/write/edit/bash/grep/glob + 语义索引 code_outline/find_symbol/find_references）
session/     会话层（树形 JSONL 持久化、分叉/书签、无损 Compaction、Markdown 导出）
snapshot/    安全网（Git 隐藏 ref / 文件副本双后端工作区快照、diff 与回滚）
  ↓
agent/       引擎层（ReAct Loop、PatternRegistry 4 大范式、Goal 引擎、Hooks、Skills、Compactor、PlanStore）
plugin/      插件内核（Mini-Cordis 可逆生命周期、热重载、MCP / Memory / Subagent 内置插件）
  ↓
cli/ & rpc/  表现层（主题化 REPL、语法高亮、多模态输入预览、stdio JSON-RPC 2.0、HTTP/SSE + Web UI）
```

---

## 常用 CLI 参数速查

| 参数 | 说明 |
| :--- | :--- |
| `-s [id前缀]` | 恢复历史会话（无参弹出上下键选择器） |
| `-p "<任务>"` | 无头 Print Mode 单次执行 |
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
| [**路线图 (`ROADMAP.md`)**](./ROADMAP.md) · [**变更日志 (`CHANGELOG.md`)**](./CHANGELOG.md) · [**贡献指南 (`CONTRIBUTING.md`)**](./CONTRIBUTING.md) | 演进路线、详细改动记录与开源贡献规范 |

---

## 开源发布与 GitHub 自动升级

- **协议**：[MIT License](./LICENSE)
- **构建独立单文件二进制**：`bun run build`（产出 `dist/forkagent`）
- **GitHub Actions 自动发布**：推送 `v*` 标签（如 `git tag v0.2.0 && git push origin v0.2.0`），[`.github/workflows/release.yml`](./.github/workflows/release.yml) 自动运行全量 `bun test` 并构建发布 macOS（arm64/x64）、Linux（x64）、Windows（x64）单文件产物。
- **自动升级**：将 `git remote origin` 指向 GitHub 仓库（或在 `forkagent.yml` 设置 `update.github_repo: owner/fork-agent`）后，客户端可直接通过 `--upgrade` / `/upgrade` 从 GitHub Releases 检查更新、原子替换二进制并支持一键 `rollback`。
