# 企业级 Multi-Agent 编排与 Subagent 上下文隔离（待开发设计文档）

> **状态**：待开发（Planned / Design Draft）  
> **适用范围**：ForkAgent 内部引擎升级（阶段一）→ 多 Agent / 多项目共享编排中台演进（阶段二）  
> **工程约束**：坚持零第三方运行时依赖、严格遵守 `AGENTS.md` 无环分层（`llm/` → `tools/`/`session/`/`snapshot/` → `agent/`/`plugin/` → `cli/`/`rpc/`）、无裸 `console.*` 与 `process.exit()`、磁盘格式 100% 向后兼容。

---

## 1. 架构目标与总览

本设计落地「三层确定性多智能体编排与隔离架构」，解决并行多代理协作中的 **上下文污染、失控并发、预算跑飞、自由文本幻觉汇总** 四大核心痛点：

```mermaid
flowchart TB
    subgraph L1["1. 编排器确定性状态机外置（全局拓扑与熔断控制）"]
        DAG["任务拆解 DAG 拓扑<br/>(静态 YAML + 动态 Fan-out)"]
        SEM["并行扇出并发度控制<br/>(Semaphore maxConcurrency)"]
        CB["全局超时与预算熔断<br/>(globalTimeoutMs + usdLimit + AbortController)"]
    end

    subgraph L2["2. 沙箱化独立上下文隔离区（零交叉污染）"]
        S1["Subagent A<br/>独立局部窗口 + 只读工具子集 + OS 沙箱"]
        S2["Subagent B<br/>独立局部窗口 + 只读工具子集 + OS 沙箱"]
        S3["Subagent C<br/>独立局部窗口 + Worktree 写隔离"]
    end

    subgraph L3["3. 结构化契约汇总与验证门禁（确定性验收合成）"]
        SCH["强类型 Schema 校验<br/>(零依赖 JSON Schema + 定向修复)"]
        GATE["确定性断言门禁<br/>(命令验证 + 数据断言 + 防作弊)"]
        SYN["主智能体最终合成<br/>(仅消费精简摘要 + refId)"]
    end

    L1 -- "结构化任务简报 (HandoffBrief)" --> S1
    L1 -- "结构化任务简报 (HandoffBrief)" --> S2
    L1 -- "结构化任务简报 (HandoffBrief)" --> S3

    S1 -- "SubagentDigest + refId" --> L3
    S2 -- "SubagentDigest + refId" --> L3
    S3 -- "SubagentDigest + refId" --> L3
    SCH --> GATE --> SYN
```

---

## 2. 现有底座盘点与缺口矩阵

ForkAgent 当前已具备约 65% 的底层基础设施，本次迭代以**增量补齐契约、熔断与协议层**为主，不推倒重写：

| 架构层次 | 目标能力 | ForkAgent 现有实现 | 明确缺口（待开发） |
| :--- | :--- | :--- | :--- |
| **L1 编排状态机** | DAG 拓扑调度 | `src/agent/graph/engine.ts`、`router.ts`、`yaml-compiler.ts`、`workflows/graph-delivery.yml` | 仅支持静态 YAML；缺少运行时动态 DAG 扇出；`SubagentManager.runParallel` 与 Graph 引擎未统一 |
| | 并发度控制 | Wave 内直接 `Promise.all`；`runParallel` 直接 `Promise.allSettled` | 缺少有界并发池（`maxConcurrency` 信号量限流） |
| | 全局超时与预算熔断 | `GraphBudgetState` 账本 + `src/agent/budget-guard.ts` | 仅事后记账，未在波次前/运行中硬熔断；缺少图级 `globalTimeoutMs` 联动共享 `AbortController` |
| | 结构化任务简报 | 模板字符串插值 `{{steps.plan.output}}` / 自由文本 `context` | 缺少强类型 `HandoffBrief` 契约 |
| **L2 隔离执行区** | 独立窗口 + 只读沙箱 | `executeLoopNode` / `runNative` 均新建 `messages[]`；`isolation.ts` + `os-sandbox.ts` | `executeLoopNode` 未复用 `SubagentManager.buildSubagentTools` 只读 bash 拦截与 `os-sandbox` 强制绑定；未打通外部 CLI 子代理 |
| | 精简摘要 + 溯源 ID | `GraphEvidenceItem` 仅做 `.slice(0, 300)` 截断 | 缺少完整轨迹落盘 + `refId` 溯源引用与按需回查工具 |
| **L3 契约与门禁** | 强类型 Schema 校验 | `reducers.ts` 通道归并 | 缺少节点级 `outputSchema` 校验与校验失败定向重试 |
| | 确定性断言门禁 | `executeVerifyNode`（命令测试 + `detectTampering` 防作弊） | 缺少面向结构化契约数据的声明式断言门禁（无需起 Shell/LLM） |
| | 主智能体最终合成 | `synthesize` LLM 节点 | 需切换为仅消费过门禁的 `SubagentDigest + refId` 索引 |

---

## 3. 阶段一：ForkAgent 内部落地路线（P0 → P2）

### 3.1 P0：硬约束闭环（并发限流、全局熔断、统一沙箱、契约与 Ref 溯源）

#### 1) 并发度控制与全局硬熔断
- **涉及文件**：`src/agent/graph/types.ts`、`src/agent/graph/engine.ts`、`src/subagent/runner.ts`
- **设计要点**：
  - `GraphDef` 新增可选配置（向后兼容默认值）：
    ```ts
    export interface GraphExecutionLimits {
      /** 单波次/动态扇出最大并发数（默认 3） */
      maxConcurrency?: number;
      /** 整图全局硬超时毫秒数（默认不限制，建议生产设为 300_000 ~ 600_000） */
      globalTimeoutMs?: number;
      /** 超预算时是否立即熔断中止（默认 true） */
      hardBudgetCircuitBreaker?: boolean;
    }
    ```
  - 抽取零依赖并发执行原语 `runWithConcurrency<T, R>(items, limit, worker, signal)`，同时供 `runGraphEngine` 波次执行与 `SubagentManager.runParallel` 共用。
  - `runGraphEngine` 内部派生 `runAbortController`：
    - 绑定外部 `options.signal`；
    - 绑定 `globalTimeoutMs` 定时器；
    - 每波次前及每次实时 `usage` 更新后校验 `usedSteps >= maxSteps || (usdLimit && usedUsd >= usdLimit)`，触发熔断时 `abort("budget_exceeded" | "global_timeout")`，记录 `GraphRunStatus = "budget_exceeded" | "timed_out"`（或统一归入 `failed` + `terminationReason` 字段以保持现有枚举兼容）并立即落盘 Checkpoint。

#### 2) 统一 Subagent 沙箱执行通道
- **涉及文件**：`src/agent/graph/executors.ts`、`src/subagent/runner.ts`、`src/tools/os-sandbox.ts`
- **设计要点**：
  - `executeLoopNode` 改为优先通过 `SubagentManager` 解析角色 Profile（不再仅查 `BUILTIN_SUBAGENT_PROFILES`），天然支持自定义角色与外部 CLI 子代理（`claude` / `codex` / `gemini`）。
  - 只读节点（`mutates !== true` 或 `isolation === "readonly"` 或 `profile.readOnly === true`）：
    - 强制经过 `buildSubagentTools` 过滤写工具 + `wrapReadOnlyBashTool` 命令拦截；
    - 若节点允许只读 `bash`，默认挂载 `os-sandbox`（`workspace` 只读或 `strict` 策略），实现工具层 + OS 内核层双重防御。

#### 3) 标准化上下行契约与 `refId` 溯源存储
- **新增文件**：`src/agent/graph/contract.ts`、`src/agent/graph/ref-store.ts`
- **核心数据结构**：
  ```ts
  /** 下行：编排器发给 Subagent 的结构化任务简报 */
  export interface HandoffBrief {
    taskId: string;
    goal: string;
    scopeFiles?: string[];
    constraints?: string[];
    expectedSchema?: JsonSchemaLite;
    readOnly: boolean;
    budgetSlice?: { maxSteps?: number; timeoutMs?: number };
    /** 仅透传必要上游摘要，严禁透传主会话全量聊天历史 */
    upstreamDigests?: Array<{ refId: string; source: string; summary: string }>;
  }

  /** 上行：Subagent 返回给编排器的精简契约摘要 */
  export interface SubagentDigest {
    refId: string;
    source: string;
    ok: boolean;
    /** 严格控长的结论摘要（如 <= 800 字符） */
    summary: string;
    /** 通过 Schema 校验的结构化载荷 */
    structuredData?: Record<string, unknown>;
    /** 溯源引用（文件行号 / 命令 / 外部链接） */
    citations?: string[];
    usage?: { steps: number; totalTokens?: number; usd?: number; durationMs: number };
  }
  ```
- **落盘与回查机制**：
  - 每次 Subagent 执行结束，将其完整输出、工具调用轨迹、diff 统计写入：
    `.forkagent/runs/<runId>/refs/<refId>.json`
  - `GraphState.evidence` 仅写入轻量的 `SubagentDigest`（含 `refId`），避免主状态与 Checkpoint 膨胀。
  - 提供内置只读工具 `inspect_ref(refId, section?, offset?, limit?)`（注册于工具集，遵循输出截断防爆窗规范），主智能体仅在合成阶段存疑时按需拉取原始细节。

---

### 3.2 P1：强类型 Schema 校验与确定性断言门禁

#### 1) 零依赖轻量 JSON Schema 校验器
- **新增文件**：`src/agent/graph/schema.ts`
- **支持子集**：`type`（`object`/`array`/`string`/`number`/`integer`/`boolean`/`null`）、`required`、`properties`、`additionalProperties`、`items`、`enum`、`minLength`/`maxLength`、`minItems`/`maxItems`、`minimum`/`maximum`。
- **执行闭环**：
  - `GraphNodeDef` 新增 `outputSchema?: JsonSchemaLite` 与 `schemaRetries?: number`（默认 `1`）。
  - 节点返回后提取 JSON（支持 ```json 代码块或裸 JSON），执行 `validateJsonSchema(data, schema)`。
  - 若校验失败且剩余重试次数 > 0，向同一局部 Subagent 会话追加 1 轮定向纠错消息（仅包含具体字段路径错误列表），强制修正输出；仍失败则将节点标为 `ok: false` 并记录结构化 `GraphErrorItem`，交由 Router 走失败边或 `human_gate`。

#### 2) 确定性数据断言门禁
- **涉及文件**：`src/agent/graph/types.ts`、`src/agent/graph/executors.ts`
- **设计要点**：扩展 `GraphVerifyNodeConfig`，除现有 `commands` 外新增 `assertions`：
  ```ts
  export interface GraphVerifyAssertion {
    /** 断言名称（用于报告与审计） */
    name: string;
    /** 基于 GraphState 的确定性条件表达式（复用 expr.ts）或内置断言名 */
    expr?: string;
    /** 内置强语义断言：all_upstream_ok / min_evidence / all_schemas_valid / patches_clean */
    builtin?: "all_upstream_ok" | "min_evidence" | "all_schemas_valid" | "patches_clean";
    params?: Record<string, unknown>;
  }
  ```
- **价值**：对于纯调研/审计/代码审查类多代理汇总，无需起 Shell 或让 LLM 裁判，纯代码确定性决定是否放行到 `synthesize` 节点。

---

### 3.3 P2：动态 DAG 扇出（Dynamic Fan-out）

- **涉及文件**：`src/agent/graph/types.ts`、`src/agent/graph/engine.ts`、`src/agent/graph/yaml-compiler.ts`
- **设计要点**：
  - 支持 `kind: "fanout"` 节点（或 Planner 输出符合 `DynamicFanoutSpec` Schema 的任务数组 `tasks: HandoffBrief[]`）。
  - 运行时展开前执行**确定性拓扑与安全门禁**：
    1. 校验任务数上限（如默认 `maxFanoutTasks <= 12`）；
    2. 若带 `dependsOn`，执行 Kahn 算法环检测（有环直接拒绝）；
    3. 强制继承父图 `maxConcurrency`、只读/worktree 隔离策略与全局预算熔断器；
    4. 动态子任务全部汇总为 `SubagentDigest[]` 写入指定 Reducer 通道，交由下游 `verify` 与 `synthesize`。

---

## 4. 阶段二：支持多个 Agent / 项目共用的演进架构（P3）

当需要让 **ForkAgent、Antigravity、Claude Code、Codex、Hermes、Cursor 或 CI 流水线** 共同复用这套编排与上下文隔离能力时，推荐采用**渐进式三形态演进**，优先落地**形态 B（MCP Server + Local HTTP/JSON-RPC Daemon）**。

### 4.1 三种演进形态对比

| 演进形态 | 核心做法 | 适用场景 | 推荐阶段 |
| :--- | :--- | :--- | :--- |
| **形态 A：独立内核包**<br>（`@forkagent/orchestrator`） | 将 `src/agent/graph/` + 契约 + Schema + 隔离抽离为无 CLI/UI 依赖的纯 TS 包，通过 `ExecutorAdapter` / `StorageAdapter` 反转依赖 | 多个同技术栈（Bun/Node/TS）自研项目代码级嵌入 | 作为阶段一完成后的重构基线 |
| **形态 B：协议化编排中台（推荐）**<br>（MCP Server + HTTP/JSON-RPC Daemon） | 复用 ForkAgent 现有 `src/rpc/engine.ts` 与 `http-server.ts`，新增 `--mcp-orchestrator` 与 `/api/orchestrate/*` | **跨 Agent 生态统一复用**：Antigravity / Claude Code / Codex / Hermes / Cursor / Web / CI 全部原生接入 | **阶段二首选落地形态** |
| **形态 C：独立分布式编排服务** | 拆为独立仓库，持久化迁移 SQLite/Postgres，Worker 拆为远程无状态节点 + 任务队列 | 多人团队 / 企业级跨机器调度 / 长周期审批 | 仅在单机并发或团队协作成为瓶颈时启动 |

### 4.2 形态 B 对外暴露的 5 个标准协议原语

无论通过 **MCP（stdio / Streamable HTTP）** 还是 **JSON-RPC / HTTP SSE** 暴露，对外统一收敛为 5 个极简原语：

1. **`orchestrate_submit`**
   - **入参**：`workspaceRoot`（必填，显式隔离）、`callerId`（标识调用方 Agent）、`mode`（`static_graph` | `dynamic_fanout`）、`graphName` 或 `briefs: HandoffBrief[]`、`limits`（`maxConcurrency` / `globalTimeoutMs` / `usdLimit`）、`outputSchema`、`assertions`、`wait`（是否同步等待完成）。
   - **出参**：`runId`、`status`；若 `wait=true`，直接附带通过门禁的 `digests: SubagentDigest[]` 与 `verifySummary`。
2. **`orchestrate_status`**
   - **入参**：`runId`
   - **出参**：当前波次、各子代理状态、已耗 `usedSteps` / `usedUsd` / `elapsedMs`、是否处于 `paused_for_human`。
3. **`orchestrate_result`**
   - **入参**：`runId`
   - **出参**：通过 Schema 校验与断言门禁后的**精简 `SubagentDigest[]` + `refId` 列表 + 产物索引**（绝不返回原始冗长日志）。
4. **`orchestrate_inspect_ref`**
   - **入参**：`runId`、`refId`、`offset`、`limit`
   - **出参**：按需分段读取某子代理的完整原始输出、工具轨迹或 git diff。
5. **`orchestrate_resume` / `orchestrate_abort`**
   - **入参**：`runId`、`humanDecision`（用于 HITL 恢复）或主动中止原因。
   - **出参**：最新运行状态与清理结果。

### 4.3 多端共用必须守住的 4 条隔离红线

1. **显式工作区与租户隔离（严禁隐式 `cwd`）**
   - 每次调用必须显式传入 `workspaceRoot` 与 `callerId`（借鉴 `shared-memory` 防项目漂移经验）；
   - Checkpoint、Ref 溯源存储、Git Worktree 全部按 `<workspaceRoot>/.forkagent/runs/<runId>/`（或独立全局状态目录按 `workspaceHash/runId`）隔离，终态强制清理临时 Worktree。
2. **编排层与执行后端完全解耦（Worker Adapter）**
   - 上层调用方（如 Antigravity / Cursor）只面向 `HandoffBrief` 与 `SubagentDigest` 编程；
   - 底层 Worker 池可自由混排 ForkAgent Native、外部 CLI（`claude` / `codex` / `gemini`）或自定义 HTTP Worker，统一受控于同一并发池与预算账本。
3. **单向无污染通道**
   - 下行仅传 `HandoffBrief`，上行仅传过门禁的 `SubagentDigest + refId`；彻底杜绝「主 Agent 调编排器 → 编排器返回十万 Token 脏日志 → 主 Agent 上下文雪崩」。
4. **统一账本与 Eval 审计联动**
   - 所有编排任务的耗时、Token/USD 消耗、Schema 重试次数、断言拦截与 Bad-Case 自动按 `callerId + runId` 写入 JSONL 审计日志，可直接接入 ForkAgent 现有 Eval 回归评测体系。

---

## 5. 实施排期与验收清单（DoD）

### 推荐执行顺序
1. **Milestone 1（P0 内部闭环）**：并发信号量 + 全局超时/预算硬熔断 + `executeLoopNode` 统一走 `SubagentManager` 只读沙箱 + `HandoffBrief` / `SubagentDigest` + `ref-store` & `inspect_ref`。
2. **Milestone 2（P1 强契约门禁）**：零依赖 `schema.ts` + 校验失败 1 次定向修复 + `verify` 节点声明式 `assertions`。
3. **Milestone 3（P2 动态扇出）**：`kind: "fanout"` 运行时拓扑校验与动态子波次调度 + 示例工作流。
4. **Milestone 4（P3 多端复用）**：核心内核解耦验证 + `--mcp-orchestrator` MCP Server 模式 + `/api/orchestrate/*` HTTP/JSON-RPC 端点。

### 验收门禁（每阶段完成后必做）
- [ ] **单元测试**：补齐 `tests/graph-concurrency-breaker.test.ts`、`tests/graph-contract-schema.test.ts`、`tests/graph-fanout.test.ts`、`tests/orchestrator-mcp.test.ts`，`bun test` 全绿。
- [ ] **代码质量门禁**：通过 `tests/code-quality.test.ts`（零第三方运行时依赖、无 `>=3` 分支 `if/else` 链、引擎层无裸 `console.*` 与 `process.exit()`）。
- [ ] **向后兼容**：既有 `workflows/*.yml`（含 `graph-delivery.yml`）与历史 `.forkagent/` Checkpoint 无需修改即可正常运行。
- [ ] **端到端冒烟**：
  - 模拟并行 5 个只读 Subagent + `maxConcurrency: 2` + `usdLimit` 触发硬熔断，验证在途子代理被即时 `abort` 且临时 Worktree 0 泄漏；
  - 模拟子代理输出缺字段触发 Schema 校验修复重试；
  - （阶段二）从外部 MCP 客户端调用 `orchestrate_submit` → `orchestrate_result` → `orchestrate_inspect_ref` 全链路跑通。
- [ ] **文档与日志同步**：更新 `docs/SUBAGENT_GUIDE.md`、`docs/RPC_GUIDE.md`、`docs/USER_GUIDE.md` 与 `CHANGELOG.md`。
