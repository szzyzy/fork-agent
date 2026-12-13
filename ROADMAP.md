# ForkAgent 从零实现路线图（Bun + TypeScript）

借鉴 **Pi**（极简无环分层、事件驱动 Loop、树形 JSONL 分叉会话）与 **OMP**（强工具原语、隔离多子代理）的架构思想，按 7 个阶段渐进演进：

- [x] **Stage 1：最小协议层与流式对话 CLI**
  - 无 SDK 依赖，直接基于 `fetch` 接入 OpenAI 兼容协议 `/v1/chat/completions`
  - 手写 SSE (Server-Sent Events) 流式解析器，处理分包/拆行/多字节 UTF-8 边界
  - 支持交互式 REPL 与 `-p` 单次执行模式
- [x] **Stage 2：事件驱动 Agent Loop 与核心 4 工具（ReAct 闭环）**
  - 抽象 `AgentLoop` 与生命周期事件流，核心与 UI 解耦
  - 手写 Tool Registry + JSON Schema + 流式 `tool_calls` 分片拼接
  - 实现 Pi 经典 4 工具：`read`、`write`、`edit`、`bash`（带截断与安全边界）
- [x] **Stage 3：树形 JSONL 会话与 Fork 分叉机制**
  - 线性对话升级为 `id + parentId` 树形结构并持久化为 JSONL
  - 实现 `/fork`、`/tree`、`/checkout`、历史恢复与分支对比
- [x] **Stage 4：上下文工程（Context Engineering）与自动压缩**
  - System Prompt 分层组装、Token 预算估算、长输出落盘截断
  - 接近窗口上限时自动 Compaction（保留关键事实与决策摘要）
- [x] **Stage 5：持久化记忆系统与 MCP 客户端**
  - 跨会话项目/全局记忆工具
  - 手写轻量 MCP Client（stdio JSON-RPC 2.0），动态接入外部生态工具
- [x] **Stage 6：子代理（Subagent）与多 Agent 协作**
  - `delegate_subagent` / `parallel_subagents` / `manage_subagent` 统一编排原生引擎与外部 CLI Agent
  - 基于 `git worktree` 的代码修改隔离、后台任务管理与 `@subagent` / `/subagent` 交互
- [x] **Stage 7：终端体验升级、扩展系统与 RPC 模式**
  - 终端 Markdown 流式渲染、多套主题、多行输入/贴图预览、Mini-Cordis 热插拔插件内核
  - 无头 stdio JSON-RPC 2.0（`--rpc`）与 HTTP/SSE + 内嵌 Web UI 多端接入模式（`--serve`）
- [x] **Stage 8：多范式执行引擎、安全网、代码语义理解与开源工程化**
  - 可插拔 `PatternRegistry` 4 大工作模式（`react` / `plan-execute` / `reflexion` / 零幻觉 YAML `workflow`）与插件扩展接口
  - `Goal = Skill + Loop` 持久自治循环（`--verify` 硬门禁 + 小脑 `done_criteria` DoD 软验收）与 `/plan` + `/grill-me` → `/proceed` 设计对齐闭环
  - 工作区自动快照安全网（Git 隐藏 ref / 文件副本双后端，支持 `/undo` `/diff` `/snapshots` `/restore`）
  - 零依赖 AST-lite 代码语义索引（`code_outline` / `find_symbol` / `find_references`）与防 SSRF 联网阅读工具 `web_fetch`
  - 开箱工程化：单文件二进制资源内嵌（`bun run build`）、全局 `~/.forkagent/config.yml`、`--init` 配置向导、`--doc` 本地文档中心、GitHub Releases 自升级与一键回滚
