# ForkAgent 设计与实现理念（含市场主流开源 Agent 横向对比）

> **一句话定位**：ForkAgent 不是又一个套壳聊天 CLI，而是一套**零运行时依赖、不锁模型、改坏可一键时空回溯、且自带 Spec 验收与 Eval 进化闭环的开源 Coding Agent Harness（执行底座）**。

---

## 一、产品核心设计理念（Why & Philosophy）

写一个能调用工具的 Agent Loop 只需要几十行代码；真正难的是让工程师**敢把真实代码库交给 AI 改**。ForkAgent 的所有架构决策围绕 5 个核心哲学展开：

### 1. 可控性优先于炫技（Safety & Determinism First）
- **事前对齐**：通过 `/grill-me` 逐题澄清需求 → `/plan` 生成结构化方案 → `/proceed` 批准执行，避免模型在需求模糊时盲目改代码。
- **事中护航**：独立 `PermissionEngine`（预编译分桶快速判定、`/permissions report` 全项目路径影响扫描、拦截时支持人工实时裁决并按 `p` 键调整放行目录范围）+ `forbidden_paths` 禁改边界守卫 + 写入前后彩色内联 Diff。
- **事后后悔药**：工作区自动快照（Git 隐藏 ref + 文件副本双后端），支持 `/diff`、`/undo` 以及 `/rewind`（**对话上下文与工作区文件同步回溯**）；多子代理并发修改采用 `git worktree` 物理隔离。

### 2. 极简白盒与零运行时依赖（Zero-Dep Transparency）
- 纯 Bun + TypeScript，**0 第三方运行时依赖**。SSE 流式解析、OpenAI/Anthropic/Gemini 协议适配、YAML 解析、树形 JSONL、SQLite FTS5 长期记忆、MCP（stdio + Streamable HTTP）、LSP（stdio JSON-RPC 2.0）与 AST-lite 语义索引全部手写。
- **工程收益**：无黑盒 SDK 封装，可精确控制流式分片、Prompt 缓存计费、容灾重试与预算熔断；同时可通过 `bun build --compile` 编译成**单文件可执行二进制**，零环境依赖分发并支持 GitHub Releases 原子自升级与回滚。

### 3. 严格无环分层与正交组合（Orthogonal Composability）
- **严格四层无环依赖**（由 `tests/code-quality.test.ts` 自动门禁校验）：
  ```text
  llm/（协议与容灾层）
    ↓
  tools/ · session/ · snapshot/ · memory/ · mcp/ · lsp/（基础能力层）
    ↓
  agent/ · plugin/（编排引擎与微内核层）
    ↓
  cli/ · rpc/（终端 REPL / Headless / Web UI / JSON-RPC 接入层）
  ```
- **核心能力正交解耦**：权限边界（`/mode` + `PermissionEngine`）、角色人设（`/prompt`）、单轮执行范式（`/pattern`：`react` / `plan-execute` / `reflexion` / Graph 状态机 `workflow`）、多轮自治目标（`/goal`）彼此正交独立，不强耦合嵌套。
- **外置 Graph 状态机内核（`src/agent/graph/`）**：将复杂任务控制流外置为 `State / Node / Edge / Router / Reducer / Checkpoint` 六大一等对象——节点内仍可运行局部 `runAgentLoop`（Harness 承载），并行波次中的写节点按“写能力 × 并发度”自动启用 `git worktree` 隔离防脏读与竞态，失败经受预算门控的 `feedback` 边回环或触发跨端 `Human Interrupt` 并落盘 `.forkagent/graphs/*.jsonl` 检查点（联动 `SnapshotManager` 支持 `resume` / `fork` 时间旅行）。
- **B+C+D 三层正交感知触发架构**：通过插件自声明工具（`loop-tools-plugin` / `lsp-bridge`）+ `@spec` 契约自动识别 + 内置 SOP Skill（`spec-loop-delivery`），将能力从“人工记忆斜杠命令”演进为“AI 自主感知并调用闭环原语”。

### 4. 大小脑分层与自适应路由（Fast/Strong Brain + Model-Aware）
- **不锁厂商，主动探测**：自由混搭 DeepSeek / Claude / Gemini / OpenAI / Ollama 或私有网关；通过 `/model-detection` 主动探测模型真实能力并自动调优策略。
- **4 层自适应感知管线**（L0 技能卡片 / L1 技能感知门禁 / L2 无工具极速档 / L3 `extra_dirs`）：纯问答/轻量咨询自动走无工具极速小脑（省 Token、低延迟），复杂改代码走强模型慢车道；运行期异常同样分级处理（认证/网络/限流/余额 0ms 规则秒判防雪崩，其余交 `fastModel` 小脑诊断根因）。
- **持久化自学引擎**：项目/全局双层隔离的自适应学习账本（`/learn`），内置防一根筋衰减熔断与脱敏导入导出。

### 5. AI-Native 自治与评测进化闭环（Spec → Goal → Eval）
- **Git 式树形会话**：对话以 `id + parentId` 树形 JSONL 持久化，随时 `/fork` 开分支试错、`/tree` 查看分支、`/checkout` 切换而不污染主线。
- **契约驱动自治交付**：`Goal = Skill + Loop`，支持 Spec-First 契约（`/goal --spec` / `--goal-file`）、多 `--verify` 硬门禁、证据驱动 DoD 软验收、防作弊扫描、**同错自动快照回滚**，并在结束时输出决策级交付卡。
- **踩坑沉淀回归集**：`/eval capture` 将真实踩坑会话脱敏沉淀为回归样本，配合 `bun run eval:tasks`（`--gold` / `--save` / `--compare`）形成“编码 → 验收 → 沉淀回归集 → 消融验证”的完整闭环。

---

## 二、核心架构与关键实现映射（How）

### 1. 核心执行原理全景（Agent Loop · 大小脑路由 · 安全护栏）

![How ForkAgent works](./assets/how-it-works.svg)

### 2. Spec → Goal → Eval 自治验收与进化闭环

![Spec Goal Eval loop](./assets/goal-eval-loop.svg)

### 3. 树形会话、抗失忆上下文与多模型缓存架构

![Session tree and Context pipeline](./assets/context-session-arch.svg)

### 4. 四级抗漂移 Edit 引擎与四端权限联防

![Safety and 4-tier Edit engine](./assets/safety-edit-engine.svg)

### 5. 大小脑自适应路由与多模型容灾

![Fast/Strong brain and Adaptive Routing](./assets/adaptive-routing-brain.svg)

### 6. Mini-Cordis 插件微内核与热重载

![Mini-Cordis Plugin micro-kernel](./assets/plugin-microkernel.svg)

### 7. Subagent、MCP 与按需 LSP 多代理生态

![Subagent, MCP and LSP ecosystem](./assets/subagent-mcp-ecosystem.svg)

### 8. Headless RPC 与多端同内核接入

![Headless RPC and Multi-surface](./assets/multi-surface-rpc.svg)

| 架构层次 | 核心职责 | 关键实现与工程亮点 | 代表源码模块 |
| :--- | :--- | :--- | :--- |
| **协议与模型层** | 多厂商直连、流式解析、探测、缓存与容灾 | 手写 SSE 空闲超时分片解析；OpenAI/Anthropic/Gemini 协议注册表；按路由隔离的多模型 Prompt Cache（自适应 `5m→1h`、有界保活、被动 TTL 校准与 400 自动降级）；模型主动能力探测、故障转移链与日预算熔断 | `src/llm/multi-client.ts`<br>`src/llm/prompt-cache.ts`<br>`src/llm/model-probe.ts`<br>`src/llm/fallback-client.ts` |
| **基础能力层** | 容错工具协议、抗漂移编辑、语义索引、会话、快照、记忆 | 零依赖工具参数容错修复 + Schema 类型安全对齐（与安全护栏 100% 同构解析）；四级确定性抗漂移 `edit` + AST-lite 实时刷新语义索引 + 可选本地 LSP + 带上下文 `grep` + 防碰撞溢出与自动 GC；树形 JSONL；Git 隐藏 ref / 文件快照；SQLite FTS5 召回 | `src/tools/types.ts`<br>`src/tools/diagnostics.ts`<br>`src/tools/code-index.ts`<br>`src/lsp/client.ts`<br>`src/session/tree.ts`<br>`src/snapshot/manager.ts`<br>`src/memory/sqlite-provider.ts` |
| **引擎与编排层** | 波次并发 Loop、抗失忆压缩、连续多范式、权限、自治与评测 | 波次屏障并发 `AgentLoop`；写后旧 `read` 感知 `ContextPipeline` + 首尾双锚点与客观账本抗失忆 `Compactor`；共享状态 `plan-execute` 与证据驱动 `reflexion`；四端统一多路径联防 `PermissionEngine` + `TurnPosture` 防越权护栏；L1+L2 双防线 Spec `GoalEngine` 与 Task Eval 沙箱 | `src/agent/loop.ts`<br>`src/agent/context-pipeline.ts`<br>`src/agent/compactor.ts`<br>`src/agent/patterns/`<br>`src/agent/permission-engine.ts`<br>`src/agent/goal-engine.ts`<br>`src/eval/task-harness.ts` |
| **扩展与生态层** | 插件微内核、缓存前缀冻结、MCP、LSP、多子代理 | Mini-Cordis 热插拔微内核（可逆副作用、原子回滚、依赖拓扑排序、`/plugin reload` 真热重载）；插件 `beforeModel` 首轮基线冻结 + 尾部 `<*_delta>` 增量通道保 Prompt Cache；stdio/Streamable HTTP MCP；按需懒启动 LSP 桥接；原生与外部 CLI Subagent + `worktree` 隔离 | `src/plugin/kernel.ts`<br>`src/plugin/mcp-plugin.ts`<br>`src/plugin/lsp-plugin.ts`<br>`src/plugin/loop-tools-plugin.ts`<br>`src/subagent/runner.ts` |
| **多端接入层** | 终端 REPL、CI 无头、Web UI、RPC | 同内核多形态复用：终端 REPL（流式 Markdown、底栏、交互选择器、`@file` 逐层钻取）、`-p`/`--goal` 无头管道、`--serve` 内嵌 Web UI、`--rpc` stdio JSON-RPC 2.0 | `src/cli/repl.ts`<br>`src/cli/headless-goal.ts`<br>`src/rpc/engine.ts`<br>`src/rpc/http-server.ts` |

### 内置工程质量门禁（Automated Guardrails）
- **无环分层校验**：`src/llm`、`src/tools`、`src/session` 严禁反向依赖 `agent/plugin/cli/rpc`。
- **分支复杂度门禁**：同一逻辑块禁止新增 `≥3` 分支 `if / else if` 链，统一采用表驱动（`Map` / `Record` / `SPECS[]`）、策略注册表或卫语句早返回。
- **运行态弹性门禁**：`src/` 下禁止直接调用 `process.exit()`，统一设置 `process.exitCode` 并走 `finally` 释放资源与子进程。

---

## 三、结合市场主流开源 Agent 的横向对比

当前市场上的开源（或开源 CLI）Coding Agent 大致分化为 5 个流派：**极简内核派（Pi / OMP）**、**全能终端派（OpenCode / Goose）**、**大厂沙箱派（Codex CLI / Gemini CLI）**、**Git 补丁派（Aider）**、**IDE / 云端容器派（Cline / OpenHands）**。

| 维度 | **ForkAgent** | **Pi / OMP** *(架构渊源)* | **OpenCode** | **Aider** | **Codex CLI / Gemini CLI** | **Cline / Roo Code** | **OpenHands** |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **技术栈与分发** | Bun + TS，**0 运行时依赖**，单文件二进制 | TS 极简内核 / 社区扩展 | TS/Go TUI，依赖较多 | Python，`pip` 安装 | Rust (Codex) / Node (Gemini) | VS Code 插件 | Python + Docker 容器 |
| **模型中立性** | **完全中立**，多模型混搭 + 主动能力探测 | 中立 | 中立（多 Provider） | 中立（LiteLLM） | 强绑定自家旗舰模型为主 | 中立 | 中立（LiteLLM） |
| **会话模型** | **树形 JSONL**（`/fork` `/tree` `/rewind`） | 树形 JSONL（Pi 首创） | 线性为主 + 会话切换 | 线性 | 线性 | 线性 + Checkpoint | 线性轨迹 |
| **回滚与安全网** | **自动快照 + 对话/文件同步 `/rewind`** + 权限引擎 | 基础工具边界 | Undo / Snapshot | 强依赖 Git commit 回滚 | **OS 级硬沙箱**（Seatbelt / Landlock） | 文件 Checkpoint + 审批 | Docker 容器隔离 |
| **执行范式** | **4 大可插拔 Pattern** + YAML 确定性工作流 | ReAct Loop 为主 | ReAct + 多 Agent 模式 | Architect / Editor 双模型 | ReAct Loop | Plan / Act 双模式 | EventStream 自主代理 |
| **代码理解** | **AST-lite 零依赖索引 + 可选本地 LSP 增强**（无则自动回退） | 基础文件读写 | **真实 LSP 深度集成** | **Tree-sitter RepoMap** | 终端搜索/工具 | 借力 IDE AST / LSP | 容器内通用工具 |
| **自治与评测闭环** | **内置**（Spec `/goal` + Verify/DoD + 同错自动回滚 + `/eval capture`） | 无内置 Eval 闭环 | 偏交互式开发 | 外部基准脚本 | 偏单次/云端任务 | 偏人机交互 | 强 SWE-bench 评测体系 |
| **接入形态** | REPL + Headless + Web UI + JSON-RPC | CLI / SDK | TUI + Desktop/Client | CLI / Web | CLI | 仅 IDE | Web + Headless |

### 差异化生态位总结
1. **“会话树 + 文件快照”时空同步**：多数工具只回退文件而残留失败上下文；ForkAgent 通过 `/fork` + `/rewind` 同步回溯代码与思维链，试错成本极低。
2. **把“验收与回归评测”做成产品一等公民**：多数开源 Agent 停留在“执行工具”，ForkAgent 把 Spec 契约、Verify 硬门禁、证据驱动 DoD、同错回滚与 `/eval capture` 串联成内建闭环，并经由插件暴露给 AI 自身调用。
3. **零依赖核心 + 可选增强的务实路线**：核心零依赖确保极速启动与单文件分发；面对大型多语言仓库，通过内置可选 `lsp-bridge` 插件按需对接本地 `typescript-language-server` / `pyright` / `gopls` / `rust-analyzer`，**有则增强、无则无缝回退 AST-lite**。
4. **不做生态孤岛，而是多 Agent 调度底座（Meta-Harness）**：通过 MCP 与外部 CLI Subagent（`claude` / `codex` / `gemini` + `git worktree`），可把外部强能力统一纳入 ForkAgent 的权限、快照与验收闭环中协作。
