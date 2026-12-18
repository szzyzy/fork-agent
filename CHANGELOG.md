# Changelog

## [Unreleased]

### 新增
- **实时编排图（Orchestration Graph）结构化快照与 RPC 推送/控制协议**（`src/agent/graph/{types,snapshot,engine,index}.ts`、`src/agent/patterns/types.ts`、`src/rpc/{interaction-broker,engine,engine-methods,graph-methods}.ts`、`tests/graph-orchestration-rpc.test.ts`）：
  - `GraphEngine` 新增 `GraphSnapshotTracker` 与 `PatternEvent["graph_snapshot"]` 结构化事件，按波次实时上报 DAG 节点状态、耗时、激活边、环回复位、Saga 补偿、Checkpoint ID 与预算账本；
  - `RpcEngine` 捕获并缓存最新 `GraphRunSnapshot`，通过 `graph.updated` 主动推送至 stdio / HTTP SSE 外部控制面（`fork-agent-lead`），并在 `agent.info` 透出 `activeGraph`；
  - 新增 `graph.list`（工作流 DAG 拓扑预览）、`graph.status`、`graph.runs`（Checkpoint 历史）、`graph.resume`（断点续跑 / 分叉 / HITL 审批透传）四项 RPC 方法。
- **Lead 外部控制面托管协议（双向 HITL 审批/提问 + 任务/子代理实时推送 + HTTP/stdio 双通道）**（`src/rpc/{interaction-broker,engine,engine-methods,stdio-server,http-server}.ts`、`tests/rpc-lead-control-plane.test.ts`）：
  - 新增零依赖 `RpcInteractionBroker`，供 `fork-agent-lead` / IDE / PWA 承接 `ask` 模式写审批、`deny` 规则覆盖确认与 `ask_user`/`/grill-me` 选择卡片（默认向后兼容关闭，经 `interaction.setInteractive({ enabled: true })` 显式激活）；
  - 新增 JSON-RPC 2.0 方法 `interaction.setInteractive`、`interaction.list`、`interaction.respond`、`tasks.list`、`subagent.list`（含 `worktrees`）、`bg.list`、`bg.stop`，并在 `agent.getInfo()` 补充 `interactiveControl`/`pendingInteractionsCount`/`activeTasks`/`runningSubagents`/`runningBgJobs` 机群快照字段；
  - `stdio-server` 自动推送 `interaction.requested` / `interaction.resolved` / `tasks.updated` 标准 JSON-RPC 通知；`http-server` 新增 `GET /api/events` 控制面 SSE 订阅、`GET /api/interactions`、`POST /api/interactions/respond` 及 `FORKAGENT_ALLOWED_ORIGINS` 环境变量跨域白名单支持。
- **CLI 三大交互体验可视化升级（Subagent 多路树形看板 / Task List 进度卡 / Grill-Me 决策流）**（`src/cli/{live-widgets,choice-picker,turn-runner,status-bar,repl-state,repl-plan}.ts`、`src/tools/{tasks,ask-user,builtin,types}.ts`、`src/plugin/subagent-plugin.ts`、`src/rpc/web-ui/client-app.ts`、`tests/cli-interactive-widgets.test.ts`）：
  - **Subagent 多路树形实时看板**：`ToolProgressNotice` 与 `AgentLoopEvent["tool_progress"]` 新增结构化 `lanes[]`，`delegate_subagent` / `parallel_subagents` 实时上报每路步数、工具、耗时、费用与 Worktree 分支；终端通过 `SubagentLiveBoard` 原地无闪烁刷新 N+1 行树形面板并在结束后就地固化为交付卡，Web UI 同步渲染多路列表。
  - **`ask_user` / `choice-picker` 与 `/grill-me` 决策流升级**：支持 `multiSelect`（`Space`/点击多选、`Enter` 提交）、结构化 `{ label, description }` 选项与底部独立焦点说明区（防截断）、进度徽章 `Q1/4`、`S` 键一键按共识直接生成 Plan、取消盲按字母防误触，以及完成后带题干的紧凑 1 行折叠留痕。
  - **内置 `update_tasks` 任务进度清单工具**：新增只读内置工具 `update_tasks`（接入 `CORE_TOOL_NAMES` 与只读白名单），变更时自动渲染 74 列细实线进度条任务卡，并与固定底栏 `BottomDock` 实时联动展示 `[done/total] ◐ 当前任务` 及后台任务 `⚡ N bg` 徽章。

### 修复
- **全链路产品深度体检 25 项 P0–P2 缺陷收口**（`tests/product-audit-fixes.test.ts`）：
  - **Web UI 与本地服务安全**：修复 `src/rpc/web-ui/client-app.ts` 模板字符串换行未双转义导致的致命 JS `SyntaxError` 瘫痪，补齐 `escalation` 与流式参数期 `tool_progress` 渲染；`src/rpc/http-server.ts` 移除危险 `Access-Control-Allow-Origin: *` 改为本机同源校验防跨站本地 RCE，并补齐 `/api/chat` 的 `pattern`/`reasoningEffort` 透传；`RpcEngine.getInfo()` 补充 `llmConfigured`/`shellSandbox`/`dlpMode`。
  - **沙箱、权限与 DLP 安全闭环**：`startBackgroundJob` 接入 OS 沙箱包装并在 Docker 模式下拒绝宿主机裸跑；`PermissionEngine` 补齐 `realpath` 祖先链解析防符号链接越界、沙箱激活时拦截项目外写与敏感读、基于只读白名单管控 `dlp_manage`/写类 MCP 工具，并修复 `user_override` 绕过 `plan` 与 `batch_write` 夹带越权；`dlp_manage` 禁止模型自行关闭 DLP；`spillLargeToolOutput` 落盘前执行 DLP 脱敏；快照 `DEFAULT_SENSITIVE_EXCLUDES` 补全 `.env.*`/`forkagent.local.yml`/`id_rsa`/`id_ed25519`/`credentials.json`；Linux `bwrap` 补齐敏感凭据目录遮罩与 `extraWritePaths`。
  - **LLM 协议、核心循环、Graph 与小脑队列**：Anthropic & Gemini 原生协议自动合并连续 `user` 与 `tool+user` 消息防 HTTP 400 并接入 `fetchWithRetry` 指数退避重试；Gemini SSE 拦截流内 `chunk.error` 并将 `thoughtsTokenCount` 计入输出 Token；`fetchWithTimeout` 保留流式期中止能力并新增 `readResponseTextSafe` 错误体超时保护；Graph `executeLoopNode` 修复 Schema 重试重复 `push` `assistant`，`loop`/`fanout` 补传 `purpose: "subagent"` 并为可写 `fanout` 补齐 worktree 隔离；`loop.ts` 预算熔断直接降级不再追加全上下文 `wrapUp`；修复 `CerebellumHub.drainPendingJobs` 并发覆盖丢单与背压误消耗重试次数。
  - **多端入口、工具健壮性与性能**：修复无头 `--goal` 的 `--max-cost` 字段名（`dailyUsd`）、`pricing` 与 `permissions` 规则漏透传并补齐 `--think`/`toolBudget`；REPL 热重载保留 `PromptCacheObservingLLMClient`、CLI 覆盖项并刷新 DLP；`-C/--cwd` 贯通 `--init`/`--doc`；`-p` 与 RPC 接入 `model-profiles`；修复 `web_fetch` 误杀 `fc*`/`fd*` 公网域名、`batch_write` 目录预检/原子回滚/代码索引失效与超限报错、Worktree 新路径匹配、`parallel_subagents` 中止透传、MCP/LSP `SIGKILL` 兜底、自更新 HTTPS 校验与原子回滚；修复 `/plan --help` 等 5 命令子帮助、CLI 缺值吞参、Zsh 补全、`/config` 展示、`bg-jobs` 尾部定长读、`code-index` 64MB 缓存上限、快照多进程原子持久化与批量清理单次 GC 及大历史会话搜索上限。

## [0.4.0] - 2026-12-18

### 优化
- **多代理并行、流式体感与沙箱入口最后一公里打磨**（`src/subagent/{worktree,types,runner}.ts`、`src/plugin/subagent-plugin.ts`、`src/agent/loop.ts`、`src/cli/{turn-runner,args,doctor}.ts`、`src/index.ts`、`tests/last-mile-polish.test.ts`）：
  - **多代理 Worktree 与实时进度**：`createSubagentWorktree` 新增 `hasGitHead` 预检，空仓库（unborn HEAD）提前给出清晰指引；`parallel_subagents` 通过 `onProgress` 将各路子代理实时步数、当前工具与耗时透传至终端进度行，并在结果中直接给出 `git merge <branch>` 合并命令；
  - **长思考 / 大工具流式体感**：`turn-runner` 在深度思考期间实时刷新耗时与已收字节数（KB），`runAgentLoop` 在流式生成 ≥1KB 工具参数（如 `batch_write`）时按 KB 节流抛出 `tool_progress` 进度提示；
  - **沙箱 CLI 一键开关与体检可视化**：新增 `--sandbox <auto|bun-sandbox|docker|local>` 与 `--no-network` CLI 参数，并在 `/doctor` 中新增「执行沙箱 (Shell)」检查项展示实际后端与本机可用隔离能力。

### 修复
- **防网关 499/半断流永久挂死与子代理误杀修复**（`src/llm/{sse,openai-client}.ts`、`src/llm/protocols/{anthropic,gemini}.ts`、`src/agent/error-analyzer.ts`、`src/subagent/runner.ts`、`tests/sse-and-subagent-timeout.test.ts`）：
  - 新增 `fetchWithTimeout`（90s 响应头建连超时，不影响长流式正文），并升级 `parseSSEStream` 为**有效 `data:` 负载级空闲超时**（防止网关持续发 `: keep-alive` 空注释心跳掩盖上游 499/卡死导致永久阻塞）；
  - 将 HTTP `499` 纳入 `RETRYABLE_HTTP_STATUS` 与 `error-analyzer` 的瞬态网络超时分类，自动触发退避重试与模型容灾；
  - `SubagentManager.runNative` 升级为「活跃度重置空闲超时（120s 无事件熔断）+ 更高总硬顶（`coder` 600s / `researcher` & `reviewer` 240s）」，并为 `coder` 子代理默认开放 `batch_write` 批量写工具。

### 优化
- **5 处核心模块架构设计模式升级（可扩展、可控、100% 向后兼容）**（`tests/design-patterns.test.ts`）：
  - **RPC 可插拔 Registry + 洋葱 Middleware 管道**（`src/rpc/{engine,engine-methods}.ts`）：新增 `RpcMethodRegistry`、`createRpcAuditMiddleware` 与 `RpcEngine.registerMethod()`/`use()`/`listMethods()`，支持插件动态扩展方法及统一鉴权/校验/审计埋点；
  - **Prompt Cache 策略注册表（Strategy Registry）**（`src/llm/{prompt-cache-policy,prompt-cache}.ts`）：新增按优先级排序的 `PromptCacheStrategyRegistry` 并全链路接入 `PromptCacheManager`，新协议/厂商缓存规则可热插拔注册且不触碰状态机；
  - **Model Probe 声明式管道（Pipeline Pattern）**（`src/llm/{model-probe-core,model-probe}.ts`）：新增 `ProbePipelineRegistry` 与 `ProbeStep`，支持注册自定义探针、`onlyProbes`/`skipProbes` 按需可控探测、`maxConcurrency` 并发限流与单探针异常隔离；
  - **SessionTree 仓储模式（Repository Pattern）**（`src/session/{tree-storage,tree}.ts`）：抽离 `SessionStorage` 接口（内置 `JsonlSessionStorage` 与零磁盘 I/O 的 `InMemorySessionStorage`），`SessionTree` 彻底解耦 `node:fs` 成为纯 DAG 状态机；
  - **Config 斜杠命令表驱动注册表**（`src/cli/slash-handlers/{types,config}.ts`）：新增可复用 `SlashHandlerRegistry`（支持多别名注册与中间件管道），消除 `config.ts` 巨型 `switch` 分发器。
- **拆分 6 个超千行遗留核心文件并收紧文件体量棘轮门禁**（`tests/code-quality.test.ts`）：
  - `src/llm/prompt-cache.ts`（1371 → 951 行）：拆出 `src/llm/prompt-cache-policy.ts`（策略/协议/路径解析）与 `src/llm/prompt-cache-client.ts`（客户端包装器），棘轮上限由 1375 降至 960；
  - `src/llm/model-probe.ts`（1056 → 628 行）：拆出 `src/llm/model-probe-core.ts` 与 `src/llm/model-probe-l2.ts`；
  - `src/session/tree.ts`（1104 → 842 行）：拆出 `src/session/tree-types.ts`（类型、摘要、树渲染与 Markdown 导出）；
  - `src/plugin/lsp-plugin.ts`（1049 → 801 行）：拆出 `src/plugin/lsp-plugin-helpers.ts`（位置解析、符号格式化与 `/lsp` 命令注册）；
  - `src/cli/slash-handlers/config.ts`（1325 → 813 行）：拆出 `src/cli/slash-handlers/config-security.ts`（`/dlp`、`/guard`、`/permissions` 安全治理命令）；
  - `src/rpc/engine.ts`（1062 → 603 行）：拆出 `src/rpc/engine-methods.ts`（JSON-RPC 2.0 表驱动方法注册表）；后 5 个文件全部降至 `≤850` 行标准线以下并移出 `LEGACY_LINE_RATCHET`，对外导出与测试 100% 向后兼容。

### 新增
- **CLI `--cwd <dir>` / `-C <dir>` 工作区隔离与内置 `batch_write` 批量写工具**（`src/cli/args.ts`、`src/index.ts`、`src/tools/batch-write.ts`、`src/tools/builtin.ts`、`src/agent/{tool-router,turn-posture,permission-engine,builtin-hooks,loop,routed-turn}.ts`、`tests/{tools,paths}.test.ts`、`docs/USER_GUIDE.md`）：
  - 新增 `-C <dir>` / `--cwd=<dir>` 启动参数，启动时校验目标目录存在性并彻底隔离目标工作区的 `AGENTS.md`、配置、会话、记忆与 `projectId`；
  - 新增内置 `batch_write` 工具（单次原子创建/更新最多 10 个独立文件，全路径预校验防半写入 + 轻量语法预检），完整接入 `CORE_TOOL_NAMES`、`DIRECT_WRITE_TOOL_NAMES`、`PermissionEngine`（Plan 只读拦截与多文件规则校验）、`SnapshotManager`、`doom_loop` 写入重置与多阶段交付引导；
  - 统一清理 CLI 帮助文本与 `docs/USER_GUIDE.md` 中残留的旧 `.forkagent/` 运行态路径说明。
- **全量项目运行态 `.forkagent/` 统一收口至 `~/.forkagent/projects/<项目名-hash>/`**（`src/paths.ts` 及全仓 36 处运行态路径、`tests/paths.test.ts`）：
  - 新增零依赖根层模块 `src/paths.ts`（`getForkAgentHome` / `getProjectKey` / `getProjectDataDir` / `getGlobalDataPath` 及 `recordProjectMeta` / `listProjects` / `inspectProject` / `cleanProject`，支持 `FORKAGENT_HOME` 覆盖）；
  - 新增命名空间斜杠命令 `/project [list|disk|show <id>|clean <id|--orphans [--dry-run]>|migrate [--dry-run] [--remove-old]]`（保留 `/projects`、`/project-show`、`/project-clean`、`/project-migrate` 为向后兼容隐藏别名，保持顶层 `/` 菜单清爽）及 `/logs [today|errors|agent|sub|list|<文件名>] [条数]`（终端直接查看与筛选今日结构化日志），均配套 Tab 动态补全并接入 `/doctor` 全局存储巡检；
  - `src/logger.ts` 与 `src/subagent/{cli-backend,runner}.ts` 支持自动注入 `projectId`/`sessionId` 上下文标签，并为外部 CLI 子代理补齐 `cli_subagent_output` 落盘与 `FORKAGENT_LOG_SCOPE` 嵌套子进程透传至 `sub_<agent>-<runId>.jsonl`。
  - 将原散落在各用户项目目录下的 `sessions`、`snapshots`、`memory.db`、`traces`、`goals`、`plans`、`graphs`、`runs`、`bg-jobs`、`tool-outputs`、`tool-results`、`attachments`、`cerebellum`、`eval-captured`、`eval-reports`、`exports`、`worktrees`、`input-history.jsonl`、`adaptive-routing.json`、`subagents.yml` 全部迁移至 `~/.forkagent/projects/<项目名-8位sha256>/`，不再污染任何用户项目目录（项目内只读扩展发现如 `.forkagent/workflows` / `.forkagent/specs` 保持兼容）。
- **CLI `--log=<dir>` 统一日志目录分流落盘（主 Agent + Subagent 全链路追踪）**（`src/logger.ts`、`src/cli/args.ts`、`src/index.ts`、`src/agent/loop.ts`、`src/subagent/runner.ts`、`tests/logger.test.ts`）：
  - `parseArgs` 通用支持 `--flag=value` 写法并新增 `--log=<dir>`（兼容 `--log <dir>` / `--log-dir`）与 `--log-level=<level>`；
  - `src/logger.ts` 新增 `logDir`、`retentionDays`（默认 7 天）与 `fileLevel`：平时默认自动按天落盘至 `~/.forkagent/logs/YYYY-MM-DD/`（可通过 `--log=<dir>` 或 `FORKAGENT_LOG_DIR` 覆盖并透传子进程），自动分流写入 `agent.jsonl`、`subagent.jsonl`、`sub_<agent>-<runId>.jsonl` 与全量时间线 `forkagent.jsonl`，并在启动与跨天时自动清理超过 7 天的旧日期目录（不误删非日期目录）；
  - `runAgentLoop` 与 `SubagentManager` 接入结构化 `turn_start`/`step_tools`/`turn_done`/`turn_stopped` 与 `subagent_start`/`subagent_done` 埋点。
- **Agent 五层工程化架构补齐（T1–T8 全量落地）**：
  - **T1 Graph 写操作幂等键**（`src/agent/graph/{idempotency,types,engine,executors,yaml-compiler,index}.ts`、`src/agent/patterns/workflow.ts`、`tests/graph-engine.test.ts`）：在 `GraphCheckpointRecord` 持久化已成功节点的 `idempotencyLog`（支持默认键 `runId:nodeId:w<wave>` 与 YAML 显式 `idempotency_key: "${state.order_id}"` / `{{...}}` 插值）；引擎 `resume`/`fork` 与 `executors.ts` 副作用工具执行前命中已完成键自动跳过重执行并复用上次结果（`[skipped: idempotent replay]`）；
  - **T2 Tool RAG / 工具域路由**（`src/agent/{tool-router,loop-waves,loop}.ts`、`src/config/{types,yaml-loader}.ts`、`src/config.ts`、`src/cli/slash-handlers/session.ts`、`tests/tool-router.test.ts`）：新增零依赖域路由打分器 `selectTools` 与会话级 `SessionToolRouter`（核心工具 + `pinnedTools` + `@tool` 恒入，默认 `llm.tool_budget: 12`，严格字典序稳定排序保护 Prompt Cache 前缀，并提供 `search_tools` 元工具按需解锁）；`/context detail` 实时显示「注入 N / 总 M 个工具」；
  - **T3 工具出参投影（Payload Projection）**（`src/agent/{result-projector,context-pipeline}.ts`、`src/tools/types.ts`、`tests/result-projector.test.ts`）：新增 `ToolResultProjector`，在送模型前对 JSON 出参做字段白名单/黑名单/宽对象裁剪与数组截断、对长日志保留首尾与错误/堆栈行，完整原文无损落盘 `.forkagent/tool-results/`（200 字段 JSON 压缩率 ≥80%）；
  - **T4 不可信数据隔离与间接 Prompt 注入防护**（`src/security/{injection-detector,index}.ts`、`src/agent/untrusted-hook.ts`、`src/plugin/builtin-plugins.ts`、`tests/injection-detector.test.ts`）：外部来源（`web_fetch` / `mcp:*` / 可选文件）统一包裹防逃逸 `<untrusted source="...">` 标签并附中英文规则注入检测告警；支持 `security.quarantined_reader: true` 高敏模式交无工具小脑 `fastModel` 提纯摘要；
  - **T5 工具层传输异常分类重试**（`src/agent/{tool-retry,loop}.ts`、`src/plugin/mcp-plugin.ts`、`tests/tool-retry.test.ts`）：复用 `error-analyzer.ts` 错误分类规则，表驱动处理 `rate_limit`/`timeout`/`connection_reset`/`server_error`/`process_crashed`/`auth`/`not_found`，可恢复类指数退避 + `Retry-After` 自动重试、MCP stdio 进程崩溃自动 `listTools` 重连一次再重试并触发 `tool_retry` 事件；
  - **T6 用户中止协议自愈**（`src/llm/protocol-repair.ts`、`src/agent/loop.ts`、`src/session/tree.ts`、`tests/agent-loop.test.ts`）：抽离统一协议不变量修复 `repairDanglingToolCalls`，覆盖流式 Ctrl-C/Esc 中止、工具执行中 abort、子代理 stop、Hook 中止与 `finally` 兜底，并在 `SessionTree.getActiveMessages` 载入历史会话时自动修复残留孤立 `tool_call_id`；
  - **T7 执行隔离后端与沙箱插件**（`src/tools/exec-backend.ts`、`src/plugin/sandbox-plugin.ts`、`src/eval/task-harness.ts`、`src/config/{types,yaml-loader}.ts`、`src/config.ts`、`tests/exec-backend.test.ts`）：抽象 `ExecBackend` 接口（`local` / `bun-sandbox` / `docker`），支持 `tools.shell.backend: auto|local|bun-sandbox|docker` 与 `network: false` 内核级断网+工作区写隔离，Eval 沙箱统一接入该接口；
  - **T8 同参同错指纹熔断 + 降级转人工**（`src/agent/{error-loop-guard,loop}.ts`、`src/cli/turn-runner.ts`、`tests/agent-loop.test.ts`）：连续 2 次同工具 + 规范化同参数 + 同错误类别即触发 `stopReason: "error_loop"` 立即熔断（不再发起第 3 步模型请求）并提示换策略、转 `/goal` 或人工介入；
  - **端到端全链路闭环加固**（`src/cli/{bootstrap,repl-turn-pipeline,headless,turn-runner}.ts`、`src/agent/{routed-turn,runtime,context-pipeline,result-projector}.ts`、`src/rpc/engine.ts`、`src/tools/builtin.ts`、`src/config.ts`、`tests/five-layer-closed-loop.test.ts`）：完成 `bashTool`→`ExecBackend`、`bootstrap.ts`→`sandbox-plugin`/`quarantinedReader`、`systemPrompt`→`<untrusted>` 边界声明、REPL/Headless/RPC→`toolBudget` 与 `Tool.project` 规则透传（含热态最新工具出参投影）、`GraphCheckpointRecord.waveIndex` 跨波次默认幂等键还原，以及 `tool_retry` 事件 UI 渲染闭环。
- **多代理确定性编排与上下文隔离引擎（Milestone 1–3 全量落地）**（`src/agent/graph/{concurrency,schema,contract,assertions,fanout,loop-helpers,types,engine,executors,yaml-compiler,index}.ts`、`src/subagent/runner.ts`、`workflows/multi-agent-audit.yml`、`tests/multi-agent-orchestration.test.ts`）：
  - **并发信号量与全局硬熔断**：新增零依赖 `runWithConcurrency`（统一供 `runGraphEngine` 波次调度、动态 Fan-out 与 `SubagentManager.runParallel` 共用）与 `createLinkedAbortController`，支持 `limits.maxConcurrency`、`limits.globalTimeoutMs` 全局超时与 `limits.hardBudgetCircuitBreaker` 预算硬熔断（精确返回 `terminationReason` 并落盘 Checkpoint）；
  - **统一只读沙箱与 Ref 溯源契约**：`executeLoopNode` 接入 `SubagentManager` 与只读工具过滤 + `bash` 命令拦截；新增 `HandoffBrief`/`SubagentDigest` 契约、`.forkagent/runs/<runId>/refs/<refId>.json` 完整输出落盘及内置只读回查工具 `inspect_ref`；
  - **零依赖 JSON Schema 校验与声明式断言门禁**：新增 `schema.ts`（支持 `outputSchema` 校验与失败后 `schemaRetries` 轮定向纠错重试）与 `assertions.ts`（`verify.assertions` 支持 `all_upstream_ok`/`min_evidence`/`all_schemas_valid`/`patches_clean` 及自定义 `expr`）；
  - **动态 DAG 扇出（`kind: "fanout"`）**：支持从上游 Planner 输出动态展开子任务 DAG，执行 Kahn 环检测与任务上限门禁，按 `dependsOn` 分波次有界并发执行并汇总 `SubagentDigest[]`；附带示例工作流 `workflows/multi-agent-audit.yml`。
- **Eval 端到端沙箱回归基准扩充至 30 题**（`eval/tasks/07-*.json` ~ `30-*.json`、`tests/task-eval-harness.test.ts`）：
  - 在原有 6 题基础上新增 24 道覆盖 Bugfix、特性实现、安全防护（路径沙箱/密钥脱敏/SSRF/XSS）、多文件与表驱动重构、异步并发（Debounce/Singleflight/EventBus）及 Cron 匹配的隔离沙箱基准题，全量 30 题均通过「初始必失败 + `goldPatch` 100% 通过 + 0 防作弊告警」验收。

### 优化
- **实战狗食调优（步级动态推理降档 + 可信本地 MCP 白名单 + 短步快跑纪律）**（`src/agent/loop.ts`、`src/security/injection-detector.ts`、`src/agent/untrusted-hook.ts`、`src/config/{types,yaml-loader}.ts`、`src/config.ts`、`src/cli/bootstrap.ts`、`prompts/coding.md`、`tests/five-layer-closed-loop.test.ts`）：
  - `runAgentLoop` 新增 `resolveStepReasoningEffort`：第 1 步与工具报错后保持原推理档位（如 `high`），常规后续步骤自动降档至 `low`，解决高推理模型每步长考 2 分钟以上导致多步开发空转的问题；
  - 新增 `security.trusted_mcp_servers`（默认放行 `shared-memory`），避免本地可信个人记忆被误包裹 `<untrusted>`；
  - `prompts/coding.md` 补充短步快跑、尽早落盘纪律。
- **长耗时构建与后台任务内核支持（`bashTool` 600s 上限 + `bg-jobs` / `bash_job`）**（`src/tools/{bg-jobs,builtin}.ts`、`src/agent/{loop-waves,tool-router}.ts`、`prompts/coding.md`、`tests/bg-jobs.test.ts`）：
  - 将 `bashTool` 最大 `timeoutMs` 从 120s 放宽至 600s（10 分钟），并新增 `background: true` 真分离后台任务模式（独立日志落盘 `.forkagent/bg-jobs/<jobId>.log` + `unref()`，彻底避免冷启动 Gradle/Android/Docker 构建被进程组超时级联误杀）；
  - 新增内置 `bash_job` 工具（`status` / `list` / `stop`）并接入 `tool-router` 域路由与 `loop-waves` 只读波次隔离。
- **活性看门狗、CLI 多工具并行实时耗时与只读并发解禁**（`src/tools/{shell-exec,exec-backend,builtin,types}.ts`、`src/agent/{loop-waves,loop}.ts`、`src/plugin/mcp-plugin.ts`、`src/cli/turn-runner.ts`、`tests/tool-watchdog-parallel.test.ts`）：
  - `shell-exec.ts` / `bashTool` 引入静默停滞看门狗（`idleTimeoutMs` + `maxTimeoutMs`）：只要子进程持续产出 stdout/stderr 即自动续期绝不误杀，仅真正静默卡死才触发 `idleTimedOut` 安全中断；
  - 新增实时 `tool_progress` 事件流（`runWaveWithLiveEvents` 并发执行期间实时透出），`turn-runner.ts` 动态展示当前并行执行的全部工具名、实时耗时与最新输出行；
  - `loop-waves.ts` 与 `mcp-plugin.ts` 解禁只读 MCP 工具、`bash_job(status|list)` 及 `&&`/`;` 复合只读 `bash` 命令的并发调度，消除非必要的串行屏障。
- **异步重叠流水线并行与后台完成自动回推**（`src/tools/{async-inbox,bg-jobs}.ts`、`src/plugin/subagent-plugin.ts`、`src/agent/{loop,tool-router}.ts`、`src/cli/turn-runner.ts`、`prompts/coding.md`、`tests/tool-watchdog-parallel.test.ts`）：
  - 新增 `async-inbox.ts` 完成通知队列：`bash({ background: true })` 与 `delegate_subagent({ background: true })` 结束后自动上报，主 `runAgentLoop` 在下一轮推理前自动发射 `bg_task_done` 并以 Append-Only `<background_tasks_completed>` 注入上下文（0 破坏 Prompt Cache，子代理不抢占主队列）；
  - `tool-router.ts` 与 `prompts/coding.md` 同步支持「边下载/初始化边开发、边开发模块 B 边后台子代理测试/审查模块 A」的流水线重叠策略。
- **常驻 `AGENTS.md` 瘦身（-65%）**：移除自述、扩展点长篇教程与低频 GitHub Releases 发版流程（迁移至 `docs/RELEASE.md` 并接入 `src/embedded-assets.ts`），压缩重复举例，仅保留每轮开发必用的架构、门禁、磁盘兼容与提交铁律。
- **System Prompt 精简降噪（`prompts/coding.md`）**：去除与 Tool Schema 重复的参数细节和早期补丁示例，合并冗余并行段落，文件体量从 5.0 KB 压缩至 ~2.1 KB（降幅 ~58%）同时保留全部核心硬契约。
- **最后 4 项遗留短板全量闭环（Graph Saga 补偿 / Web UI 实时事件 / editTool 占位符提示 / 超大任务分阶段引导）**（`src/agent/graph/{saga,types,yaml-compiler,engine,index}.ts`、`src/agent/patterns/workflow.ts`、`src/rpc/web-ui/client-app.ts`、`src/tools/builtin.ts`、`src/agent/routed-turn.ts`、`tests/{graph-engine,tool-watchdog-parallel}.test.ts`）：
  - **Graph Saga 逆序补偿**：节点支持声明 `compensate: <nodeId>`（静态校验存在性且自动排除出入口节点），多步写失败/中止时严格按 LIFO 逆序执行补偿节点并结合幂等键防重放；
  - **Web UI 实时渲染**：`client-app.ts` 同步消费并渲染 `tool_progress` 实时计时、`tool_retry` 重试徽章与 `bg_task_done` 后台完成通知；
  - **`editTool` 占位符冲突提示**：`oldText === newText` 时提示可能是代理网关/DLP 自动还原，避免模型反复重试；
  - **超大一条龙任务自动分阶段引导与步数弹性扩容**：`routed-turn.ts` 新增 `shouldUseStagedDeliveryHint` 与 `resolveEffectiveMaxSteps`，命中多阶段复合交付时以 Append-Only 尾注引导 4 步里程碑推进（明确要求同批并发 `write` 4~8 个无依赖文件及契约后用 `parallel_subagents` 并行分工，0 破坏 Prompt Cache），并在慢车道将默认 50 步硬顶自动放宽至 80 步；`turn-runner.ts` 在触达步数上限时精准展示实际步数上限、活跃后台任务 ID 与一键续跑提示。
- **大文件模块化拆分与全仓文件体量棘轮门禁**（`src/cli/commands/{types,candidates,specs-core,specs-general,specs-ops,path-completion}.ts`、`src/cli/prompt-input/{tokens,keys,render,non-tty}.ts`、`src/config/{types,yaml-loader}.ts`、`src/rpc/web-ui/{styles,template,client-core,client-app}.ts`、`tests/code-quality.test.ts`）：
  - 将 4 个超千行核心文件按职责拆分为高内聚子模块并保留 100% 向后兼容导出：`src/cli/commands.ts`（2246→409 行）、`src/cli/prompt-input.ts`（1506→818 行）、`src/config.ts`（1418→591 行）、`src/rpc/web-ui.ts`（1377→26 行）；
  - 在 `tests/code-quality.test.ts` 新增「文件体量棘轮门禁」，强制新增源码文件 `≤850` 行、存量大文件只减不增。

### 修复
- **修复 DLP 高熵密钥检测误伤源码表达式导致模型反复编辑触发熔断**（`src/security/redactor.ts`、`tests/dlp-redaction.test.ts`）：
  - `redactHighEntropyAssignments` 新增 `isLikelyCodeExpression` 与函数调用前瞻检查，放行未加引号的成员访问链（如 `process.env.FLOWBOARD_SECRET`、`req.headers.authorization`、`import.meta.env.VITE_API_KEY`）、函数调用（`createSecretKey_v2(...)`）与不含数字的短开发占位符，避免 `read`/`write` 回显被误替换成 `[REDACTED:HIGH_ENTROPY]` 干扰模型编辑，同时保持对真实高熵密钥与 `.env` 凭据的完整脱敏。
- **实战狗食暴露的 2 处运行时体验 Bug 修复**（`src/agent/loop.ts`、`src/tools/bg-jobs.ts`、`tests/{agent-loop,bg-jobs}.test.ts`）：
  - **修复 `doom_loop` 误杀正常“改码 → 重跑校验”循环**：本步发生成功的 `write`/`edit` 修改后自动清理历史非写入调用签名，防止反复改代码并重跑同一 `vue-tsc`/`bun test` 命令第 3 次时被误判为死循环；
  - **`bash_job` 新增 `action: "wait"` 事件唤醒**：后台长任务结束瞬间 0ms 唤醒返回退出码与日志尾部，消除模型手写 `sleep 30/40` 空耗步数。
- **发布流水线与 Windows 跨平台兼容性修复**（`.github/workflows/release.yml`、`src/snapshot/fs-store.ts`、`src/agent/skills.ts`、`src/tools/builtin.ts`、`src/cli/clipboard.ts`、`tests/{snapshot,graph-engine,updater,task-eval-harness}.test.ts`）：
  - 将 `.github/workflows/release.yml` 中已停用的 `macos-14` runner 升级为 `macos-15`（Apple Silicon），解决 `darwin-arm64` 构建 0 秒被取消的问题；
  - 修复 `FsSnapshotStore` 在 Windows 下以 `/` 拼接前缀导致 `relDirPath` 误返回绝对路径进而拼接非法路径的缺陷，改用 `node:path.relative` + `isAbsolute` 统一处理；
  - 统一 `discoverSkills` 附带资源路径与内置 `glob`/`grep` 工具输出为 POSIX `/` 分隔符；扩展 `extractImageAttachmentsFromText` 正则兼容 Windows 盘符与反斜杠路径；
  - 兼容 Windows Git `core.autocrlf` 导致的 `\r\n` 换行符差异与 8.3 短路径（`realpathSync.native`），并放宽端到端 Task Eval 沙箱测试超时至 60s。

## [0.3.0] - 2026-12-17
> 涵盖 2026-12-16 至今全部安全沙箱、统一脱敏与可逆 Vault、Graph 编排、小脑中枢、P0-P2 核心算法及 UI/UX 升级。

### 新增
- **全链路统一脱敏与防外泄服务（Unified DLP & Reversible Vault）及配套运维工具**（`src/security/{types,vault,redactor,service,index}.ts`、`src/tools/{dlp-tool,builtin}.ts`、`src/agent/{outbound-dlp,builtin-hooks,loop}.ts`、`src/plugin/builtin-plugins.ts`、`src/session/tree.ts`、`src/memory/store.ts`、`src/logger.ts`、`src/eval/bad-case-capture.ts`、`src/rpc/engine.ts`、`src/config.ts`、`src/cli/{bootstrap,commands,slash-handlers/config}.ts`、`forkagent.yml`、`docs/{DLP_SECURITY_GUIDE,USER_GUIDE}.md`、`README.md`、`tests/dlp-redaction.test.ts`）：
  - **统一脱敏内核收口与热路径优化（`src/security/`）**：将原分散在 4 处的正则收口为零依赖基础层 `DlpService`，补齐 GitHub Fine-Grained PAT、Stripe、阿里云 `LTAI`、腾讯云 `AKID`、飞书/钉钉/企微 Webhook、数据库连接串（Postgres/MySQL/Redis/MongoDB）、裸 JWT、香农高熵未知密钥兜底（`entropy_detection`）与可选 PII（手机号/身份证/邮箱/内网 IP）；引入预编译规则/白名单缓存、`.env*` 2s TTL 节流、防 ReDoS 嵌套量词预检与 `logger.redactMeta` 任意深度递归脱敏（含循环引用保护）；
  - **全链路盲区堵漏与多会话可逆 Vault**：新增 `llm-dlp-guard`（`beforeModel` 发往外部 LLM 前脱敏/Vault 占位或阻断，支持 `WeakMap` 增量扫描）与 `SessionTree`/`MemoryStore` 持久化落盘脱敏；修复 `core-guardrails` 插件漏挂 `outbound-dlp` 的问题；动态指纹扫描扩展覆盖 `.env.local`/`.env.production`/`.env.development`/`forkagent.local.yml`，并拦截 `curl -d @.env`、`$*_API_KEY`、`printenv | curl`、`base64 .env | curl` 等间接与管道 bash 外发；支持按 `sessionId` 隔离的 `reversible` 会话级可逆保险库（模型仅见 `[VAULT:...]` 占位符，本地非出站工具自动还原，出站工具严禁还原并拦截）；
  - **配置化、持久化、RPC 与专篇文档**：`forkagent.yml` 新增 `security.dlp`（模式、PII、高熵检测、JSONL 审计落盘 `audit_file`、自定义规则、白名单与禁用规则）；新增内置 Agent 工具 `dlp_manage`、REPL 斜杠命令 `/dlp [status|mode|pii|rules|enable|disable|allow|unallow|test|audit|vault|save]`（含 `/dlp save` 一键写回配置与 Tab 补全）及 `RpcEngine` 的 `dlp.status` / `dlp.audit` / `dlp.setMode` 接口；新增专篇使用指南 [docs/DLP_SECURITY_GUIDE.md](docs/DLP_SECURITY_GUIDE.md) 并纳入 `src/embedded-assets.ts`。
  - **待开发架构规划**：新增 [docs/MULTI_AGENT_ORCHESTRATION_ROADMAP.md](docs/MULTI_AGENT_ORCHESTRATION_ROADMAP.md)（企业级 Multi-Agent 编排与 Subagent 上下文隔离及多端 MCP/Daemon 共享演进设计文档）并纳入 `src/embedded-assets.ts`。

### 优化
- **P0 核心算法架构级重构（零依赖文本原语、中文记忆检索、AST-lite 词法/LRU、抗噪 Cache 校准与自适应路由泛化）**（`src/text/search-primitives.ts`、`src/memory/store.ts`、`src/tools/code-index.ts`、`src/llm/prompt-cache.ts`、`src/agent/adaptive-learner.ts`、`tests/p0-algorithms.test.ts`、`tests/prompt-cache.test.ts`）：
  - **统一底层文本检索与相似度原语层（`src/text/search-primitives.ts`）**：抽离零依赖的中英文混合分词（英文词元 + 中文滑动 2-gram + 停用词过滤）、Jaccard/字符 2-gram 融合相似度、数值指纹提取、查询词元覆盖度打分与指数时间半衰期衰减原语，供 `memory/`、`agent/`、`tools/` 无环复用；
  - **长期记忆检索引擎与近重复去重升级（`src/memory/store.ts`）**：FTS5 虚拟表自动升级至 SQLite 原生 `trigram` 分词器（旧 `unicode61` 库无损自动迁移，不支持环境回退 `unicode61`），结合多词 LIKE 补充召回、中英文词元覆盖度重排与 30 天时间半衰期衰减；写入去重升级为「精确匹配 + 相似度 ≥0.78 近重复合并（数值指纹不同不误合并，自动合并标签并集）」；
  - **AST-lite 代码索引引擎升级（`src/tools/code-index.ts`）**：词法剥离器升级为跨行状态机，完整支持多行模板字符串（`` `...` ``）与 `${...}` 嵌套插值，杜绝模板内花括号污染 `braceDepth`；花括号闭合范围改为单次 `O(N)` 线性栈预计算表（兼容参数默认对象 `{}`）+ `O(1)` 查表；缓存项复用剥离后的 `codeLines` 消除 `find_references` 二次词法扫描，并将 `fileIndexCache` 升级为真 LRU；
  - **Prompt Cache 抗噪 TTL 校准与工具 Schema 规范化哈希（`src/llm/prompt-cache.ts`）**：隐式前缀 TTL 被动校准由单样本硬覆盖升级为「连续 2 次提前未命中确认 + EWMA 平滑收敛」，防止单次上游路由抖动污染持久化画像；`computeToolSetSignature` 升级为规范化 JSON（`name + description + parameters`）SHA-1 哈希，精准感知工具参数变更导致的前缀缓存失效；
  - **自适应学习器特征与路由偏置算法升级（`src/agent/adaptive-learner.ts`）**：复用底层 bigram 分词替代原正则硬切 2~4 字；`getRouteBias` 从精确签名碰撞升级为「精确命中 + Jaccard/重叠系数相似查询泛化匹配」；`recordRouteOutcome` 区分外部工具错误（`toolErrorKind: "external"`）与真实升档欠拟合（`escalated`）防误锁慢车道；`rankSkills` 改为 Schwartzian 预计算排序消除重复分词。
- **P1 核心算法体验与精度升级（Token 估算校准、Compactor 预算切分、AgentLoop 规范化护栏/路径并发与 BM25 技能粗筛）**（`src/agent/{context,compactor,loop,skill-router}.ts`、`src/text/search-primitives.ts`、`tests/p1-algorithms.test.ts`）：
  - **代码与 JSON Schema Token 估算校准（`src/agent/context.ts`）**：`estimateTokens` 对 ASCII 代码/JSON 语法符号（`/1.8`）、空白（`/3.5`）与字母数字（`/4.0`）分级加权，消除密集代码与 Tool Schema 25%~35% 的系统性低估；
  - **Compactor Token 预算切分与消息边界抽样（`src/agent/compactor.ts`）**：`splitForCompaction` 支持可选 `keepRecentTokenBudget` 双约束（在绝不劈断 `assistant(toolCalls)+tool` 组的前提下防止末尾超大工具输出撑爆保留区）；`formatMessagesForCompactor` 改为按完整消息边界组装首尾锚点与中段高优先级报错/用户指令，不再字符硬切腰斩单条消息；
  - **AgentLoop 规范化指纹与路径感知波次调度（`src/agent/loop.ts`）**：`doom_loop` 引入 `canonicalizeToolArguments`（递归按 key 排序）防 JSON 键乱序逃逸；`no_progress` 引入 `extractOutputProgressFingerprint` 剥离 ANSI/时间戳/耗时/UUID 防动态日志干扰；`partitionToolCallWaves` 升级为路径粒度无冲突并发（互不冲突的 `read`/`write`/`edit`/`batch_read` 合并为 `parallelSafe` 波次，同路径或全局写操作严格保序屏障）；
  - **零依赖多字段 BM25 技能粗筛（`src/text/search-primitives.ts`、`src/agent/skill-router.ts`）**：在底层文本原语层新增 `scoreBm25Documents`（平滑 IDF + 文档长度归一化），`prefilterSkills` 改用多字段 BM25（`name` 3x / `description` 1x）消除长描述与高频通用词霸榜。
- **P2 磁盘 IO 写入放大（SSD TBW）治理与复杂度优化**（`src/text/diff.ts`、`src/cli/diff-render.ts`、`src/snapshot/{fs-store,hash}.ts`、`src/agent/graph/{router,engine}.ts`、`tests/p2-algorithms.test.ts`）：
  - **非 Git 快照内容寻址对象池（CAS）与孤立对象 GC（`src/snapshot/fs-store.ts`、`src/snapshot/hash.ts`）**：将 `FsSnapshotStore` 由每次全量物理拷贝未变文件升级为共享 CAS 对象池（`objects/<h[0..1]>/<hash>`），跨快照相同内容仅写盘 1 次、每次快照仅落盘轻量 `manifest.json`，SSD 写入量由 `O(N × RepoSize)` 降至 `O(RepoSize + Δ)`；100% 向后兼容旧版 `files/` 目录读取并在 `dispose()` 时自动 GC 孤立对象；`scanWorkspace` 新增 `compileExcludeMatcher` 扫描前预编译 glob 正则消除大目录重复正则编译；
  - **零依赖 Myers Diff 公共算法层（`src/text/diff.ts`、`src/cli/diff-render.ts`、`src/snapshot/fs-store.ts`）**：实现标准 `O((N+M)D)` Myers 最短编辑脚本算法与 hunk 级 `formatUnifiedPatch`，取代原 `O(MN)` LCS（>400 行即退化全删全增）与非 Git 快照整文件替换式 patch；
  - **Graph 路由预索引与 Checkpoint 写盘减负（`src/agent/graph/{router,engine}.ts`）**：新增 `buildGraphRouteIndex` 预编译邻接表与环回边集合使路由评估降至 `O(outDegree)`；单节点波次免多余全量 `structuredClone`；Checkpoint 落盘副本自动对超长单步输出（>32KB）做头尾保真裁剪抑制长工作流 SSD 写放大（运行态内存原文完全保真）。
- **第二轮 IO/搜索/编辑/求值器算法优化**（`src/agent/trace.ts`、`src/session/tree.ts`、`src/tools/{builtin,diagnostics}.ts`、`src/agent/graph/expr.ts`、`tests/round2-algorithms.test.ts`）：
  - **Trace 每日聚合预过滤与 LRU 缓存（`src/agent/trace.ts`）**：`summarizeDailyTraces` 新增 `mtimeMs` 历史日期预过滤（早于目标日 UTC 零点的旧文件 0 读盘跳过）+ `(mtimeMs, size)` 文件级 LRU 缓存 + 仅解析 `turn_start`/`turn_end` 行预筛，消除每轮预算校验重复全量读盘；`TraceRecorder` 增加 `dirEnsured` 标记消除冗余 `mkdirSync` 系统调用；
  - **SessionTree 轻量摘要缓存与单遍全文检索（`src/session/tree.ts`）**：`listSessions` 改用基于 `(mtimeMs, size)` 的轻量摘要缓存免全量建树；`searchSessions` 升级为单遍扫描 + 整文件/原始行 0 成本预筛，99% 未命中行跳过 `JSON.parse`；
  - **内置 `grep` 预筛与有界并发（`src/tools/builtin.ts`）**：二进制检测收窄为前 8KB、未命中整文件跳过 `split(/\r?\n/)`、引入并发度 8 的批量读盘搜索；
  - **`edit` 抗漂移匹配剪枝与高区分度锚点（`src/tools/diagnostics.ts`）**：`tryLineBlockMatch` 预计算归一化数组 + 首行 `O(1)` 剪枝消除循环内 `slice` 分配；`findNearestEditHint` 自动跳过 `return {`/`try {` 等样板首行选取高区分度锚点行；
  - **Graph 条件求值器引号感知与防注入重构（`src/agent/graph/expr.ts`）**：`evaluateGraphCondition` 升级为引号与 `{{ }}` 模板边界感知切分，先解析二元运算符结构再分别对左右操作数插值，彻底隔离动态输出内容中的 `||`/`&&`/`==`/`>`。
- **外置控制权闭环（OS 级内核沙箱、Outbound DLP 出站防外泄、`actorId` 审计）与 Eval 进化飞轮**（`src/tools/{os-sandbox,shell-exec}.ts`、`src/agent/{outbound-dlp,builtin-hooks,permission-engine,trace}.ts`、`src/eval/optimizer.ts`、`src/cli/{slash-handlers/eval,commands}.ts`、`tests/external-controls-and-eval-loop.test.ts`）：
  - **零依赖 OS 级内核沙箱（`src/tools/os-sandbox.ts`、`src/tools/shell-exec.ts`）**：新增三档策略（`off`/`workspace`/`strict`，支持 `FORKAGENT_OS_SANDBOX` 环境变量与 `ShellExecOptions.sandbox`），在 macOS 通过内联 `/usr/bin/sandbox-exec` Seatbelt Profile（0 临时文件）、Linux 通过 `bwrap` 将写边界硬锁在 `cwd` + 临时目录、硬禁读 `~/.ssh`/`~/.aws`/`~/.gnupg`/`~/.kube` 等凭据目录，`strict` 模式额外内核级断网；
  - **Outbound DLP 出站防外泄网关与 `actorId` 独立身份审计（`src/agent/{outbound-dlp,builtin-hooks,permission-engine,trace}.ts`）**：在 `beforeTool` 默认挂载 `outbound-dlp` Hook，对 `web_fetch`/`web_search`/`mcp_*` 及含网络外发命令的 `bash` 执行双层入参审计（静态 API Key 特征 + 工作区 `.env` 真实凭据原文/URL 编码/Base64 变体检测），彻底封堵 Prompt Injection 诱导密钥外泄；同步在 `PermissionEngine` 与 `TraceRecorder` 贯通 `actorId` 身份字段追溯主/子代理操作；
  - **Eval 黄金集沉淀、异构双盲裁判与 Harness 帕累托寻优闭环（`src/eval/optimizer.ts`、`src/cli/slash-handlers/eval.ts`、`src/cli/commands.ts`）**：新增 `harvestBadCasesFromTraces`（自动从线上 Trace 挖掘熔断/升档/高重试损耗回合）、`evaluateWithHeterogeneousJudges`（异构模型族校验 + 自动交换候选顺序双盲防位置偏置）与 `optimizeRoutingHarness`（离线多策略写安全×准确率×省费率帕累托寻优），并在 REPL 新增 `/eval harvest` 与 `/eval optimize` 命令及 Tab 补全。

### 新增
- **终端 UI/UX 全链路 A+ 杂志风与交互工程升级**（`src/cli/{markdown,diff-render,turn-runner,prompt-input,repl,repl-state,repl-approval,status-bar}.ts`、`tests/ui-ux-upgrades.test.ts`）：
  - **交互式输入框与补全工程升级（`prompt-input.ts`）**：新增 `Ctrl+R` 增量历史反向搜索（`searchInputHistory` 实时过滤、关键词高亮、循环切换与 `Esc` 还原草稿）；新增空输入柔和幽灵占位提示（Ghost Placeholder）；多行输入自动显示对齐行号；修复补全菜单中英文混排 `padEnd` 错位问题（改用 `padByTerminalWidth` + `clipByTerminalWidth`）并支持查询词高亮；
  - **对话流、Diff 与 Markdown 渲染质感跃升（`turn-runner.ts`、`diff-render.ts`、`markdown.ts`）**：表驱动语义化工具参数摘要（`formatToolArgsPreview` 将 `read`/`edit`/`bash`/`grep`/`batch_read` 等参数直出为可读目标而非原始 JSON）、人性化耗时格式化（`formatDurationHuman`）、深度思考流升级为左侧细虚线块 `┆` + 完成耗时徽章、Turn 结束度量条升级为紧凑杂志风格式；Diff 预览新增 IDE 风格双栏行号 gutter 与绿红比例条；Markdown 渲染新增宽表格按终端列宽自适应防折行炸裂，并补齐 `~~删除线~~`、GFM 任务复选框（`☐`/`☑`）与 GitHub Callout 引用块（`> [!NOTE]`/`[!WARNING]` 等）；
  - **高频入口视觉统一对齐 A+ 极简美学（`repl.ts`、`repl-state.ts`、`repl-approval.ts`、`status-bar.ts`、`commands.ts`、`themes/{github-light,nord}.yml`、`src/embedded-assets.ts`、`src/rpc/web-ui.ts`）**：统一升级启动 Banner（74 列黄金版心无边框杂志风）、会话退出摘要、左侧风险色条运行态诊断卡、带高亮快捷键胶囊的交互式审批卡、细实线上下文进度条与 `/help` 分组命令速查卡；新增 `github-light` 浅色护眼主题与 `nord` 北欧冷峻主题并纳入单文件内嵌资源；同步升级 `--serve` Web UI（深浅双主题切换与持久化、优雅 Toast 通知替代原生 `alert()`、可点击快捷 Prompt Chips、自定义滚动条与 `Esc` 一键关闭弹窗）；修复小脑面板 `SOURCE_BADGE` 主题切换动态配色。
- **持久可扩展的小脑统一协作中枢（CerebellumHub）与 Mini-Cordis 服务插件**（`src/agent/cerebellum/{types,store,hub,builtin-tasks,index}.ts`、`src/plugin/cerebellum-plugin.ts`、`src/agent/routed-turn.ts`、`src/cli/{bootstrap,headless,repl-turn-pipeline}.ts`、`src/rpc/engine.ts`、`tests/cerebellum-hub.test.ts`）：
  - **全站小脑 100% 收口与四大高 ROI 闭环**：将最后两处散落入口 `goal.dod`（P2 `fallback-main` 验收裁判）与 `skill.learn`（P3 技能提炼）纳入 `CerebellumHub` 账本；打通 `preflight.bundle` ↔ `AdaptiveLearner` 自适应 0ms 自我消解闭环（历史稳定偏置直接免模型命中）；新增 `safety.explain`（P1 1.2s 硬超时，复杂/高危工具审批弹窗前自动补充 1 句人话影响摘要）；在 `memory-plugin` 注册 `memory.consolidate`（P3 `durable`，支持 `/memory consolidate` 与背压队列闲时去重清理长期记忆）。
  - **多维运行流水、A+ 极简杂志风信息面板体系与 RPC 报告**：`FileCerebellumStore` 新增 `runs.jsonl`（1MB 自动轮转 + 内存 250 条环形缓冲）与 `setSessionIdGetter` 会话归因，`CerebellumHub.queryReport` 支持 `session`/`recent`/`24h`/`7d`/`all` 五维聚合与 P95 统计；新增统一零依赖排版引擎 `src/cli/ui-dashboard.ts`（74 列黄金版心、两行 KPI、无缝分段细实线彩条 `━`、中文可读任务名与中英文等宽对齐），全面升级 `/fast-model detail [session|recent|24h|7d|all]`、`/usage`、`/config` 与 `/doctor` 信息视图，并在 `RpcEngine` 新增 `cerebellum.report` 只读接口。
  - **声明式可插拔任务契约、Singleflight 防惊群与四级优先级舱壁**：将小脑能力抽象为统一 `CerebellumTask<TIn, TOut>`（支持 `0ms` 规则快路径 `tryRule`、短时 TTL 缓存 + 同 `cacheKey` 飞行中请求合并防并发惊群、表驱动 `P0/P1/P2/P3` 独立并发配额与 `rule-only`/`fallback-main`/`skip` 分级降级），联动 `FastModelHealthTracker` 在遭遇 `429`/软故障时自动冻结 `P3` 后台任务保住前台低延迟通道；
  - **零依赖持久化存储、退出落盘保障与 P3 后台续跑队列**：新增 `CerebellumStorePort` 端口与 `FileCerebellumStore`（原子落盘 `.forkagent/cerebellum/state.json` 累积 ROI/规则命中率/估算节省 Token，以及坏行自愈的 `pending-jobs.jsonl` 持久化待办队列），REPL/Headless 退出时显式 `flush()` 防统计丢失，启动与回合空闲期自动 `drainPendingJobs()` 续跑；同步集成至 `/doctor` 与 `--doctor` 体检报告；
  - **内置三大协作任务与全链路统一纳管**：内置 `preflight.bundle`（支持 `preflightHint` 0ms 上游复用，打通 REPL/Headless/`AgentRuntime`/RPC 全端）、`tool.distill`（在 `core-guardrails` 脱敏与落盘之后对超大 `bash`/`grep`/`web`/`MCP` 输出感官提纯，原样放行 `read_file`）与 `watchdog.coach`（按 `cwd` 作用域隔离防并发串扰，连续工具报错时注入 `<cerebellum_coach>` 纠偏建议）；同步将 `memory-plugin` 的 `profile.distill`（P3 `durable`）、REPL `session.name`（P3）、RPC `error.diagnose`（P0）与 `maybeAutoCompact` 的 `context.compact`（P0 并记录真实压缩省 Token）统一纳入 `CerebellumHub` 调度与账本；支持 `forkagent.yml` 的 `plugins.cerebellum`（`distill_min_chars`/`watchdog_error_threshold`/`backpressure_window_ms`）项目级调优与 `setModelGetters` 会话级模型实时同步；通过 `ctx.provide("cerebellum", hub)` 向外部插件开放热扩展，新增 `/cerebellum [status|tasks|drain|flush]` 与 `/fast-model detail` 运维命令，并在 `RpcEngine.getInfo()` 与 Web UI 顶栏暴露实时背压/ROI 状态。
- **零依赖 Graph Engineering 状态机编排内核与 Checkpoint 时间旅行体系（Stage 1–3）**（`src/agent/graph/{types,expr,reducers,yaml-compiler,router,isolation,executors,checkpoint,engine,index}.ts`、`src/agent/patterns/{workflow,types}.ts`、`src/agent/routed-turn.ts`、`src/config/yaml.ts`、`src/cli/commands.ts`、`src/embedded-assets.ts`、`workflows/graph-delivery.yml`、`docs/{USER_GUIDE,ARCHITECTURE_AND_DESIGN}.md`、`tests/graph-engine.test.ts`）：
  - **六大一等对象与 100% 向后兼容编译**：新增 `GraphState`（阶段/证据/产物/错误/预算/人工决策控制对象）、表驱动 `ReducerRegistry`（并行波次按节点 ID 确定性合并 `replace/append/unique/unique_by_source/unique_by_id/merge/sort_by/max/min/sum`）、复合条件 `Router`（支持 `&&`/`||`/数值比较、`else` 兜底与受 `max_visits` 及步数/费用预算门控的 `feedback` 失败环回边）及 `yaml-compiler`（静态校验悬空边与未受控环路，旧版线性 `steps[]` + `parallel` 无损编译为真 DAG 零回归）；同步增强 `src/config/yaml.ts` 原生支持 YAML Flow Mapping（`{ key: value }`）与嵌套深度逗号切分；
  - **生产级节点与基于写能力的并发隔离（`WorkspaceIsolationStrategy`）**：表驱动注册 8 类节点执行器（`fn`/`tool`/`shell`/`llm`/`gate`/`loop`/`verify`/`human`），其中 `loop` 复用 `runAgentLoop` 与内置 Subagent 角色并按“写能力 × 同波次并发度”自动决策隔离模式（只读→`readonly`、并行写→`git worktree` 防脏读与竞态且主工作区 dirty 时安全降级、串行写/非 Git→`direct`），`verify` 复用 `goal-verifier` 测试与防作弊扫描，`human` 透传 `InteractionPort` 实现全端 HITL（Headless 模式自动暂停落盘不阻塞 stdin）；
  - **追加式树形 Checkpoint 持久化、全链路运行闭环与 AI 自主按需调用**：落地 `GraphCheckpointStore`（`.forkagent/graphs/<runId>.jsonl`，写波次联动 `SnapshotManager`），补齐 `Reducer` 自动 `git apply --3way` 回写主工作区与临时 worktree 回收、`llm`/`loop` 节点真实 USD 费用扣减入账、`feedback` 环回 BFS 精确下游复位、REPL `createCliInteractionPort()` 交互式 HITL 注入，并在 `loop-tools-plugin.ts` 注册 `run_workflow` 一等工具与缓存前缀冻结指引（会话中途新工作流以 `<workflows_delta>` 挂尾下发），新增内置生产拓扑 `workflows/graph-delivery.yml` 并纳入 `src/embedded-assets.ts`；
  - **跨状态声明式自动触发与零硬编码感知闭环**（`src/agent/routed-turn.ts`、`src/plugin/loop-tools-plugin.ts`、`workflows/*.yml`）：工作流 YAML 支持声明式 `triggers`（默认隐式包含工作流名），`prepareRoutedTurn` 自动识别命中触发器或 `.forkagent/graphs/` 挂起检查点以防止快车道裁掉 `run_workflow`（同时严守 `writeGuard` 禁写边界）；存在 `paused_for_human` 时 `beforeModel` 仅向末尾 `user` 注入 `<pending_workflow_checkpoint>` 唤醒 AI 自动续跑（正常对话零开销、不破 `system` 缓存）；`loop-tools-guidance` 升级为单一事实源互斥决策矩阵，`/goal` 内按写能力分级放行纯只读工作流与检查点查询；同步在 `docs/USER_GUIDE.md`（第 0 章）与 `README.md` 补齐面向小白的 **5W2H 场景选型指南** 与易混能力速判表。
- **全套 8 张核心架构与功能实现矢量图（SVG）及单文件内嵌资源同步**（`docs/assets/{how-it-works,goal-eval-loop,context-session-arch,safety-edit-engine,adaptive-routing-brain,plugin-microkernel,subagent-mcp-ecosystem,multi-surface-rpc}.svg`、`README.md`、`docs/{ARCHITECTURE_AND_DESIGN,PLUGIN_DEV,SUBAGENT_GUIDE,MCP_GUIDE,RPC_GUIDE}.md`、`src/embedded-assets.ts`、`tests/session-closure-audit.test.ts`）：
  - 手写零依赖高保真矢量架构图，完整覆盖核心执行原理全景、Spec→Goal→Eval 自治验收闭环、树形会话与上下文缓存、四级抗漂移 Edit 与权限联防、大小脑自适应路由与容灾、Mini-Cordis 插件微内核、Subagent/MCP/LSP 多代理生态及 Headless RPC 多端接入，并全部嵌入 `README.md` 与对应专题文档；
  - 将 `docs/assets/*.svg` 全量注册至 `src/embedded-assets.ts` 随单文件二进制解包，同步升级 `tests/session-closure-audit.test.ts` 支持递归子目录内嵌资源校验。
- **工具协议容错与安全解析同构、插件 Prompt Cache 前缀冻结、Goal L1+L2 双防线验收与抗失忆二次压缩升级**（`src/tools/types.ts`、`src/plugin/{loop-tools-plugin,lsp-plugin}.ts`、`src/agent/{goal-spec,goal-engine,goal-verifier,compactor,error-analyzer,permission-engine,builtin-hooks,context-pipeline,loop}.ts`、`docs/{USER_GUIDE,ARCHITECTURE_AND_DESIGN}.md`、`tests/protocol-goal-compactor-upgrades.test.ts`）：
  - **工具参数容错修复、Schema 类型安全对齐与全链路安全护栏同构解析**：新增 `parseResilientToolArguments` / `tryParseToolArgsObject`（零依赖修复 ` ```json ` 围栏、字符串外尾随逗号、字符串内裸换行/Tab 控制字符与流式重复拼接对象，绝不篡改字符串内部代码）及 `coerceToolArgsBySchema`（递归按 JSON Schema 将 `"false"`/`"true"` 还原为真实布尔值，彻底根除 JS `Boolean("false") === true` 误全量替换隐患，并对齐数字字符串与字符串化 JSON 数组）；同时在 `bash-guard`、`PermissionEngine`、`goal-forbidden-paths-guard`、快照与上下文管线全面复用同一解析器，严防畸形 JSON 绕过前置安全护栏；
  - **插件感知层 Prompt Cache 热前缀冻结（`loop-tools` & `lsp-bridge`）**：`loop-tools-guidance` 与 `lsp-bridge-guidance` 首轮锁定基线写入 `messages[0]`，确保多轮对话 `system` 前缀字节级 100% 恒定不破缓存；会话中途新增的 `specs/*.md` 或新就绪 LSP 语言改以 `<specs_delta>` / `<lsp_delta>` 仅追加至当轮末尾 `user` 消息（兼容 `SessionTree` 干净历史重建与内存态去重）；
  - **Spec `forbidden_paths` L1 写前硬拦截 + L2 验收双防线与全量未跟踪测试防作弊**：`GoalEngine` 新增 `goal-forbidden-paths-guard`（在 `write`/`edit` 落盘前 0ms 硬拦截禁区写入、修正 `**/` 零层子目录 Glob 匹配，并在 `finally` 自动卸载不残留）；`GoalVerifier` 改用 `git status --porcelain -uall` 穿透未跟踪新建子目录扫描 `.skip`/`xtest` 作弊信号、自动剔除 `.forkagent/` 内部运行态文件，并扩展支持 Rust `cargo test`、Node `node --test` 与 Go `go test` 测试计数解析；
  - **首尾双锚点 + 客观账本抗失忆压缩与多厂商溢出自愈扩展**：`Compactor` 以“客观执行账本（已改文件/近期命令/未消除报错）+ 首锚点（前序 `<context_compaction>` 摘要与初始目标）+ 尾锚点（近期轨迹）”替代原尾部单向截断，升级离线降级摘要杜绝二次压缩失忆；`ErrorAnalyzer` 补齐 HTTP `529` / `overloaded_error` 过载快速限流识别及 HTTP `413` / Gemini / Anthropic Token 上限溢出的自动压缩自愈触发。
- **权限多路径联防、连续状态多范式（`plan-execute` / `reflexion`）、溢出日志生命周期 GC 与语义检索增强**（`src/agent/permission-engine.ts`、`src/agent/patterns/{plan-execute,reflexion}.ts`、`src/tools/{output-spill,code-index,builtin}.ts`、`src/cli/entry-commands.ts`、`README.md`、`docs/{USER_GUIDE,SUBAGENT_GUIDE,ARCHITECTURE_AND_DESIGN}.md`、`tests/pattern-security-and-tools.test.ts`）：
  - **`PermissionEngine` 多路径逐项校验与派生读工具等效联防**：补齐 `batch_read` 多文件逐项权限检查（精确归因违规目标与项目外标记及 `user_override` 审计记录），并将 `read(...)` 规则自动等效覆盖 `batch_read`、`code_outline`、`find_symbol`、`find_references`、`grep`、`glob` 与 `lsp_*`，彻底封堵换工具读取受保护文件（如 `.env*` / `secrets/*`）的绕过漏洞；
  - **上下文连续与缓存友好的 `plan-execute` 范式升级**：Planner 自动吸收前序多轮对话背景；Executor 改为在共享递增消息链上推进（直接复用前序步骤已读文件内容与 Prompt Cache 前缀，消除跨步重复 `read`），遇错时携带真实报错工具证据触发 Re-planner，并在落盘时剥离内部合成步骤导航消息保持 `SessionTree` 干净；
  - **证据驱动与磁盘状态一致的 `reflexion` 范式升级**：自动从工具轨迹提炼客观执行证据（修改文件、执行命令、未消除报错）提交 Critic 审查防“口头虚报完工”；当前序轮次发生真实磁盘写入时保持跨轮工具轨迹连续增量修复（消除“磁盘已改但上下文回退失忆”的分裂缺陷），同时保护中途取消时不丢失上一轮有效回复；
  - **防碰撞幂等工具输出溢出与过期日志自动 GC**：`spillLargeToolOutput` 采用 `时间戳+PID+递增序号` 消除并发只读波次同毫秒文件名覆盖，并增加已落盘幂等检测杜绝 `afterTool` 二次重复截断；新增 `pruneExpiredToolOutputs` 接入启动清理（按保留天数 + 最多 200 文件双上界回收 `.forkagent/tool-outputs/`）；
  - **语义索引写后即时刷新与 `grep` 上下文行增强**：`write`/`edit` 落盘后主动失效 `code-index` 对应缓存（修复同毫秒同字节长度改写返回陈旧符号及跨子目录 `relPath` 漂移问题，并支持 `AbortSignal` 即时中断）；`grep` 新增 `contextLines`（`0~5`）自动合并重叠上下文区间并接入溢出保护；同步更新全套用户与架构文档。
- **Agent 核心执行力五大架构升级（写后陈旧 `read` 感知失效、四级抗漂移确定性 `edit`、波次屏障并发调度、子代理只读/计费闭环与 RPC 权限对齐）**（`src/agent/{context-pipeline,loop,builtin-hooks,runtime}.ts`、`src/tools/{builtin,diagnostics}.ts`、`src/subagent/{types,runner,worktree}.ts`、`src/plugin/subagent-plugin.ts`、`src/rpc/engine.ts`、`src/cli/{bootstrap,headless,repl-turn-pipeline}.ts`、`src/config.ts`、`docs/RPC_GUIDE.md`、`tests/agent-execution-upgrades.test.ts`）：
  - **写后陈旧 `read` 感知折叠与热缓存安全提醒（`ContextPipeline`）**：新增统一路径归一化 `normalizeContextPath`（对齐 `./`、`\\`、重复 `/` 与 `<cwd>/`），自动追踪每次成功 `write`/`edit`；冷态/高压力时自动折叠早于文件修改的过期 `read` 输出释放旧行号噪声，热态低压力时保持历史消息 100% 不改写保护 Append-Only KV Cache，同时仅在末尾新 `user` 消息挂载 `<stale_reads_notice>` 防止模型盲拷旧行号二次编辑失败；
  - **表驱动四级确定性抗漂移 `edit` 匹配引擎（`matchAndApplyEdit`）**：前置拦截 `oldText === newText` 无实质修改写盘；依次执行 L1 精确匹配 → L2 CRLF 换行自适应 → L3 行尾不可见空白归一与块级恒定缩进偏移对齐（基于公共前导空白重定基线自动同幅补偿 `newText`，防二次叠缩进与内层嵌套坍塌）→ L4 `read` 连续行号前缀（`12:   ...`）安全自剥离（严格校验连续递增行号，绝不误剥 `200: "OK"` 等对象/YAML 数字键）；全层级遵循多处命中零猜测铁律并报精确行号；
  - **`AgentLoop` 波次屏障并发调度器（`partitionToolCallWaves`）**：打破原有“全只读才并发、含 1 个写工具即全串行”的退化瓶颈，将单步工具链自动切分为连续只读并发波次（含通过 `isReadOnlyBashCommand` 校验的只读 `bash`，默认有界并发上限 6）与独占写屏障单步，严格保证读写因果序；同时将护栏/触顶收尾请求标记为 `purpose: "wrapup"` + `cacheTtl: "off"`，杜绝 `tools: []` 收尾打穿主会话 Prompt Cache 热态或串染子代理状态；
  - **Subagent 只读角色 `bash` 硬隔离、全量费用入账日预算与 Worktree 产物洁净**：内置 `researcher` / `reviewer` 默认启用 `readOnly: true` 包装器硬拦截非只读 `bash` 命令；原生子代理全量累计多步 Token 与 USD 成本并旁路落盘 `traces/subagents.jsonl` 纳入 `BudgetGuard` 日预算熔断与 `/usage` 统计；`worktree.ts` 接入 `runExecProcess` 超时进程组回收并过滤 `.forkagent/` 内部溢出文件防误判 `dirty` 泄漏分支；
  - **RPC / Web UI / Headless `-p` 全链路权限与生命周期闭环**：`RpcEngine` 挂载 `PermissionEngine`（支持 `agent.setPermissionMode` 与 `--mode` 启动参数透传）及 `SystemPromptFreezeTracker`；补齐 `AgentRuntime.runTurn()` 与 `headless.ts`（含 `-p -s` 续聊 `maybeAutoCompact` + `runContextPipeline`）的 `hooks.runAfterTurn` 生命周期触发；`workspaceSnapshotHook` 自动跳过只读 `bash` 与隔离 `worktree` 无效快照扫描。
- **三层防越权写护栏（TurnPosture & WriteGuard，防止方案讨论阶段模型擅自修改代码）**（`src/agent/turn-posture.ts`、`src/agent/routed-turn.ts`、`src/agent/permission-engine.ts`、`src/agent/permission.ts`、`src/agent/model-adapter.ts`、`src/agent/runtime.ts`、`src/config.ts`、`src/cli/{repl-turn-pipeline,repl-approval,headless,commands}.ts`、`src/cli/slash-handlers/config.ts`、`tests/write-guard.test.ts`）：
  - **L1 0ms 表驱动单轮姿态判定（`classifyTurnPosture`）**：将每轮输入分为 `discuss`（显式禁写 / 强方案讨论 / 边界假设探讨）、`inspect`（只读调研）与 `execute`（明确执行改动），不打扰正常编码执行；
  - **L2 工具层物理裁剪 + `PermissionEngine` 单轮临时覆写双保险**：默认 `auto` 模式下，强讨论/只读句在 `prepareRoutedTurn` 物理裁剪 `write`/`edit` 工具并单轮覆写 `plan`（保留只读 `bash` 白名单），边界探讨句单轮降级为 `ask` 写前弹窗确认，且快车道升档至慢车道亦严守护栏、回合结束 `finally` 自动还原不污染全局 `/mode`；
  - **L3 拒绝回流防重试 + 模型画像联动**：拦截/拒绝写操作时返回明确方案讨论引导防止模型死循环重试；L2 实测存在抢跑倾向的模型（`chatNoToolDiscipline === false`）自动开启 `strictWriteGuard` 收紧护栏；
  - **全栈配置与热切换**：支持 `forkagent.yml` 的 `agent.write_guard: auto | ask | off`（默认 `auto` 向后兼容）及 `/guard [status|auto|ask|off]` 斜杠命令与 Tab 补全，同时修复 `agent.intent_gate` 在 YAML 读取与合并时的透传。
- **零依赖多模型 Prompt Cache 生命周期管理与有界保活内核**（`src/llm/prompt-cache.ts`、`src/llm/protocols/anthropic.ts`、`src/llm/types.ts`、`src/config.ts`、`src/cli/bootstrap.ts`、`src/cli/slash-handlers/session.ts`、`src/agent/session-runtime.ts`、`forkagent.yml`、`tests/prompt-cache.test.ts`）：
  - **表驱动多模型策略 + 按路由 LRU 隔离**：内置 `anthropic_explicit`（5m/1h 显式断点 + 命中重置时钟）、`auto_prefix`（OpenAI/DeepSeek/GLM 等 30m 自动前缀续期）与 `local_vram`（本地 Ollama/vLLM/内网免时钟）策略，多模型按 `provider|api|baseUrl|model` 独立追踪（LRU=16），切换模型再切回无缝保留热态不串台；
  - **One-shot 零浪费与自适应 `5m → 1h` 升档（`ttl: "auto"`）**：自动识别无工具单轮辅助请求（起标题、压缩、错误诊断）强制 `cacheTtl: "off"` 避免白付写缓存费；机器节奏（`-p`/`--goal`）固定 `5m`，人机交互（REPL/Web UI）`5m` 起步并在首次停顿 `>= 5m` 后自动升档 `1h`；
  - **有界低成本保活与全生命周期联动**：5/6 TTL 触发 `maxTokens: 1` 轻量重放（默认每轮上限 3 次、最小前缀阈值 4096 tokens、连续 2 次真实未命中自动熔断、`timer.unref()` 不阻塞退出），`/clear`、`/new`、自动/手动 `/compact` 自动失效旧缓存，`/context` 实时展示缓存热态/剩余倒计时/档位/保活计数；
  - **被动实测 TTL 自校准、400 协议自动降级与跨会话持久化**（`src/config/prompt-cache-profiles.ts`、`src/llm/openai-client.ts`、`src/llm/protocols/anthropic.ts`）：按真实 `(Δt, hit/miss)` 零额外开销收敛隐式缓存有效窗口；支持 OpenRouter 等 OpenAI 兼容网关调 Claude 自动注入 `cache_control` 断点及 OpenAI `prompt_cache_key` 会话级粘性路由；遇不支持网关返回 HTTP 400/422 时原地透明降级重试并将路由画像原子落盘至 `~/.forkagent/prompt-cache-profiles.json`；
  - **前缀稳定性加固、长工具期保活与全端可观测闭环**（`src/agent/{routed-turn,loop}.ts`、`src/tools/types.ts`、`src/llm/pricing.ts`、`src/cli/slash-handlers/{cache,session,config,extensions}.ts`、`src/cli/{commands,doctor}.ts`、`src/rpc/engine.ts`）：每轮动态 `writeGuard` 改注末尾 `user` 消息保护 `system` 前缀稳定，`ToolRegistry.definitions()` 按名称字典序稳定输出；补齐 `/fork`、`/checkout`、`/rewind`、`/resume`、`/prompt`、`/plugin` 全场景缓存失效；`AgentLoop` 长耗时工具执行期自动启用保活防 5m 过期；`pricing.ts` 精确区分 Anthropic 5m(1.25x)/1h(2.0x) 写缓存费率；新增 `/cache [status|ttl|keepalive|reset]` 命令、RPC `cache.status`/`cache.reset` 与 `--doctor` 体检项；
  - **Agent 端 6 项 Prompt Cache 架构级优化与 7 项边界闭环加固**（`src/agent/{context-pipeline,routed-turn,runtime,session-runtime,system-delta,loop}.ts`、`src/subagent/runner.ts`、`src/llm/{prompt-cache,openai-client,types}.ts`、`src/llm/protocols/anthropic.ts`、`src/cli/{repl-state,repl-slash-bridge,repl-turn-pipeline}.ts`）：① 热态低压力（`<70%`）跳过历史 `foldDuplicateReads`/衰减保护 Append-Only 前缀；② 热态讨论轮保持完整 `tools` Schema 不抖动（含快→慢车道升档对齐），写安全由 `permission-guard` 硬拦截；③ Anthropic 与 OpenAI-Claude 双滑动 `user` 断点吃满 4 断点上限；④ 缓存感知自动压缩阈值（`cold` 提前 8% 顺手压，`warm+1h` 延后 4% 榨干热缓存）；⑤ `SystemPromptFreezeTracker` 冻结会话 `systemPrompt` 基线（`/clear`、`/compact`、`/new`、`/resume` 同步解冻与刷新粘性 `sessionCacheKey`），中途变更以 `<context_delta>` 挂尾下发；⑥ warm 窗口连续 3 轮 0 命中异常自诊断 + `tools` 签名变化自动重置热态；⑦ 进程内 `subagent` 独立 `purpose: "subagent"` 隔离通道、保活重放剥离 `reasoningEffort` 防 thinking 膨胀、未验证缓存活性网关免保活，以及精确字段级 400 降级匹配（防普通参数错误误污染画像）。

### 修复
- **修复 `forkagent.yml` / `forkagent.local.yml` 中 `permissions` 与 `skills.extra_dirs` 未被 `readYamlFile` 和 `mergeYamlConfigs` 读取合并的持久化漏配 Bug**（`src/config.ts`、`tests/agent-execution-upgrades.test.ts`）：补齐 `permissions.allow` / `permissions.deny` 与 `skills.extra_dirs` 的 YAML 解析及跨层合并逻辑，确保 `/permissions ... --save` 落盘规则与外部技能目录重启后 100% 生效。

## [2026-12-15]
### 新增
- **零依赖统一结构化日志内核 `src/logger.ts` 与核心层裸 `console.*` 自动门禁**（`src/logger.ts`、`src/agent/hooks.ts`、`src/plugin/kernel.ts`、`src/cli/bootstrap.ts`、`src/index.ts`、`tests/{logger,code-quality}.test.ts`、`AGENTS.md`）：
  - 支持 `debug`/`info`/`warn`/`error`/`silent` 级别控制（`FORKAGENT_LOG_LEVEL`）、模块作用域 `createLogger("scope")` / `.child()`、自动密钥/凭据脱敏与可选 JSONL 文件落盘轮转（`FORKAGENT_LOG_FILE`）；
  - 所有诊断日志严格路由至 `stderr`，杜绝污染 `--rpc`（stdio JSON-RPC）与 `-o json` 的 `stdout` 协议流；
  - 迁移核心层与启动入口全部散落 `console.error`/`console.warn`，并在 `tests/code-quality.test.ts` 新增自动门禁永久禁止非 CLI 核心层裸调 `console.*`。
- **零依赖本地 LSP 语义增强内置插件 `lsp-bridge`（有则增强、无则零打扰/回退 AST-lite）**（`src/lsp/{types,client,registry}.ts`、`src/plugin/lsp-plugin.ts`、`src/cli/{bootstrap,doctor}.ts`、`forkagent.yml`、`tests/lsp-bridge.test.ts`）：
  - 手写零依赖 LSP 3.17 stdio JSON-RPC 2.0 客户端（字节级 `Content-Length` 帧解析兼容多字节 UTF-8、自动文档 `didOpen`/`didChange` 同步、礼貌响应服务端反向请求与事件驱动 `publishDiagnostics` 推送缓存）；
  - 内置 `typescript-language-server` / `pyright-langserver` / `gopls` / `rust-analyzer` / `jdtls` 按需懒启动预设（本地 0 个可用 LSP 时默认不注入 Tool Schema 做到 0 Token 零打扰；检测到可用 LSP 时自动挂载，支持 `forkagent.yml` `plugins.lsp-bridge.servers` 自定义覆盖）；
  - 完整感知-执行-纠错-体检闭环：6 个只读语义增强工具（`lsp_definition`、`lsp_references`、`lsp_hover`、`lsp_symbols`、`lsp_call_hierarchy`、`lsp_diagnostics`）+ `lsp-bridge-guidance` 首步自声明 Hook + `lsp-auto-diagnostics` 改码后实时类型纠错 Hook + `/lsp [status|refresh|start|stop|restart]` + `forkagent --doctor` 体检接入。
- **产品设计与开源 Agent 横向对比文档**（`docs/ARCHITECTURE_AND_DESIGN.md`、`src/embedded-assets.ts`、`README.md`）：系统梳理 ForkAgent 五大核心设计理念、四层无环架构映射及与 Pi/OMP、OpenCode、Aider、Codex CLI、Cline、OpenHands 等主流开源 Agent 的多维对比，并内嵌至 `--doc` 本地文档中心。

### 优化
- **Task Eval 沙箱执行器接入统一进程组回收与容错 JSON 解析**（`src/eval/task-harness.ts`）：`createLiveCliTaskRunner` 改用 `runExecProcess(process.execPath, ...)` 替代裸 `Bun.spawn("bun")` 与 `proc.kill()`，兼容非登录 Shell 无 `bun` PATH 的环境、防止超时孙进程挂死沙箱，并捕获尾段非合法 JSON 输出防止评测中断。
- **`batch_read` 大文件/二进制防护与 `git_info` 接入统一超时进程组内核**（`src/tools/{batch-read,git-info}.ts`、`tests/builtin-tools-edge.test.ts`）：为 `batch_read` 补齐 10MB 单文件上限与 NUL 字节二进制跳过；`git_info` 复用 `runExecProcess` 补齐 20s 超时与进程组中断回收，防止大仓或 `.git/index.lock` 挂死。
- **LLM 装饰器链穿透提取健康追踪器与多提供商并发懒加载互斥**（`src/llm/{health,fallback-client,multi-client}.ts`、`tests/fast-model-health.test.ts`）：`getFastModelHealthTracker()` 改为沿 `inner` 装饰器链递归查找，彻底解耦 `FallbackLLMClient` 与 `HealthObservingLLMClient` 的嵌套顺序；`MultiProviderLLMClient` 新增 `pendingClients` 并发互斥锁，避免首轮并发请求重复实例化同一厂商协议客户端。
- **CLI 子代理接入统一进程组执行内核与 Worktree 残留自动 prune**（`src/tools/shell-exec.ts`、`src/subagent/{cli-backend,worktree}.ts`、`tests/shell-exec.test.ts`）：抽离 `runExecProcess`（支持 `stdinText` + EPIPE 防护 + POSIX 进程组级联终止），彻底消除外部 CLI 子代理超时/中断后孙进程孤儿挂死；`removeSubagentWorktree` 移除失败时自动 `git worktree prune` 防止分支锁死。
- **SQLite 长期记忆库并发安全、LIKE 转义与按 Query 相关度召回**（`src/memory/{store,sqlite-provider}.ts`、`tests/memory.test.ts`）：为 `memory.db` 开启 WAL 与 5s `busy_timeout` 消除并发子代理 `SQLITE_BUSY`；对 LIKE 兜底检索转义 `%`/`_`/`\` 防通配符误召回；打通 `formatContextBlock(opts.query)` 按当前问题优先召回相关记忆并保证 `close()` 幂等。
- **统一 Shell 进程组执行内核 `runShellCommand`（防孙进程孤儿与超时挂死）**（`src/tools/shell-exec.ts`、`src/tools/builtin.ts`、`src/agent/goal-runner.ts`、`src/agent/patterns/workflow.ts`、`tests/shell-exec.test.ts`）：收敛 3 处重复的 `bash -lc` 子进程管理逻辑，基于 POSIX 独立进程组（`detached: true` + `process.kill(-pid)` + `SIGKILL` 升级兜底）在超时或 `Ctrl+C` 时连同孙进程整棵进程树秒级回收，并施加单路 2MB 输出上限防 OOM。

### 修复
- **非 Git 目录 `AGENTS.md` 边界防护与 `SKILL.md` UTF-8 BOM 兼容**（`src/agent/{agents-md,skills}.ts`、`tests/prompt.test.ts`）：当工作目录不在任何 Git 仓库内时，`discoverAgentsMdFiles` 仅读取当前目录不再一路爬升至 `~` 或 `/` 误注入无关规范，并校验 `isFile()`；`parseSkillFrontmatter` 自动剥离 UTF-8 BOM 兼容 Windows 编辑器保存的 `SKILL.md`。
- **自升级引擎下载超时、空包/截断/SHA-256 完整性校验与 Git 进程组加固**（`src/cli/updater.ts`、`tests/updater.test.ts`）：`applyBinaryUpgrade` 增加 120s 下载超时、0 字节与 `Content-Length` 截断拦截以及可选 `expectedSha256` 校验，防止异常网络响应覆盖损坏原二进制；内部 `runGit` 复用 `runExecProcess` 消除 `git fetch` 超时孤儿进程。
- **Git 快照后端修复中文文件名回滚失效与并发临时索引冲突**（`src/snapshot/git-store.ts`、`tests/snapshot.test.ts`）：在 `git` 调用中强制注入 `-c core.quotepath=false`，修复中文/UTF-8 文件名因八进制转义导致 `diff-tree`、`checkout-index` 与删除还原失效的问题；每次 `computeTree`/`restore` 分配独立 PID+随机后缀临时索引，彻底消除多终端/并发子代理竞争冲突。
- **Workflow `llm` 节点容错重试与目录路径守卫**（`src/agent/patterns/workflow.ts`、`tests/patterns.test.ts`）：捕获 `llm` 节点瞬态异常转为结构化失败结果，使 `retry`、`continueOnError` 与 `parallel` 兄弟节点隔离真正生效；直接传路径加载工作流时校验 `isFile()` 防止传入目录名触发 `EISDIR`。
- **手写 YAML 解析器边界修复（列表行尾注释、`|-`/`>-` 块标量与引号键名）**（`src/config/yaml.ts`、`tests/yaml.test.ts`）：修复块级列表项未剥离行尾 `#` 注释、不支持 `|-`/`|+`/`>-`/`>+` 块标量修饰符及带引号键名残留引号的问题，提升 `forkagent.yml`、`workflows/*.yml` 与 Spec Frontmatter 兼容性。
- **加固 Plan 只读模式 `isReadOnlyBashCommand` 防副作用绕过**（`src/agent/permission.ts`、`tests/permission-readonly.test.ts`）：表驱动拦截 `git branch <new>` / `git branch -f` 建/移分支、`git diff/log/show --output=` 写文件、`rg --pre` 外部命令执行与 `tree -o` 输出写盘；同时将 `savePermissionRulesToFile` 临时文件名改为 PID+时间戳防并发写冲突。
- **Bad-Case 沉淀脱敏规则扩展与压缩边界过滤**（`src/eval/bad-case-capture.ts`、`tests/bad-case-capture.test.ts`）：补充脱敏 Google `AIza...`、GitHub Fine-Grained `github_pat_...`、URL 嵌入式账号密码、PEM 私钥与 Windows `C:\Users\...` 路径，防止 `--save-repo` 意外泄露凭据；`extractLastUserQuery` 自动跳过 `<context_compaction>` 摘要节点以准确提取真实用户提问。
- **PluginKernel 热重载失败原子回滚、手动 Disposer 元数据清理与 `disposeAll` 异常隔离**（`src/plugin/kernel.ts`、`tests/plugin-kernel.test.ts`）：修复手动调用 `registerHook`/`registerCommand`/`registerPattern`/`provide` 返回的 disposer 时未清理 `rec.*` 元数据导致泄漏的问题；`/plugin reload` 磁盘新版损坏或 `setup` 失败时自动回滚恢复旧版及下游依赖；`disposeAll()` 隔离单插件清理异常确保其余插件子进程/句柄必释放。
- **RPC/Web UI 同步 `loopTools` 运行态并加固 HTTP 鉴权与附件安全头**（`src/rpc/{engine,http-server}.ts`、`tests/rpc.test.ts`）：`RpcEngine.syncPluginRuntimes()` 同步更新 `loopTools` 活跃会话与模型，打通 `--serve`/`--rpc` 下 `run_goal` 与 `capture_eval_case` 闭环；HTTP Bearer Token 改用 `timingSafeEqual` 常量时间比对，`/api/attachments/*` 增加 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: sandbox` 防 XSS。
- **修复超长单轮多步工具链无法触发无损压缩的盲区**（`src/agent/compactor.ts`、`tests/compactor.test.ts`）：`splitForCompaction` 优先回退至 `user` 边界，当整段历史均为单条 `user` 触发的长工具调用链时，安全回退至不劈断 `assistant(toolCalls) + tool` 组的 `assistant` 边界（配合 `compaction` 摘要 `user` 头天然合法），同时为小脑摘要补齐 `maxTokens: 1200` 上限。
- **SessionTree `HEAD` 指针持久化与回溯防环保护**（`src/session/tree.ts`、`tests/session-tree.test.ts`）：新增向后兼容的 append-only `head_update` 记录，修复 `/clear`、`/checkout`、`/fork` 后未发新消息直接退出重启时 `HEAD` 回跳至最末节点的闭环缺陷；同时为 `getActiveMessages()` 增加 `visited` 集合防损坏 JSONL 引起环路死循环。
- **核心文件工具边界加固（`read`/`write`/`edit`/`grep`/`glob`）**（`src/tools/builtin.ts`、`tests/builtin-tools-edge.test.ts`）：`read` 自动拦截含 NUL 字节的二进制文件避免垃圾字符污染上下文；`write` 对目录目标返回清晰错误不抛 `EISDIR`；`edit` 自动兼容 CRLF 文件的 LF 片段匹配并保留原文件 `\r\n` 换行风格；`grep`/`glob` 扫描循环响应 `AbortSignal` 即时中断。
- **Streamable HTTP MCP 会话过期（HTTP 404）自动重建与 SSE 超时防护**（`src/mcp/http-client.ts`、`tests/mcp.test.ts`）：遵循 MCP 2025-03-26 规范，当携带 `Mcp-Session-Id` 收到 404 时自动清空旧会话、重新 `initialize` 握手并透明重试一次；补充 `connect()` 并发互斥锁与 `parseSSEStream` 空闲超时/中断透传。
- **修复 `bun run typecheck` 在零依赖环境因 `TS2688` 提前退出导致“假通过”的根因**（`scripts/typecheck.ts`、`tsconfig.json`）：无 `node_modules/bun-types` 时自动生成临时 tsconfig（`types: []` + `lib: ["ESNext", "DOM"]` + `allowImportingTsExtensions: true`）对全量 `src/**/*.ts` 执行真实静态类型检查，彻底杜绝未声明变量、错误字段访问与契约漂移漏网。
- **清理 12 处全仓静态与运行态隐患**（`src/cli/slash-handlers/{session,eval}.ts`、`src/llm/{complete,model-probe}.ts`、`src/snapshot/manager.ts`、`src/cli/{commands,debugger,prompt-input,repl-state,repl-turn-pipeline}.ts`、`src/rpc/{http,stdio}-server.ts`）：修复 `/restore` 读取不存在的 `restored.removed`（改为 `restored.deleted`）、`/eval capture` 漏传 `systemPrompt`、`completeText` 透传 `maxTokens` 生效于小脑错误诊断、RPC 事件回调对齐 `PatternEvent` 及多处严格空值/类型边界。
- **修复 Goal 引擎日预算熔断失效、回滚计数缺失与费用统计缺陷**（`src/agent/goal-engine.ts`、`src/cli/headless-goal.ts`、`src/cli/repl-goal.ts`）：修复 `runGoalEngine` 仅判断 `status === "blocked"` 而忽略 `BudgetGuard` 实际返回的 `"exhausted"` 导致日预算熔断从未触发的致命缺陷；修复快照回滚读取不存在的 `restored.restoredCount`（改为 `restored.restored + restored.deleted`）、`estimateTokenCostUsd` 漏包缓存对象参数、无头 `--goal` 监听不存在的 `tool_result` 事件以及 REPL `/goal` 误读 `turnRes.usage` 导致交付卡费用恒为 0 的问题。
- **修复 `lsp-auto-diagnostics` 与 `loop-tools` 插件运行态致命契约错误**（`src/plugin/lsp-plugin.ts`、`src/plugin/loop-tools-plugin.ts`、`src/tools/types.ts`、`tests/{lsp-bridge,loop-tools-plugin}.test.ts`）：修复 `lsp-auto-diagnostics` 误读 OpenAI 线格式 `call.function.name` 导致运行态 `TypeError` 崩溃的问题（改为 `ToolCall` 标准 `call.name`/`call.arguments`）；修复 `run_goal`/`run_eval`/`capture_eval_case` 返回裸字符串而非 `ToolResult`、监听不存在的 `tool_result` 事件（改为 `tool_call_end`）及 `getActiveMessages()` 漏传 `systemPrompt` 的闭环缺陷。
- **SSE 流式空闲超时防挂死与旧网关 `stream_options` 自动降级**（`src/llm/sse.ts`、`src/llm/openai-client.ts`、`src/llm/protocols/{anthropic,gemini}.ts`、`tests/sse.test.ts`）：为统一 `parseSSEStream` 内核新增每块空闲超时（默认 90s）与 `AbortSignal` 实时取消，防止 LLM 网关半开连接导致 Agent 永久挂死；`OpenAICompatClient` 遇不支持 `stream_options` 的旧网关 400/422 自动剥离重试并缓存，同时补齐 `Retry-After` HTTP-Date 解析与 ±20% 抖动退避防惊群。
- **`web_fetch` DNS 解析级防 SSRF 与 IPv6 全段加固**（`src/tools/web-fetch.ts`、`tests/web-fetch.test.ts`）：在每跳请求（含重定向）前执行真实 DNS 解析并校验全部 A/AAAA 目标 IP，拦阻公网域名指向内网/回环/云元数据地址的 SSRF 绕过；补齐 `fe80::/10`、完整展开 `::1` 与 IPv4 兼容 IPv6 拦截，并在 3xx 重定向时主动释放响应体防连接泄漏。
- **Stdio MCP 客户端稳定性与协议加固**（`src/mcp/client.ts`、`tests/mcp.test.ts`）：新增 `connect()` 并发互斥锁与 `initialized` 就绪态校验、`listTools()` 断线自动重连；优先响应服务端反向请求（`ping` / `roots/list`）避免与客户端请求 ID 碰撞或挂起；将 `stderr` 改为 4KB 有界环形缓冲，消除长会话内存泄漏并在启动崩溃时附带尾日志。
- **GitHub Actions CI/Release 检出兼容 SHA-256 仓库**（`.github/workflows/{ci,release}.yml`）：将 `actions/checkout@v4` 升级为 `actions/checkout@v7`，修复 SHA-256（64 位 commit hash）仓库在 Checkout 阶段报 `couldn't find remote ref`（exit code 128）的问题，同时消除 Node.js 20 弃用警告。

## [2026-12-14]
### 新增（v0.2.0 核心闭环与体验升级）
- **AI 感知与触发三层正交架构（B + C + D）**（`src/agent/{goal-spec,hooks,loop}.ts`、`src/plugin/loop-tools-plugin.ts`、`src/cli/at-file-resolver.ts`、`skills/spec-loop-delivery/SKILL.md`、`tests/loop-tools-plugin.test.ts`）：
  - **感知层（插件自声明，Co-location）**：`BeforeModelContext` 透传 `toolNames`，`loop-tools` 通过 `loop-tools-guidance` Hook 仅在首步、非 Goal 内部且下发 `run_goal` 时幂等注入极简能力指引与 `discoverGoalSpecs(cwd)` 扫到的 `specs/*.md` / `.forkagent/specs/*.md` 清单；`chat_only` 无工具档、Goal 内部或禁用插件时严格 0 token 注入，零耦合 `prompts/*.md`；
  - **确定性触发层（`@spec` 识别）**：`@file` 预装载遇到含 Spec Frontmatter 的 Markdown 文件时自动标记 `[Spec Contract]` 并引导直接调用 `run_goal(spec_file=...)`；
  - **深度 SOP 层（内置 Skill）**：新增 `skills/spec-loop-delivery/SKILL.md`，平时 0 token，按需提供从起草 Spec → `run_goal` 验收 → `run_eval` 对比 → `capture_eval_case` 沉淀的完整操作手册。
- **AI-Native 闭环工具化插件 `loop-tools`（AI 自主触发 Goal / Spec / Eval / Bad-Case）**（`src/plugin/loop-tools-plugin.ts`、`src/agent/goal-engine.ts`、`src/cli/{bootstrap,repl-state,headless,headless-goal}.ts`、`tests/loop-tools-plugin.test.ts`）：
  - 通过 Mini-Cordis 标准插件注册 `loopTools` 服务与 3 个原生工具：`run_goal`（`dangerous: true`，支持 `spec_file` / `verify_cmds` / `done_criteria` / `forbidden_paths` 与防重入双保险锁）、`run_eval`（`gold` / `live` / `compare`）与 `capture_eval_case`（读取当前活跃会话一键脱敏沉淀）；
  - REPL、无头 `-p`、`--goal` 与 RPC/Web UI 全端自动装配并随切模/切会话热同步，与 `subagent` 插件共同实现“人类可触发 + AI 可自驱动”的完整闭环。
- **文档完善（AI-Native Loop 完整上手指南）**（`README.md`、`docs/USER_GUIDE.md`）：
  - 补充 `/goal --spec`、无头 `--goal` / `--goal-file`、Spec-First `spec.md` 契约模板、四重防线（证据驱动验收/防作弊扫描/禁改边界守卫/同错自动快照回滚）与交付卡解读；
  - 新增第 11 节《端到端评测基准与 Bad-Case 闭环》，完整说明 `bun run eval:tasks`（`--gold` / `--save` / `--compare`）、`/eval capture` 脱敏沉淀与自定义题目模板。
- **AI-Native Loop P3 升级：Spec-First 契约驱动（`--goal-file` / `--spec`）与 Eval 消融对比（`--compare`）**（`src/agent/{goal-spec,goal-engine,goal-runner}.ts`、`src/cli/{args,bootstrap,headless-goal,repl-goal,commands}.ts`、`src/eval/task-harness.ts`、`scripts/eval-tasks.ts`、`tests/goal-spec-and-compare.test.ts`）：
  - **Spec-First 契约驱动与禁改边界守卫**：支持 Markdown + YAML Frontmatter 契约文件（声明 `title` / `verify` / `max_rounds` / `done_criteria` / `forbidden_paths` / `non_goals`），CLI 新增 `--goal-file <spec.md>`、REPL `/goal` 新增 `--spec <spec.md>`；若工作区变更越界触碰 `forbidden_paths`，`GoalEngine` 自动硬拦截并驳回本轮完工；
  - **Task Eval 消融与回归对比**：`bun run eval:tasks --compare <base.json> <cand.json>` 一键对比两份基准报告的 Pass@1、轮次、耗时、费用变化与逐题 `IMPROVED` / `REGRESSED` 明细（存在回归时自动返回非零退出码，可直接接入 CI 门禁）。
- **AI-Native Loop P2 升级：Bad-Case 一键脱敏沉淀 Eval (`/eval capture`)**（`src/eval/bad-case-capture.ts`、`src/cli/slash-handlers/{eval,index}.ts`、`src/cli/commands.ts`、`tests/bad-case-capture.test.ts`）：
  - 新增 `/eval [list | capture [--type task|routing] [--tier simple|complex] [--readonly] [--verify "<cmd>"] [--save-repo] [说明]]` 与全层级 Tab 补全；
  - 自动脱敏 API Key / Bearer Token / GitHub Token / AWS Key 与本机绝对路径，将真实失败或人工纠偏会话一键导出为隔离沙箱 `EvalTaskSpec` 或 `routing-cases` 回归样本，打通 Loop 3 → Loop 1 闭环。
- **AI-Native Loop P1 升级：同错真 Checkpoint 自动回滚与端到端 Task Eval 沙箱基准**（`src/agent/goal-engine.ts`、`src/cli/{repl-goal,headless-goal}.ts`、`src/eval/task-harness.ts`、`scripts/eval-tasks.ts`、`eval/tasks/*.json`、`tests/{goal-engine,task-eval-harness}.test.ts`）：
  - **同错升维真 Checkpoint 回滚**：`GoalEngine` 启动前与每次硬验收通过后联动 `SnapshotManager` 自动记录干净检查点；连续 ≥2 次命中同类硬验收失败时，先备份当前失败尝试再自动将工作区还原至干净检查点，彻底打断“脏补丁死循环”，回滚明细同步写入交付卡与 `/goal show` 台账；
  - **端到端 Task Eval 沙箱基准（`bun run eval:tasks`）**：新增隔离 git 沙箱评测引擎与首批 6 个真实编码任务（覆盖 `bugfix` / `feature` / `refactor` / `test`），支持 `--gold` 0-token 离线校验题目有效性、`--filter` / `-m` / `--save` 实跑真实 CLI `--goal ... -o json` 统计通过率/轮次/耗时/成本，并在沙箱侧独立复验防作弊拦截。
- **AI-Native Loop P0 升级：证据驱动验收器、`GoalEngine` 下沉内核、无头 `--goal` 与交付卡**（`src/agent/{goal-verifier,goal-engine,goal-runner}.ts`、`src/cli/{repl-goal,headless-goal,args,bootstrap}.ts`、`tests/goal-engine.test.ts`）：
  - **证据驱动多门禁验收与防作弊扫描**：支持重复传入多条 `--verify "<cmd>"` 顺序验收并提取测试通过计数；验收时自动采集 `git status` / `git diff --stat` 与测试防作弊信号（删除测试文件、新增 `.skip`/`xtest`、净删大量 `expect()` 断言），强制注入小脑 DoD 裁判 Prompt 防“口头宣称完工”，小脑不可用时标记 `degraded: true` 并于交付卡告警；
  - **`GoalEngine` 统一内核与决策级交付卡（Delivery Brief）**：将 `/goal` 多轮编排、预算熔断、自动压缩、硬验收与 DoD 软验收整体下沉至 `src/agent/goal-engine.ts`；结束时自动生成并落盘结构化交付卡（状态、轮次/步数/耗时/费用、硬验收明细、变更文件分类统计与需人工关注的风险点），`/goal show` 可随时回看；
  - **无头自治目标模式 `--goal`**：CLI 新增 `--goal "<目标>" [--verify "<cmd>"] [--max-rounds N] [-o text|json|jsonl]`，让自治编码闭环脱离交互式 REPL，可直接运行于脚本、CI 与无人值守任务。
- **模型能力主动探测与自适应调优闭环 `/model-detection`**（`src/llm/model-probe.ts`、`src/config/model-profiles.ts`、`src/agent/model-adapter.ts`、`src/agent/{model-router,routed-turn}.ts`、`src/cli/slash-handlers/{model-detection,config,index}.ts`、`src/cli/{commands,doctor,repl-state,repl-turn-pipeline}.ts`）：
  - **按模型主键持久化（跨提供商复用）**：剥离厂商/网关前缀归一化为纯模型名落盘 `~/.forkagent/model-profiles.json`，同一模型切换提供商 0ms 复用，无需重复探测；
  - **分层并发探针引擎**：L0 元数据先验（0 token）+ L1 协议硬能力快测（工具调用/Schema 遵循、并行工具、思考流与 `none` 关闭开关、严格纯 JSON、32×32 PNG 视觉输入）+ `--deep` 可选 L2 Agent 实战行为探针（抗工具惯性、工具报错自纠、局部精准编辑）；
  - **运行态内核自动调优**：按实测档案自动关闭无工具模型 `tools` 下发、屏蔽不支持/拒收的 `reasoning_effort`、小脑 JSON 不稳时走 0ms 规则快路径、拦截无视觉模型贴图、小窗口（≤32k）提前至 65% 压缩并按需注入临时 System Prompt 约束（不污染会话历史）；
  - **重复探测确认与切模提示**：切到未探测模型时打印一行非阻塞提示；重复执行 `/model-detection` 展示旧档案摘要并交互确认（已有 L1 执行 `--deep` 支持仅补跑 L2，非交互或 `--force` 可控）；配套 `show` / `list` / `reset` 子命令、Tab 补全与 `/config`、`/doctor` 联动展示。
- **4 层自适应感知管线与持久化自学成长引擎**（`src/agent/{adaptive-learner,meta-intent,model-router,routed-turn,intent-gate,skill-router,skills}.ts`、`src/cli/{commands,repl,repl-state,repl-turn-pipeline,repl-slash-bridge}.ts`、`src/cli/slash-handlers/extensions.ts`）：
  - **L0 0ms 本地元意图直答**：首轮空问「帮我看看用什么技能来做」「有哪些技能」时 0 token 直接弹出按历史热度排序的交互式技能选择卡片，不再空转大脑深度思考；
  - **L1 轻上下文 Intent Gate + L2 无工具极速档 (`toolFilter: "none"`)**：澄清选项直接感知当前可用技能，纯概念问答/翻译/元咨询直传空工具集消灭“机械调工具惯性”；
  - **L3 全局技能发现 `skills.extra_dirs` + `$` / `@` / `/` 三轨触发**：支持接入外部技能目录（含 `~` 与软链），`@` 补全与行内点名同步兼容 `@技能名` 与 `@skill:`；
  - **持久化自适应学习（`AdaptiveLearner`）**：双层作用域隔离（项目层 2x + 全局层 1x）+ CLI 技术栈环境探测 + 14 天半衰期衰减 / 连续失误熔断 / 7 天欠拟合冷却恢复 + `/skill off` 自动纠偏 + 脱敏便携包导入导出；新增 `/learn [stats | pin | mute | unpin | export | import | reset]` 全子命令与 Tab 补全。
- **会话↔快照对齐回溯 `/rewind`**（`src/snapshot/manager.ts`、`src/session/tree.ts`、`src/cli/{repl-state,commands}.ts`、`src/cli/slash-handlers/session.ts`）：
  - `SnapshotManager` 绑定当前会话 `headId` 回调，每次文件快照自动关联对话节点；新增 `findForNodeChain`、`findEarliestForSession` 与 `hasUncommittedDrift`；
  - 新增 `/rewind <id|label|root> [--force]` 命令，实现对话树节点与工作区文件快照同步回溯，并自动检测未归档手改防误覆盖。
- **审批与编辑内联彩色 Diff**（`src/cli/{diff-render,repl-approval,turn-runner}.ts`）：
  - 新增零依赖行级 LCS Diff 渲染器，`/mode ask` 审批 `edit`/`write` 时直接展示彩色 diff 预览；工具执行成功后在结果下方输出简洁内联 diff。
- **记忆 SQLite FTS5 全文检索与每轮自动召回**（`src/memory/store.ts`、`src/cli/repl-turn-pipeline.ts`）：
  - `MemoryStore` 自动初始化 `memories_fts`（`unicode61`）与增删改同步触发器，英文走 BM25 精准排序、中文多词自动互补召回，不支持 FTS5 时无缝降级 `LIKE`；
  - 每轮对话自动召回 Top-K 高置信度长期记忆以 `<auto_recalled_memory>` 只读块注入上下文（不污染持久化会话历史）。
- **独立权限引擎 `PermissionEngine` 与 `/permissions` 全闭环**（`src/agent/{permission-engine,permission}.ts`、`src/config.ts`、`src/cli/{repl-approval,turn-runner,headless,commands}.ts`、`src/cli/slash-handlers/config.ts`）：
  - 预编译按工具名分桶 O(1) 规则索引，自动归一化项目内外路径防止绝对路径与 `./` 绕过，目录末尾 `/` 自动按目录前缀匹配；REPL、Headless `-p` 与 `@file` 预装载三端统一生效；
  - 拦截时醒目输出 `⛔ [REJECT]`，并在交互式终端弹出人工判定（`y` 同意一次 / **`p` 编辑同意路径范围**，如改 `xxx/xx1` 为 `xxx` 放行整个目录 / `s` 跳过 / `q` 结束本轮）；
  - 完整子命令与全层级 Tab 补全：`/permissions [list | allow <规则> [--save] | deny <规则> [--save] | remove <规则> [--save] | check <工具> [目标] | report [--tool write|edit|read] | log [N] | reset [--all]]`。
- **`@file`/`@dir/` L2 闭环与长任务桌面通知**（`src/cli/{at-file-resolver,commands,prompt-input,desktop-notify,repl-turn-pipeline,repl-goal}.ts`）：
  - `@` 补全同时支持 `@subagent`、`@技能名`/`@skill:` 与工作区 `@文件`/`@目录/`（选目录不加空格无缝逐层钻取，支持跳字模糊、隐藏项 `@.`、`@../`/`@~/`，工具改写文件后自动失效缓存）；
  - 发送前自动预装载小文件内容与目录一级清单（强制经由权限引擎读检查，命中 `deny` 同样弹出人工判定）；
  - 新增零依赖跨平台桌面通知（macOS `osascript` / Linux `notify-send`，CI/测试/非 TTY 自动静默），单轮耗时 ≥ 15s 或 `/goal` 结束时自动提醒。
### 新增
- **底部状态栏新增实时 Token 用量展示**（`src/cli/{status-bar,turn-runner,repl-state,repl-slash-bridge,repl-turn-pipeline,repl-goal}.ts`、`src/cli/slash-handlers/session.ts`、`src/agent/trace.ts`）：
  - 在底部状态栏上下文进度条之后紧跟展示 `<最后一次输入>><最后一次输出> | 总:<累计输入>><累计输出>`（支持 `k` / `M` 紧凑缩写），每步 LLM 响应实时刷新且支持中途中断不丢账；
  - 恢复历史会话（`-s` / `/resume`）时自动从 `.forkagent/traces/<sessionId>.jsonl` 还原最后一次与累计输入/输出 Token，`/new` 与 `/usage reset` 同步清零并刷新底栏。
### 修复与加固（10 轮底层子系统深度审计：协议流式容错、工具安全、MCP/Subagent 生命周期、快照与持久化闭环）
- **LLM 协议层与流式容错**（`src/llm/openai-client.ts`、`src/llm/protocols/{anthropic,gemini}.ts`）：
  - **修复 Gemini 并发工具调用 400**：`toGeminiPayload` 将连续 `role: "tool"` 合并至同一条 `user` 消息的 `parts` 数组，满足 Gemini `functionResponse` 数量对齐约束；
  - **修复 SSE 流内错误静默吞掉**：OpenAI 兼容网关 `chunk.error` 与 Anthropic `type: "error"` 事件显式抛出异常而非静默返回 `done`；同步支持 OpenRouter `delta.reasoning` 别名、归一化 `baseUrl` 尾斜杠并为三端 `listModels()` 加上 15s 超时保护。
- **内置工具安全与边界加固**（`src/tools/{builtin,web-fetch,web-search}.ts`）：
  - **修复 `edit` 工具 `$` 替换模式静默损坏文件**：使用 `() => item.newText` 回调避免 `String.replace/replaceAll` 将 `$&`、`$$`、`$' ` 误解析为特殊替换模式；
  - `read` 工具新增目录拦截与 10MB 体积保护，`bash` 工具前置检查已中止信号；
  - `web_fetch` SSRF 拦截补齐 IPv4 映射 IPv6（`::ffff:`）与 `100.64.0.0/10`（CGNAT / 云元数据 `100.100.100.200`），并修复 `decodeHtmlEntities` 超范围码点导致 `String.fromCodePoint` 抛出 `RangeError`。
- **MCP 与插件内核生命周期闭环**（`src/mcp/{client,http-client}.ts`、`src/plugin/{kernel,mcp-plugin}.ts`）：
  - `StdioMcpClient.connect()` 握手失败/超时时立即回收子进程并排空 `stderr` 防管道死锁；`StreamableHttpMcpClient.close()` DELETE 请求增加 5s 超时防退出卡死；
  - `PluginKernel` 手动 `disposer()` 同步清理 `rec.tools` / `rec.disposers` 防止重复 `/mcp use|off` 泄漏，并为 `mcp_<server>_read_resource` 补标 `readOnly: true`。
- **Subagent 与 Worktree 隔离修复**（`src/subagent/{cli-backend,worktree,runner}.ts`）：
  - **防止子代理 Worktree 新建 commit 被误删**：`inspectWorktreeChanges` 结合 `baseCommit` 检测 `rev-list --count`，分支存在新提交时保留 worktree 不被 `git branch -D` 误清理；
  - 修复 `runCliSubagent` 模板替换 `$` 误解析、`SubagentManager.run/startBackground` 预中止信号透传及 `runNative` 中止后误报 `ok: true`。
- **会话、快照、权限、HTTP SSE、配置与 CLI 闭环**（`src/session/tree.ts`、`src/snapshot/{fs-store,manager}.ts`、`src/agent/{permission,loop}.ts`、`src/rpc/http-server.ts`、`src/config/preferences.ts`、`src/cli/{doc-server,updater,repl-plan,entry-commands}.ts`、`tests/deep-audit-10rounds.test.ts`）：
  - `SessionTree.load()` 跳过异常中断残缺 JSONL 行实现真正崩溃恢复；`FsSnapshotStore.diff(s1, s2)` 修复误读实时工作区 Bug；`SnapshotManager` 修复多级祖先过期/淘汰时的链式 `parentId` 重挂；
  - `isReadOnlyBashCommand` 拦截换行多命令、后台 `&`、`find -delete/-exec` 与 `git branch -D`；`runAgentLoop` 在 Hook 中止时补全占位 `tool` 消息防止后续轮次孤立 `tool_call_id` 报 400；
  - `startHttpRpcServer` 防护 SSE 客户端提前断开导致的 `Controller is already closed` 异常并统一 `requiredToken` 与附件目录校验；`saveUserPreferences` 对含冒号模型 ID 自动引号转义并原子写盘；`doc-server` 拦截 `javascript:` 链接 XSS；`updater` 增加 10s 超时；`/proceed` 阻断 `../` 路径穿越，`--models` 异常友好退出。
### 优化与修复（10 轮全域深度审计：RPC 超限自愈、只读工具补全、批量读容错、工作流可中断退避与附件鉴权闭环）
- **核心内核与多端一致性升级**（`src/agent/runtime.ts`、`src/tools/{web-search,batch-read}.ts`、`src/plugin/memory-plugin.ts`、`src/agent/patterns/workflow.ts`、`src/rpc/{http-server,web-ui}.ts`、`src/cli/args.ts`、`tests/session-closure-audit.test.ts`）：
  - **RPC / Web UI 上下文超限自愈对齐**：`AgentRuntime.runTurn()` 补齐 `context_overflow` 单次自动压缩重试（失败时保留原错误不吞异常），与 REPL 保持三端一致；
  - **修复 `web_search` 与 `memory_search` 漏标 `readOnly: true`**：Plan 只读模式、`/grill-me`、快车道与只读子代理不再误拦截联网搜索与记忆检索；
  - **增强 `batch_read` 单项容错**：并发读取遇到目录或不可读路径时返回单项错误段落而不崩溃整批 `Promise.all`；
  - **Workflow 重试退避支持即时中断**：`retry_delay_ms` 睡眠接入 `AbortSignal`，`Ctrl+C` / `agent.abort` 毫秒级取消不卡等待；
  - **HTTP `/api/attachments/` 安全与 Web UI 鉴权闭环**：启用 `--token` 时强制校验 `?token=` 或 `Bearer`（Web UI 图片地址自动附带 `?token=`），并对畸形 URL 编码返回 `400` 防止 `URIError` 500。
### 新增与修复（上下文超限自动压缩自愈、`/doctor` MCP 识别修复、版本号统一与内嵌资源门禁）
- **新增上下文超限自动自愈重试闭环**（`src/cli/repl-turn-pipeline.ts`）：当单轮对话触发 `context_overflow`（`maximum context length exceeded` 等）且会话存在可压缩历史时，自动执行一次无损压缩（小脑故障时 0ms 降级离线摘要）并原地重发本轮请求，同时保留 `executingPlanFile` 状态不丢失，告别手动 `/compact` 重贴提示词。
- **修复 `/doctor` 与启动横幅 3 项细节缺陷**（`src/cli/{doctor,repl}.ts`、`src/cli/slash-handlers/config.ts`、`tests/session-closure-audit.test.ts`）：
  - 修复 `doctor.ts` 将 `Record` 类型的 `config.mcpServers` 误当数组读取 `.length` 导致永远误报“未配置 MCP”的 Bug，并修正提示为 `mcp.servers`；
  - `/doctor` 优先读取 `config.memory.profilePath` 并透传当前会话活跃大小脑模型（反映 `/model -s` / `/fast-model -s` 覆盖）；
  - REPL 启动横幅版本号统一读取 `EMBEDDED_VERSION`（消除硬编码 `v0.3` 漂移），并新增 `prompts/themes/workflows/docs` 内嵌资源完整性门禁单测。
### 修复（RpcEngine & Headless 小脑健康追踪动态绑定与 Web UI 用户画像热刷新）
- **修复 `RpcEngine` / `Headless` 切换小脑后 `FastModelHealthTracker` 仍按启动旧模型匹配的 Bug**（`src/llm/health.ts`、`src/rpc/engine.ts`、`src/cli/headless.ts`、`tests/session-closure-audit.test.ts`）：
  - `FastModelHealthTracker` 新增 `setFastModelGetter()`，在 `RpcEngine` 构造期绑定 `() => this.currentFastModel`，在 `headless.ts` 绑定 `() => effectiveFastModel`，确保 `agent.setFastModel` 与会话 `fastModelOverride` 切换后健康追踪精准跟随新小脑；
  - `RpcEngine` 同步订阅 `MemoryService.onProfileChange()`，后台画像蒸馏或 `/profile` 修改 `USER.md` 后立即热刷新 `currentSystemPrompt` 与 `runtime.systemPrompt`。
### 优化与闭环（`/learn` & `/goal` DoD 小脑硬故障兜底 + RPC `agent.setFastModel` 与三端插件运行态同步）
- **补齐剩余小脑消费者容灾与 RPC/Headless 插件同步闭环**（`src/agent/{skill-learner,goal-runner}.ts`、`src/cli/{repl-goal,headless}.ts`、`src/cli/slash-handlers/extensions.ts`、`src/rpc/engine.ts`、`tests/session-closure-audit.test.ts`）：
  - `/learn`（`learnSkillFromSession`）与 `/goal` DoD 软验收（`evaluateGoalDoneCriteria`）接入 `resolveHealthyFastModel`，小脑硬故障时自动回退当前主大脑模型，避免提炼与验收失败；
  - `RpcEngine` 新增 `agent.setFastModel` JSON-RPC 方法（写入会话覆盖并重置 `FastModelHealthTracker`），并在 `agent.setModel` / `agent.setFastModel` / `agent.setUserName` / `session.switch` 时同步更新 `subagent` 与 `memory` 插件运行态；
  - `headless -p -s <sessionId>` 还原会话级模型覆盖后同步更新 `subagent` 与 `memory` 插件，确保无头续聊中的子代理与画像蒸馏使用一致模型。
### 修复与闭环（`/profile` 实时热刷新 System Prompt、`memory-store` 运行态同步与 Subagent/画像蒸馏小脑熔断）
- **补齐用户画像与记忆插件的运行态热同步闭环**（`src/plugin/memory-plugin.ts`、`src/cli/{repl-state,repl-slash-bridge}.ts`、`src/agent/profile-distiller.ts`、`src/subagent/runner.ts`、`tests/session-closure-audit.test.ts`）：
  - **修复 `/profile add|distill|clear` 修改 `USER.md` 后当前会话不生效**：`MemoryService` 新增 `onProfileChange` 事件订阅，画像变更后 `ReplSessionState.refreshUserProfileInSystemPrompt()` 即时重建当前会话 `userProfileBlock` 与 `systemPrompt`，无需重启；
  - **修复 `memory-store` 持有启动期陈旧 `client` / `fastModel` / `userName`**：`MemoryService` 新增 `updateRuntime()`，在启动恢复、`/fast-model`、`/name`、`/resume` 与配置热更新时实时同步；
  - **补齐最后两处小脑硬故障熔断盲区**：`distillProfileWithFastModel` 接入 `isFastModelFatallyUnhealthy` 0ms 熔断，`SubagentManager.resolveModel("fast")` 接入 `resolveHealthyFastModel` 安全回退主大脑模型。
### 优化（全链路小脑硬故障 0ms 统一熔断保护）
- **统一沉淀小脑硬故障熔断原语并全链路接入 9 大消费者**（`src/llm/health.ts`、`src/agent/{routed-turn,intent-gate,skill-router,compactor,error-analyzer}.ts`、`src/session/namer.ts`、`src/agent/patterns/{plan-execute,reflexion,workflow}.ts`、`tests/fast-model-health.test.ts`）：
  - 在 `src/llm/health.ts` 新增 `isFastModelFatallyUnhealthy()` 与 `resolveHealthyFastModel()`；
  - 当小脑模型处于确定硬故障（401/403 鉴权、402 余额、404 模型不存在）时，意图门禁、技能路由、上下文压缩（直走离线文件锚点摘要）、会话命名、错误诊断、双控路由及 `plan-execute`/`reflexion`/`workflow` 三大执行范式全部 0ms 熔断降级或回退主模型，彻底消除小脑失效时每轮 2~25s 的白撞墙阻塞；切换 `/fast-model` 后自动即时恢复。
### 优化与闭环（`/goal` 全链路遥测/预算/思考深度/上下文管道闭环 + Web UI 思考深度选择器）
- **`/goal` 自治循环补齐核心内核闭环**（`src/cli/{repl-goal,repl-slash-bridge}.ts`）：
  - 接入 `TraceRecorder` 与 `BudgetGuard`（每轮落盘费用与 Token 至 `.forkagent/traces/` 并受每日预算上限保护，不再在 `/usage` 与日预算统计中漏记）；
  - 接入 `runContextPipeline`（重复 `read` 折叠、早期工具输出衰减、噪声节流），显著降低长程多轮自治的上下文膨胀；
  - 透传 `/think`（含 `/think -s`）思考深度、`maxTurnTokens` 单轮上限、`pricingOverrides` 与 `fastModel`，并在每轮结束后触发 `hooks.runAfterTurn`（记忆/画像蒸馏闭环），同步修正 `ReplGoalHandlerContext` 回调类型签名。
- **Web UI 顶栏补齐思考深度控制与跨厂商会话模型同步**（`src/rpc/web-ui.ts`、`tests/session-closure-audit.test.ts`）：
  - 新增 `sel-reasoning` 下拉框，按当前模型真实 `reasoningLevels` 动态显隐并调用 `agent.setReasoning({ scope: "session" })` 写入当前会话；
  - 切换会话还原跨厂商自定义 `modelOverride` / `promptOverride` 时自动补齐下拉选项并精准选中。
### 修复与优化（全链路会话闭环深度核查、`/think` 动态补全、RPC/Web UI 与 `-p -s` 续聊闭环）
- **核查修复 6 项本地改动 Bug 与未闭环缺陷**（`src/cli/{repl-turn-pipeline,repl-state,repl-slash-bridge}.ts`、`src/cli/slash-handlers/{types,config}.ts`、`src/config.ts`、`src/session/tree.ts`）：
  - **修复 `/think -s` 会话级思考覆盖在真实推理时未生效**：`ReplSessionState.getEffectiveModelReasoning()` 合并 `session.reasoningOverrides` 并透传至 `prepareRoutedTurn` 与 `executeRoutedTurnStream`；
  - **修复全局/项目级 `/model` / `/fast-model` 切换后 `/new` 或热更新意外回退旧模型**：持久化切换同步刷新 `config.model` / `config.fastModel` 并清除启动期 `reloadOverrides`；
  - **修复 `/prompt` 热切换与会话还原丢失 `~/.forkagent/USER.md` 用户画像**：`AppConfig` 保留 `userProfileBlock`，REPL / RPC / Headless 重建 System Prompt 全链路透传；
  - **修复 `-s <id>` 启动恢复会话时 Subagent 未同步会话模型与健康监测客户端**：`ReplSessionState` 构造期立即同步 `syncSubagentRuntime()`；
  - **修复配置热更新漏刷 `modelReasoning` / `budgetGuard` 与 `SessionTree.load()` 二次重复应用 `session_meta`**。
- **三端闭环与价值增强**（`src/cli/{commands,repl,headless}.ts`、`src/agent/runtime.ts`、`src/rpc/engine.ts`、`tests/session-closure-audit.test.ts`）：
  - **`/think ` 行内补全动态对齐当前模型真实支持档位**（含 `minimal` / `xhigh` / `max`）并置顶高亮 `✓ 当前`，不再推荐当前模型拒绝的非法档位；
  - **`RpcEngine` & `AgentRuntime` 会话级配置全闭环**：`agent.setModel` / `agent.setPrompt` / `agent.setReasoning` 落盘会话，`session.create` / `session.switch` 自动隔离与还原；
  - **无头模式 `-p -s <sessionId>` 续聊闭环**：支持脚本与 CI 场景续接历史会话上下文、自动还原会话级模型/Prompt/思考覆盖并将新轮对话原子落盘，JSON 输出附带 `sessionId`。
### 修复与完善（`/prompt`、`/think -s`、`/gate`、`/mode` 会话闭环与补全当前项高亮）
- **修复 `/prompt` 热更新指纹漏传 Bug 并补全会话级覆盖闭环**（`src/session/tree.ts`、`src/cli/{repl-state,repl-slash-bridge,commands,repl}.ts`、`src/cli/slash-handlers/{config,session}.ts`、`tests/{commands,slash-handlers}.test.ts`）：
  - 修复 `switchPrompt()` 调用 `getConfigFingerprint()` 漏传 `themeFile` 导致切换 Prompt 后下一轮误触发热更新冲回默认的问题；
  - `SessionMetaRecord`（append-only）扩展支持可选 `prompt` / `gate` / `reasoning` 字段，`/prompt`、`/gate`、`/think -s` 自动落盘当前会话，热更新不冲掉，`/new` 自动隔离、`/resume` 自动还原，`/config` 同步标注 `(当前会话覆盖)`；
  - `/new` / `/resume` 切换会话时自动重置 `permissionMode`，避免旧会话的只读 `plan` 模式残留到新会话；
  - `/mode `、`/think `、`/gate ` 行内补全弹窗统一置顶并高亮 `✓ 当前`。
### 新增（Session 级大小脑模型绑定与恢复闭环）
- **`/model -s` 与 `/fast-model -s` 完整会话级持久闭环**（`src/session/tree.ts`、`src/cli/{repl-state,repl-slash-bridge,bootstrap}.ts`、`src/cli/slash-handlers/{config,session}.ts`、`tests/{session-tree,slash-handlers}.test.ts`）：
  - `SessionMetaRecord`（append-only，100% 向后兼容旧会话）新增可选 `model` / `fastModel` 字段与 `SessionTree.setModelOverrides()`，`/model -s` 与 `/fast-model -s` 自动落盘到当前会话 JSONL；
  - 启动 `-s <id>`、REPL 内 `/resume` 与 `/new` 时自动按目标会话隔离并还原专属大小脑模型（无覆盖时回退全局/项目配置，恢复时输出还原提示）；
  - `ReplSessionState.autoReloadIfChanged()` / `applyFreshConfig()` 尊重会话级覆盖不被配置热更新冲掉，`/config` 明确标注 `(当前会话覆盖)`。
### 优化（`/pattern` 范式图标统一为极简单色线条符号）
- **统一 `/pattern` 图标为全 1 列极简单色线条风并跟随主题着色**（`src/agent/patterns/{react,plan-execute,reflexion,workflow}.ts`、`src/cli/{repl-pattern,entry-commands,status-bar}.ts`）：4 大执行范式统一采用等宽无 emoji 杂色的 `↯`（`react`）、`☑`（`plan-execute`）、`⟳`（`reflexion`）、`⇢`（`workflow`），在 `/pattern` 列表中跟随当前主题色渲染并与 `--notheme` 纯文本安全模式天然兼容。
### 新增（`--notheme` 无皮肤纯文本安全启动模式）
- **新增 `--notheme`（别名 `--no-theme`）与 `none` 纯文本安全主题**（`src/cli/{args,theme,bootstrap,repl-slash-bridge}.ts`、`src/cli/slash-handlers/config.ts`、`src/index.ts`、`docs/USER_GUIDE.md`、`tests/{cli-args,theme}.test.ts`）：
  - 当终端主题配色或图标异常导致界面显示错乱无法操作时，可通过 `npm run start -- --notheme` 禁用全部 ANSI 颜色码并回退纯 ASCII 图标进入 REPL；
  - 进入后运行 `/theme` 将以无色纯文本列表展示主题并支持热切换恢复（切换后自动清除启动时的 `--notheme` 覆盖并持久化到 `~/.forkagent/preferences.yml`）。
### 优化（`/model`、`/fast-model`、`/theme` 等选择类补全弹窗清晰展示当前已配置项）
- **选择类命令补全弹窗统一置顶并高亮当前生效配置**（`src/command/tree.ts`、`src/cli/{commands,prompt-input,repl,repl-state}.ts`、`src/cli/slash-handlers/config.ts`、`tests/commands.test.ts`）：
  - `CompletionContext` 新增当前模型/主题/提示词/提供商/范式查询接口，补全候选支持 `isCurrent` 标记；
  - `/model `、`/fast-model `、`/theme `、`/prompt `、`/provider use `、`/pattern ` 补全列表自动将当前生效项置顶并标注 `✓ 当前`（大小脑模型同时展示角色标签与原始元信息），弹窗顶栏追加 `· 当前: <名称>`、未选中态左侧以绿色 `✓` 高亮标识；
  - 修复 `ReplSessionState.getEffectiveModelsList()` 覆盖原始模型元信息与大小脑相同时丢失小脑标记的问题。
### 重构（`src/cli/repl.ts` 深度瘦身至 225 行，采用 State Context + Adapter + Pipeline 架构）
- **拆解原 1610 行巨石 `src/cli/repl.ts`（净减 ~1385 行，缩至 ~225 行）并固化 ≤500 行自动门禁**（`src/cli/{repl,repl-state,repl-slash-bridge,repl-turn-pipeline}.ts`、`tests/code-quality.test.ts`）：
  - **Facade / State Context 模式**（`src/cli/repl-state.ts`）：`ReplSessionState` 统一封装运行态状态、配置热更新、模型能力缓存、底栏状态栏与异常恢复
  - **Adapter + Strategy 模式**（`src/cli/repl-slash-bridge.ts`）：`buildSlashCommandContext` 与 `dispatchReplSlashCommand` 卫语句统一调度全部斜杠命令
  - **Pipeline / Template Method 模式**（`src/cli/repl-turn-pipeline.ts`）：`executeReplUserTurn` 分阶段编排模型检查、压缩、技能装配、意图门禁、图片预览、双控路由执行与持久化
  - `tests/code-quality.test.ts` 新增自动门禁，强制 `src/cli/repl.ts <= 500` 行防止回归膨胀
### 新增（Vue/Svelte 语义代码索引、索引缓存上限与 `repl-pattern` 抽离）
- **语义代码索引扩展至 Vue/Svelte SFC 并防内存膨胀**（`src/tools/code-index.ts`）：`code_outline` / `find_symbol` / `find_references` 新增 `.vue` 与 `.svelte` 支持（精确剥离非 `<script>` 行并保留 1-based 原始行号），同时为 `fileIndexCache` 增加 2000 条容量上限淘汰机制
- **抽离 `src/cli/repl-pattern.ts`**（`src/cli/{repl-pattern,repl}.ts`、`tests/wave6-optimizations.test.ts`）：将 `/pattern` / `/arch` 命令处理逻辑拆出 `repl.ts` 并补齐单测
### 新增（写后 YAML 语法诊断、生产安全护栏增强与 Web UI 一键导出 Markdown）
- **写后 `<1ms` YAML 语法诊断**（`src/tools/diagnostics.ts`）：`runQuickSyntaxCheck` 扩展支持 `.yml` / `.yaml` 文件（检测 Tab 缩进与 YAML 解析错误），与 JSON/TS/JS 形成完整写后即时自纠闭环
- **生产安全护栏与密钥脱敏增强**（`src/agent/builtin-hooks.ts`）：`bash-guard` 新增拦截 `git reset --hard`、`chmod -R 777 /` 及 `curl/wget | sh/bash` 远程盲执行；`secret-redactor` 新增脱敏 Google API Key（`AIza...`）、`Bearer <token>` 与 PEM 私钥块
- **RPC & Web UI 一键导出 Markdown**（`src/rpc/{engine,web-ui}.ts`、`tests/wave5-optimizations.test.ts`）：新增 `session.export` RPC 接口，Web UI 顶栏新增 `⬇ 导出` 按钮一键下载当前分支纯净 Markdown 对话记录
### 优化（小脑硬故障路由自动旁路、离线压缩文件锚点、Git 快道与 Web UI 侧边栏检索）
- **小脑硬故障自动旁路保护双控路由**（`src/agent/routed-turn.ts`）：当 `FastModelHealthTracker` 检测到小脑处于确定硬故障（如 404/401/402）时，`prepareRoutedTurn` 自动跳过小脑分类并把快车道目标安全回退至主模型，避免每轮白撞墙浪费 TTFT；切换 `/fast-model` 或恢复后自动切回快慢双车道
- **离线压缩降级摘要增强**（`src/agent/compactor.ts`）：升级 `buildFallbackSummary`，小脑离线/超时时零依赖提取已修改文件、已查阅文件与历史工具调用统计，保留上下文关键锚点
- **只读 Git 查询 0ms 快车道**（`src/agent/model-router.ts`）：`git status/diff/log/branch/show/blame` 直入只读快车道（搭配 `git_info` 工具），写类 Git 命令仍严格拦截走慢车道
- **Web UI 侧边栏实时跨会话检索**（`src/rpc/web-ui.ts`、`tests/wave4-optimizations.test.ts`）：侧边栏新增防抖搜索框直连 `session.search` RPC，补齐 4 项单测
### 新增（Subagent 语义/只读工具升级、跨会话全文检索、MCP 断线自愈与 Web UI 健康/诊断对齐）
- **原生 Subagent 工具集升级**（`src/subagent/runner.ts`）：为内置 `researcher` / `reviewer` / `coder` 补齐 `batch_read`、`git_info`、`code_outline`、`find_symbol`、`find_references`，大幅提升多代理调研与代码审查精度并减少往返轮次
- **跨历史会话全文检索**（`src/session/tree.ts`、`src/cli/slash-handlers/session.ts`、`src/cli/commands.ts`、`src/rpc/engine.ts`）：新增 `SessionTree.searchSessions`、`/sessions find <关键词>`（支持 Tab 补全与 `search`/`grep` 别名）及 `session.search` JSON-RPC 方法
- **MCP 断线自动重连韧性**（`src/mcp/client.ts`）：`McpStdioClient` 在子进程意外崩溃后（非主动 `close()`），`callTool` / `readResource` 透明自动单次重连（带互斥锁防并发重连风暴）
- **Web UI 全链路对齐**（`src/rpc/{http-server,web-ui,engine}.ts`、`tests/wave3-optimizations.test.ts`）：Web UI 顶栏同步展示防误报小脑健康异常徽章，`/api/chat` SSE 错误事件附带小脑分级根因诊断与恢复建议并结构化渲染
### 新增（小脑模型健康监测与底栏实时告警，严格防误报/错报）
- **新增协议层小脑健康监测装饰器与底栏告警闭环**（`src/llm/{health,types}.ts`、`src/cli/{status-bar,repl,bootstrap,doctor}.ts`、`src/cli/slash-handlers/config.ts`、`src/rpc/engine.ts`、`tests/fast-model-health.test.ts`）：
  - 新增 `FastModelHealthTracker` + `HealthObservingLLMClient`，零侵入观测全部发往小脑（`fastModel`）的调用，并严格防误报/错报：
    - 忽略用户主动中断（`AbortSignal` / `AbortError`）与单次请求负载错误（`context_length` / `content_filter`），不追踪大脑主模型及 `purpose: "main"` 请求；
    - 硬故障（401/403 鉴权、402 余额、404 模型不存在）首次即亮灯；软故障（429 限流、网络/超时、5xx）需连续失败 ≥2 次才亮灯且 5 分钟自动过期；
    - 任意一次小脑成功或通过 `/fast-model` / 配置热更新切换模型立即自愈清零；
  - 底栏状态栏仅在确认故障时高优先级展示 `⚠ 小脑异常(<原因>)`（健康态与未配置态零噪声），后台报错即时刷新底栏；`/config`、`/doctor` 与 `RpcEngine.getInfo()` 同步暴露完整报错详情供排查
### 新增（运行态零 `process.exit` 弹性护盾与小脑分级错误根因分析）
- **运行态绝不因报错强退 + 小脑自动介入分析根因**（`src/agent/error-analyzer.ts`、`src/cli/{repl,repl-goal,headless,bootstrap,entry-commands}.ts`、`src/rpc/engine.ts`、`src/index.ts`、`tests/{error-analyzer,code-quality}.test.ts`）：
  - 全量移除 `src/` 中的 `process.exit()` 强杀调用，统一改为 `process.exitCode` 优雅退出与资源释放，并在 `tests/code-quality.test.ts` 固化自动化门禁禁止回归
  - 新增 `src/agent/error-analyzer.ts` 分级诊断内核：认证/余额/限流/网络类错误 `0ms` 规则秒判（防止二次调用雪崩），其余运行时/工具/协议/上下文异常自动交由小脑（`fastModel`，带 8s 超时、防递归重入锁与异常静默降级）输出一句话根因与可执行恢复建议
  - REPL 全循环 `try/catch` + `uncaughtException`/`unhandledRejection` 护盾（含 `--serve` / `--rpc` 守护进程）、`/goal` 异常、`-p` 无头模式与 `RpcEngine` 全链路接入诊断，异常后保持会话与服务存活不退出
### 新增（只读高速工具 `git_info` / `batch_read`、`--doctor` 环境体检与 CI 门禁升级）
- **新增内置只读高速工具**（`src/tools/{git-info,batch-read,builtin}.ts`）：
  - 新增 `git_info`（`readOnly: true`）：支持 `status` / `diff` / `log` / `show` / `blame` / `branch` 六类只读 Git 查询，全程参数数组直传防注入并自动落盘防爆窗，让快车道、`/mode plan`、`/grill-me` 与只读子代理无需调 `bash` 即可安全洞察仓库变更
  - 新增 `batch_read`（`readOnly: true`）：单次并发读取最多 10 个文件/行段，显著减少多文件调研时的 LLM 往返轮次
- **新增 `--doctor` / `/doctor` 一键环境与配置体检**（`src/cli/{doctor,args,entry-commands,commands}.ts`、`src/cli/slash-handlers/config.ts`）：
  - 零网络阻塞表驱动检查 Bun 运行时、大模型配置、多厂商 Provider、Git 与快照后端、记忆与 `USER.md` 画像、Skills/Workflows/`AGENTS.md`、MCP 与外部 CLI 子代理健康度，失败项返回非零退出码与修复建议
- **CI 门禁升级与 `repl.ts` 持续拆解**（`.github/workflows/ci.yml`、`src/cli/{repl-plan,repl}.ts`、`tests/wave2-optimizations.test.ts`）：
  - `.github/workflows/ci.yml` 新增 `bun run eval` 路由回归评测与 `bun run build` 单文件二进制编译验证
  - 抽离 `/grill-me`、`/plan <任务>`、`/proceed` 至独立可测模块 `src/cli/repl-plan.ts`，补齐 5 项单测
### 新增（全链路 Prompt Caching、无头管道/CI 模式、Workflow 并发重试与 Web UI 用量面板）
- **全链路 Prompt Caching（协议层 + 折扣计费 + Trace 命中率）**（`src/llm/{types,pricing,openai-client}.ts`、`src/llm/protocols/{anthropic,gemini}.ts`、`src/agent/trace.ts`、`src/cli/slash-handlers/session.ts`）：
  - `AnthropicNativeClient` 自动在 `system`、末条 `tool` 定义与多轮末条 `user` 消息注入 `cache_control: { type: "ephemeral" }` 断点，并解析 `cache_read_input_tokens` / `cache_creation_input_tokens`
  - `OpenAICompatClient` 解析 `prompt_tokens_details.cached_tokens` 与 DeepSeek `prompt_cache_hit_tokens`，`GeminiNativeClient` 解析 `usageMetadata.cachedContentTokenCount`
  - `pricing.ts` 内置各主流模型缓存命中/写入折扣单价并新增 `estimateCacheSavingsUsd`；`TraceRecorder` 与 `/usage` 实时汇总缓存命中率与已省费用
- **Unix 管道 & CI/CD 一等无头执行模式**（`src/cli/{args,headless,bootstrap}.ts`、`scripts/typecheck.ts`、`package.json`）：
  - `-p` 支持自动读取 `stdin` 管道输入（如 `git diff | forkagent -p "审查"`），新增 `-o / --output text|json|jsonl` 结构化输出、`--max-cost <usd>` 实时费用熔断（退出码 2）、`--max-steps` 步数上限与可重复 `--var k=v` 变量注入
  - 新增 `bun run typecheck`（`scripts/typecheck.ts`）标准化静态类型检查门禁
- **确定性 YAML Workflow 引擎增强与工程模板库**（`src/agent/patterns/workflow.ts`、`workflows/{pr-review,release-check,ci-triage}.yml`、`src/embedded-assets.ts`）：
  - 新增 `parallel` 并发子步骤、`retry` / `retry_delay_ms` 失败自动重试、`{{vars.<key>}}` 变量插值与绝对路径解析，内置 4 套工程流水线模板（`repo-check` / `pr-review` / `release-check` / `ci-triage`）并同步内嵌单文件二进制
- **架构重构与 Web UI 遥测对齐**（`src/rpc/{engine,web-ui}.ts`、`src/cli/{repl,repl-goal,repl-approval,turn-runner}.ts`、`tests/value-optimizations.test.ts`）：
  - `RpcEngine.dispatch` 由 25 分支大 `switch` 重构为表驱动 Handler Registry，新增 `usage.summary` 接口；内嵌 Web UI 顶栏新增实时费用/缓存命中率徽章与 `/usage` 遥测面板
  - 将 `src/cli/repl.ts` 中的 `/goal` 持久自治循环与交互式审批提示拆离为 `src/cli/repl-goal.ts` 与 `src/cli/repl-approval.ts`（`repl.ts` 净减 ~400 行），并补齐 10 项专项单测
  - 核查闭环修复：`-p` 模式 `--max-steps` 透传至双控路由快慢双车道、升档/容灾回调实时同步 JSON 报告的模型与车道、Workflow 节点/门禁失败返回 `workflow_failed` 及非零退出码、`{{vars.k | default}}` 默认值语法、`turn-runner` 终端底栏同步 Prompt Cache 折扣费用与命中量、`repl-goal` 改为实时读取最新窗口 Token
### 优化（README 产品价值阐述与 Git Commit 信息规范）
- 优化 `README.md`：将「为什么做 ForkAgent」升级为「核心产品价值」与面向人群价值对照表，明确呈现打破厂商锁定降本提速、生产级可控可回滚验收、长期工程资产沉淀及零黑盒可审计二开四大产品价值
- 补充 `AGENTS.md` 与内置技能 `skills/git-commit-review/SKILL.md` 的 Git 提交信息规范：明确 commit message 必须基于实际解决的问题与代码变更编写客观精炼的工程化描述，禁止照搬口语化对话内容
### 优化（GitHub 开源发布文档与安装脚本）
- 完善 `README.md` 开源首页文档（核心价值主张、能力全景表、三步安装与实战示例、无环分层架构与 CLI 速查），并将 `scripts/install.sh` 默认仓库与 `forkagent.yml` 示例更新为 `szzyzy/fork-agent`
### 修复（非 TTY 管道输入卡死与文档同步）
- 修复 **非 TTY 管道向 REPL 输入多行命令时首行后卡死超时**（`src/cli/prompt-input.ts`、`src/cli/repl.ts`、`README.md`、`docs/USER_GUIDE.md`）：将非交互模式由每次循环重复 `readline.createInterface` 改为复用单条流式行迭代器并在 REPL `finally` 统一 `closeInteractiveInput()` 释放 `stdin`，确保 `printf '/help\n.../exit\n' | bun run src/index.ts` 与脚本化调用秒级退出；同步补齐 `README.md` 与 `docs/USER_GUIDE.md` 中的 `/think` / `--think`、双控路由与 P0 内置工程技能文档
### 新增（成本与延迟双控路由架构 T0–T6）
- **以分层架构落地成本观测、快慢车道路由、推理档位适配、容灾切换、预算熔断与离线 Eval 闭环**（`src/llm/{types,pricing,fallback-client,openai-client}.ts`、`src/llm/protocols/{anthropic,gemini}.ts`、`src/tools/types.ts`、`src/agent/{trace,model-router,budget-guard,loop}.ts`、`src/config.ts`、`src/cli/{turn-runner,repl}.ts`、`src/cli/slash-handlers/session.ts`、`eval/routing-cases.json`、`scripts/eval-routing.ts`、`tests/cost-latency-routing.test.ts`）：
  - **T0 成本估算与路由 Trace**：新增零依赖表驱动模型单价模块 `src/llm/pricing.ts`（支持 `forkagent.yml` 自定义 `pricing` 覆盖）；扩展 `TraceRecorder` 记录 `lane / readonly / escalated / degraded / fallbackUsed / estimatedCostUsd`，`summarizeTrace` 新增 P50/P95 TTFT，`summarizeDailyTraces` 支持跨会话按日聚合费用（`/usage` 直接呈现）
  - **T1 + T3 快慢车道分流、推理档位与工具硬裁剪**：新增 `src/agent/model-router.ts` 与统一执行内核 `src/agent/routed-turn.ts`（REPL / `-p` / `AgentRuntime` / `--rpc` / `--serve` 全端共用同一调度内核）；`ReasoningEffort` 新增 `"none"` 并在 OpenAI（含 400 不支持自动剥离重试与缓存）/ Anthropic / Gemini 协议层统一透传；`ToolRegistry` 新增无副作用子集视图 `filter()` / `subset()`，快车道只读问答硬裁剪写工具并同步把技能 `allowed_tools` 升级为硬过滤；快车道异常或力所不及时自动单次升档慢车道且保证 Trace 只落盘 1 条 `turn_end`、两段 Token/费用全量入账
  - **T4 + T5 模型容灾与预算熔断**：新增 `FallbackLLMClient` 装饰器（首包前透明切换备用旗舰、首包后绝不乱切）；`AgentLoop` 新增 `maxTurnTokens` 单轮预算硬顶并触发 `budget_exceeded` 优雅收尾；新增 `BudgetGuard` 直接复用 T0 JSONL 统计当日费用（80% 自动降级轻量、100% 拦截慢车道，含 5 分钟防抖冷却）
  - **按模型固定的真实思考级别层次（`/think` / `--think` / `llm.model_reasoning` / `agent.setReasoning`）**：`OpenAICompatClient.listModels()` 直接解析网关 `/v1/models` 返回的真实 `reasoning_levels`（兼容 `supported_reasoning_levels[].effort`）与真实 `pricing`，并持久化至 `~/.forkagent/model-capabilities-cache.json`；配置与偏好改为按模型 ID 维度固定存储（`llm.model_reasoning` 与 `~/.forkagent/preferences.yml` 的 `model_reasoning`），切换模型自动同步其专属档位；`/think` 与 `agent.setReasoning` 严格按当前模型的真实合法列表（如 `glm-5.4` 的 `low/high/max`、`deepseek-v4-pro` 的 `high/xhigh`）展示并校验，拒绝非法值，不支持思考的模型不发送任何思考字段
  - **T6 离线回归评测**：新增 60 条固定样本集 `eval/routing-cases.json`（含 8 条模糊边界样本）与 `bun run eval` 脚本，输出规则命中/兜底率、分级准确率、写操作零误判率与离线成本/延迟估算对比
### 新增（P0 工程技能包与 `disable_model_invocation` 显式调用机制）
- **借鉴 `mattpocock/skills` 集成 5 套 P0 内置工程技能，升级 `skill-creator` 并支持 `disable_model_invocation`**（`src/agent/{skills,skill-router}.ts`、`src/cli/slash-handlers/extensions.ts`、`src/embedded-assets.ts`、`skills/{diagnosing-bugs,tdd,codebase-design,grilling,handoff,skill-creator}/`、`tests/{skills,skill-router}.test.ts`）：
  - **引擎新增 `disable_model_invocation`（兼容 `disable-model-invocation`）**：标记为 `true` 的技能自动移出默认渐进式披露索引与小脑自动路由（零上下文占用、零误触发），仅允许用户通过 `/skill`、`/技能名` 或 `$技能名` 显式激活，并在 `/skills` 中标注 `仅手动`
  - **新增 5 套本土化内置技能并同步注册单文件内嵌资源**：`diagnosing-bugs`（6 阶段排障闭环 + 脱敏 + `scripts/hitl-loop.template.sh`）、`tdd`（垂直切片红绿循环 + `references/{tests,mocking}.md`）、`codebase-design`（深度模块词汇表 + `references/{deepening,design-it-twice}.md`）、`grilling`（设计树前沿分轮拷问，显式调用，与内置 `/grill-me` 互补不冲突）、`handoff`（跨会话脱敏交接文档，显式调用）
  - **升级 `skill-creator`**：吸收 `writing-for-agents` 的上下文指针措辞、信息层级与渐进式披露写作规范
### 新增（系统思维三大架构闭环：同错升维 / 瓶颈与节流 / 记忆与技能反馈）
- **落地同错 2 次强制升维、Trace 瓶颈三段剖析 + 入口噪声节流、以及记忆与 Skill 验证准入/证伪衰减闭环**（`src/agent/{loop,goal-runner,trace,context-pipeline,skills,skill-learner}.ts`、`src/tools/output-spill.ts`、`src/memory/{types,store,sqlite-provider}.ts`、`src/cli/{turn-runner,repl}.ts`、`src/cli/slash-handlers/{session,extensions}.ts`、`tests/systems-thinking.test.ts`）：
  - **同错升维与防死循环阶梯**：`AgentLoop` 新增归一化错误指纹 `extractErrorFingerprint` 与表驱动 `ESCALATION_LADDER`，同类报错连续 2 次注入 L1 根因诊断指令、第 3+ 次升至 L2 强制换路/回滚并实时发射 `escalation` 事件；`/goal` 同步追踪同类硬验收 / DoD 连续失败，连败 ≥2 次强制升维驳回
  - **Trace 耗时瓶颈剖析与 Context 入口节流**：`TraceRecorder` / `summarizeTrace` 自动拆解 LLM 推理 / 工具执行 / 失败重试损耗三段占比并识别主瓶颈（`/usage` 直接呈现）；`output-spill` 与 `ContextPipeline` 新增 ANSI 剥离、连续重复行折叠（`×N`）、中段报错关键行提取以及 15% 上下文冗余缓冲（Slack）健康度评估（`/context` 可见）
  - **记忆与 Skill 验证准入 + 证伪衰减闭环**：`MemoryStore` / `SqliteMemoryProvider` 向后兼容惰性迁移 `confidence / verified / hit_count / fail_count` 列，新增 `recordFeedback` 正负反馈与 `consolidate()` 自动清理反复证伪脏记忆，并过滤低置信条目出默认注入；`skill-learner` 新增 `evaluateLearnReadiness` 准入阀门（支持 `/learn --force` 显式覆盖）与 `recordSkillFeedback` 原地置信度更新，`formatSkillsIndex` 自动过滤严重证伪技能
### 新增（可插拔记忆组件与用户画像系统）
- **落地 `MemoryProvider` 可替换记忆组件抽象、`McpMemoryProvider` 与跨项目用户画像 `~/.forkagent/USER.md`**（`src/memory/{types,profile-store,sqlite-provider,mcp-provider}.ts`、`src/agent/{profile-distiller,prompt}.ts`、`src/plugin/{memory-plugin,mcp-plugin}.ts`、`src/config.ts`、`src/cli/bootstrap.ts`、`forkagent.yml`、`tests/memory-profile.test.ts`）：
  - **可替换记忆后端**：抽出协议无关 `MemoryProvider` 接口，内置 `SqliteMemoryProvider`（默认零依赖）与 `McpMemoryProvider`（1:1 转发至外部 `shared-memory` 等 MCP Server 的 `memory_context` / `memory_search` / `memory_write` / `memory_forget` / `memory_maintain`），在 `forkagent.yml` 配置 `memory.provider: mcp` 即可一行切换
  - **L1 用户画像 `~/.forkagent/USER.md`**：自动静态注入 System Prompt（`<user_profile>` 块，限长 <=1800 字符保 Prompt Cache），新增 `/profile [show|add|distill|clear]` 斜杠命令
  - **L3 后台异步画像蒸馏**：`afterTurn` Hook 命中个人偏好/身份信号时异步调用小脑增量合并更新 `USER.md`（0ms 阻塞主对话），支持冲突覆盖与去重
### 新增（内置 `web_search` 与主动行动原则）
- **新增零依赖内置联网搜索工具 `web_search` 并补齐 Prompt 主动查证原则**（`src/tools/web-search.ts`、`src/tools/builtin.ts`、`prompts/{coding,research}.md`、`tests/architecture-core.test.ts`）：
  - `web_search` 支持优先读取 `FORKAGENT_SEARCH_URL`（如自建 SearXNG JSON 接口），默认零配置走 Bing / DuckDuckGo 公开搜索页解析，返回标题、URL 与摘要
  - 在 `prompts/coding.md` 与 `prompts/research.md` 补齐「主动行动、能查就不反问」原则，遇到天气、官方文档、报错方案等实时信息直接调工具查证，不再推回给用户
### 修复（回车首轮 2 秒卡顿与 Intent Gate 快路径）
- 修复 **首轮回车后无反馈静默卡顿 ~2s 且误报 `需求明确 (0ms)`**（`src/agent/intent-gate.ts`、`src/cli/repl.ts`、`tests/intent-gate.test.ts`）：
  - **0ms 本地快路径**：新增 `isClearlyAnchoredQuery`（`auto` 模式），对明确带文件名的只读查看（如 `加载一下 index.ts 看看代码块颜色`）和简短直接问答跳过小脑远程 HTTP 往返，回车零延时直达主模型；高风险与重构类输入仍走完整门禁
  - **回车 0ms 即时反馈**：真正需要调小脑做意图对齐时，立即点亮底栏 `意图对齐中` 动画并收紧超时（`4s → 2.5s`），不再出现“假死”感
  - **修复 `durationMs` 假 `0ms` Bug**：兜底/异常路径改为返回实际耗时并标记 `fallback: true`，不再误打 `需求明确，直接执行 (0ms)`
### 新增（Agent 智能体脚手架三板斧）
- **落地工具实时语法诊断、`edit` 失败智能上下文提示与历史工具输出时间衰减折叠**（`src/tools/diagnostics.ts`、`src/tools/builtin.ts`、`src/agent/context-pipeline.ts`、`src/cli/slash-handlers/session.ts`、`tests/architecture-core.test.ts`）：
  - **写后即诊（<1ms 零子进程）**：`write` / `edit` 成功后自动用 `Bun.Transpiler`（`.ts`/`.tsx`/`.js`/`.jsx`）或 `JSON.parse`（`.json`）校验语法，发现错误立即在工具返回中附带 `⚠ [语法诊断]`，让模型当场自纠
  - **`edit` 失败智能定位提示**：未命中 `oldText` 时按空白归一 + 词元重合度返回文件中最接近的上下 5 行带行号片段；多处命中时返回全部精确行号（如 `L2, L6`），大幅减少盲目重读与重试
  - **历史陈旧工具输出时间衰减折叠**：`ContextPipeline` 在重复 `read` 折叠基础上新增早期非 `read` 大工具输出（`bash` / `grep` / `glob` 等 ≥600 字符）时间衰减折叠（默认保留最近 6 条原文，磁盘 JSONL 100% 无损），并在 `/context` 直观展示瘦身统计

## [2026-12-13]
### 修复（Prompt 终端渲染契约）
- 修复 **用户要求「加载/查看代码文件」时模型误以为 `read` 工具输出对用户可见而不输出 Markdown 代码块**（`prompts/{coding,research,review}.md`）：在三套内置 Prompt 的输出规范中明确告知模型「终端 UI 会将工具返回折叠为 2 行预览，用户看不到原文，语法高亮仅作用于回复中的 Markdown 代码块」，并细化 `code_outline` 仅用于 >200 行大文件以减少小文件多余步数
### 新增（工程规范与自动门禁）
- **新增 Anti `if/else` 链规范与架构自动质量门禁**（`AGENTS.md`、`tests/code-quality.test.ts`、`src/plugin/subagent-plugin.ts`、`src/agent/{runtime,trace,loop}.ts`、`src/cli/debugger.ts`、`src/cli/slash-handlers/extensions.ts`）：
  - 在 `AGENTS.md` 固化「≥3 分支 `if / else if` 链必须改用表驱动 / 策略注册表 / 卫语句」工程约束与豁免边界
  - 重构全仓 6 处重度 `if / else if` 链（含 `subagent-plugin.ts` 11 分支参数解析、`debugger.ts` 按键映射、`extensions.ts` diff 着色及 `runtime` / `trace` / `loop` 事件分派）
  - 新增 `tests/code-quality.test.ts` 随 `bun test` 自动校验：① 严格无环分层零反向依赖；② 禁止新增 ≥3 分支 `if / else if` 链（棘轮门禁）与禁止 ≥7 分支巨型链
### 优化（入口表驱动重构）
- **重构 `src/index.ts`（735 → 45 行），彻底消除 28 分支 `if/else` 参数解析链与 16 分支 `main()` 瀑布**（`src/index.ts`、`src/cli/args.ts`、`src/cli/entry-commands.ts`、`src/cli/bootstrap.ts`、`tests/cli-args.test.ts`）：
  - `src/cli/args.ts`：声明式 `FLAG_SPECS` 规格表 + `Map` 查表解析 `parseArgs`（新增参数只需追加 1 条规格）
  - `src/cli/entry-commands.ts`：轻量只读/工具命令注册表 `EARLY_COMMANDS`（`--version` / `--init` / `--upgrade` / `--doc` / `--patterns` / `--themes` / `--prompts` / `--skills` / `--sessions` / `--models` 等）
  - `src/cli/bootstrap.ts`：统一运行时装配 `bootstrapRuntime` + 声明式运行模式分发 `MODE_RUNNERS`（`--rpc` / `--serve` / `-p` / 交互式 REPL）
### 修复（全量 TypeScript 静态扫描清雷）
- 修复 **6 处隐藏运行时隐患**（`src/cli/repl.ts`、`src/cli/turn-runner.ts`、`src/cli/interaction-cli.ts`、`src/cli/slash-handlers/config.ts`）：
  - 补回 `repl.ts` 中 `/mode ask` 审批提示漏导入的 `formatToolArgsPreview`、`type AgentPattern` 与 `/goal` 轮末漏声明的 `added`
  - 修复 `/goal` 解析 `$skill-name` 时对 `extractInlineSkillMentions` 返回数组误解构 `{ skills }` 导致带技能启动 `/goal` 崩溃的遗留 Bug
  - 修复 `/provider add|use|rm` 调用不存在的 `ctx.reloadConfig()` 导致报错的遗留 Bug（统一改为 `ctx.refreshConfigNow()`）
  - 修正 `createCliInteractionPort` 对接 `promptInteractiveChoice` 的字段名（`initialIndex` / `res.answer`）并为 `ANSI` 补齐 `bold` 代理属性
### 新增（架构底座演进）
- **落地 `AgentRuntime` + `InteractionPort` + `ContextPipeline` + `TraceRecorder` 四大核心架构底座**（`src/agent/runtime.ts`、`src/agent/interaction.ts`、`src/cli/interaction-cli.ts`、`src/agent/context-pipeline.ts`、`src/agent/trace.ts`、`src/rpc/engine.ts`、`src/cli/repl.ts`、`src/cli/turn-runner.ts`、`src/cli/slash-handlers/session.ts`、`tests/architecture-core.test.ts`）：
  - **协议无关统一内核 `AgentRuntime`**：统一封装会话状态、模型上限缓存、上下文装配、自动 Compaction、Trace 旁路落盘与单轮执行；`RpcEngine`（Web UI / JSON-RPC）已全面切换至 `AgentRuntime` 驱动，代码精简 94 行同时获得多端一致能力
  - **人在回路交互抽象 `InteractionPort`**：定义 `choose` / `confirm` / `notify` 多端契约，提供 `createHeadlessInteractionPort`（非交互降级）与 `createCliInteractionPort`（TTY 方向键卡片适配器），为 Web UI / IDE 审批与澄清卡片预留统一接口
  - **可观测上下文管线 `ContextPipeline`**：严格保持 System Prompt Cache 静态前缀，自动在内存中折叠同文件同范围/被整文件读取覆盖的陈旧重复 `read` 输出（磁盘 JSONL 100% 无损），并在 `/context detail` 与 `RpcEngine.getInfo()` 暴露 Top 文件 Token 归因
  - **轻量结构化事件 Trace 底座 `TraceRecorder`**：CLI 与 RPC 每轮自动将 `turn_start` / `step_start` / `tool_call` / `usage` / `turn_end` 旁路落盘至 `.forkagent/traces/<session>.jsonl`，并提供 `summarizeTrace` 支撑耗时/Token 剖析与回归 Eval
### 优化（架构重构与多端统一）
- **拆分 `src/cli/repl.ts` 巨石文件（3,883 → 1,858 行）并统一 CLI / `/goal` / RPC 运行时口径**（`src/agent/session-runtime.ts`、`src/cli/turn-runner.ts`、`src/cli/slash-handlers/{types,session,config,extensions,index}.ts`、`src/rpc/engine.ts`、`src/tools/output-spill.ts`、`src/session/compaction-format.ts`、`src/config/preferences.ts`、`tests/usage-window.test.ts`）：
  - **统一共享运行时内核**：新增 `src/agent/session-runtime.ts`（`resolveContextWindowInfo` / `maybeAutoCompact` / `appendTurnMessagesWithWindowTokens`），CLI 主循环、`/goal` 多轮循环与 `RpcEngine`（Web UI / JSON-RPC）共用同一套窗口实测口径与自动压缩逻辑（顺带修复 `/goal` 自动压缩漏传 `keptMessages` 与漏同步窗口、以及 `RpcEngine` 未持久化/未还原 `windowTokens` 的缺口）
  - **模块化拆解 `repl.ts`**：抽离终端执行渲染器 `src/cli/turn-runner.ts` 与按领域拆分的斜杠命令处理器 `src/cli/slash-handlers/`（`session` / `config` / `extensions`），对外导出保持 100% 兼容，并补充全域斜杠命令防漏导入回归测试（`tests/slash-handlers.test.ts`）
  - **恢复严格无环分层**：将 `spillLargeToolOutput` 下沉至 `src/tools/output-spill.ts`、`formatCompactionBoundaryMessage` 下沉至 `src/session/compaction-format.ts`（原路径保留 re-export），彻底消除 `tools/` 与 `session/` 对 `agent/` 的反向依赖
  - **消除启动首帧上限闪烁（`64k → 1000k`）**：新增 `~/.forkagent/model-context-cache.json` 本地模型 `contextWindow` 缓存，REPL / RPC 启动首帧直接命中真实上限
### 修复（追加）
- 修复 **底栏上下文用量轮末「缩水」失真与跨会话/分支/压缩窗口同步**（`src/session/tree.ts`、`src/cli/repl.ts`、`tests/usage-window.test.ts`、`docs/USER_GUIDE.md`）：
  - **执行中不再跨步累加**：`onUsageUpdate` 语义从「跨步累加 prompt+completion」改为「最近一步真实窗口占用」，修复多步 Tool Loop 底栏虚高数倍；非 TTY 下同样记录供 `/usage`、`/context` 与持久化复用
  - **SessionTree 持久化真实 `windowTokens`**：`SessionMessageNode` 向后兼容新增可选字段 `windowTokens`（落盘在每轮最后一条 `assistant` 节点），`SessionTree.getHeadWindowTokens()` 在 `-s` / `/resume` / `/checkout` / `/fork` 时直接精准还原 API 实测窗口值，旧会话自动回退本地估算（含 `toolDefinitions` Schema）
  - **补齐 `/clear`、`/compact`、自动压缩与 `/usage`、`/context` 统一口径**：`/clear`、`/compact`、自动压缩均同步清空 `lastReportedWindowTokens` 回退重算；`/usage reset` 仅清零累计计费统计不破坏窗口占用；`/usage` 与 `/context` 统一优先展示 API 实测值并附本地明细估算；同步在 `docs/USER_GUIDE.md` 补全 `/usage`、`/clear` vs `/new` vs `/compact` 选型表与 4 个典型实战示例
### 优化
- 重构 **AgentLoop 防死循环双层护栏（Loop Guard）并调整默认步数硬顶**（`src/agent/loop.ts`、`src/config.ts`、`forkagent.yml`、`src/subagent/runner.ts`、`src/agent/patterns/plan-execute.ts`、`src/agent/patterns/reflexion.ts`、`src/cli/repl.ts`、`tests/agent-loop.test.ts`、`tests/yaml.test.ts`、`docs/USER_GUIDE.md`）：
  - **两层正交护栏**：将「防死循环」与「单轮步数硬顶」解耦——内置 `doom_loop`（相同 `tool + args` 近窗重复 ≥3 次立即熔断）、`error_streak`（连续 5 步工具全报错熔断）与基于信息增益的 `no_progress`（连续 6 步既无成功写入、又无任何新的非空工具输出时自动收尾，正常多步只读调研/核对/编码绝不误杀，真卡死时 3~6 步快速止损）
  - **精准收尾提示与默认硬顶**：`AgentEvent` 的 `done` 事件新增 `stopReason` / `stopDetail`，REPL 精准展示触发原因；主会话默认 `agent.max_steps` 调整为 `50`、`coder` 子代理调整为 `30`（`researcher`/`reviewer` 保持 `10`/`8` 精确硬顶不变）

### 修复
- 修复 **AI 执行期间底栏上下文用量与进度条冻结在轮开始值**（`src/cli/repl.ts`、`tests/bottom-dock.test.ts`）：`runAgentTurn` 新增 `onUsageUpdate` 回调，每步 `usage` 事件后将真实窗口占用（`promptTokens + completionTokens`）实时回传底栏缓存，配合 100ms 自动刷新带动数值与进度条执行期间连续增长；轮末仍由本地估算校正，usage 缺失时行为不变
- 修复 **Markdown 表格单元格内反引号与转义管道符（`\|` / `` `a | b` ``）被错误拆列**（`src/cli/markdown.ts`、`src/cli/doc-server.ts`、`tests/markdown.test.ts`）：表格分列器正确跳过行内代码段并将 `\|` 还原为字面 `|`，避免含管道命令（如 `printf ... | bun run ...`）的表格错位

### 新增
- 新增 **首轮意图清晰度门禁（Intent Gate · `/gate`）**（`src/agent/intent-gate.ts`、`src/config.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`tests/intent-gate.test.ts`、`docs/USER_GUIDE.md`）：
  - **小脑三档意图分类**：会话首轮非琐碎输入自动调用小脑（4s 超时、任何失败兜底 `clear` 宁漏勿扰）判定 `clear`（直放）/ `ambiguous`（意图复述 + 1 题交互式澄清卡片，答案以「【意图对齐补充】」拼回需求）/ `vague-risky`（建议一键转入 `/grill-me` 只读逐题拷问或直接执行），并识别删除/强推/重置等高风险信号
  - **配置与运行时开关**：`forkagent.yml` 新增 `agent.intent_gate: auto | off | strict`（默认 `auto` 向后兼容）；REPL 新增 `/gate [status|on|off|strict]` 命令树与 Tab 补全，支持当前会话实时切换
- 新增 **会话上下文统一观测面板（`/context [detail]`）与 MCP 会话级按需挂载（`lazy` + `/mcp use|off`）**（`src/agent/context.ts`、`src/mcp/types.ts`、`src/config.ts`、`src/plugin/mcp-plugin.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`tests/mcp.test.ts`、`tests/compactor.test.ts`、`docs/MCP_GUIDE.md`、`docs/USER_GUIDE.md`）：
  - **统一上下文面板 `/context [detail]`**：一屏展示当前会话的 Token 预算（含 System Prompt 构成、**Tool Schema 估算 Token**、已挂载粘性 Skills 正文估算、对话消息与工具输出）、当前已挂载 Skills（带激活来源标记：`手动 /skill` / `$点名` / `小脑路由` / `/直达` 及未加载数量）、当前已挂载/未挂载 MCP 列表与各 Server 工具 Schema 占用，以及 `/mode`、`/pattern`、Hooks/Plugins 运行态；`/context detail` 进一步展开各 MCP 工具与技能路径明细
  - **MCP 按需懒加载与会话级开关**：`forkagent.yml` 的 `mcp.servers.<name>` 新增 `lazy: true` 选项（启动时不连接也不占 Tool Schema 上下文）；REPL 新增 `/mcp use <server>` 按需连接挂载与 `/mcp off [server]` 实时注销工具并关闭连接（完整接入命令树与 Tab 补全，`/new` / `/clear` / `/resume` 自动重置临时挂载的 `lazy` MCP）
- 新增 **固定贴底 DECSTBM 状态栏 Dock 与 AI 执行过程单行融合显示**（`src/cli/bottom-dock.ts`、`src/cli/status-bar.ts`、`src/cli/repl.ts`、`src/cli/prompt-input.ts`、`src/cli/choice-picker.ts`、`src/cli/session-picker.ts`、`tests/bottom-dock.test.ts`）：
  - **固定贴底 Dock**：基于零依赖 DECSTBM 滚动区（`\x1b[1;<rows-1>r`）将状态栏始终固定在终端最底行（对话流、补全菜单、交互选择卡片均在上方区域滚动，`\x1b[J` 清屏后原子同帧重绘底栏零闪烁），支持终端 Resize 自适应、极矮窗口（`<8` 行）自动退化、以及退出/中断时确定性恢复全屏滚动区
  - **AI 过程单行融合**：AI 执行期间（思考中 / 深度思考中 / 生成回复中 / 工具执行 / Pattern 阶段 / `/goal` 轮次 / 审批等待）不再使用易被首字节擦除的行内 Spinner，而是以最高优先级将 `⠋ 阶段 耗时s` 与 `Ctrl+C 中断` 提示融合渲染在固定底栏最左侧（窄屏优先保留进度与模型名，严格单行不折行）
- 新增 **模型切换默认全局持久化与 Subagent 运行期热同步（`/model` / `/fast-model`）**（`src/cli/init-wizard.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`src/subagent/runner.ts`、`tests/multi-provider.test.ts`）：
  - `/model` 与 `/fast-model` 切换后默认持久化到 `~/.forkagent/provider.yml`（跨项目与后续新建会话自动生效，并记住对应提供商的默认模型）；若当前项目 `forkagent.local.yml` 显式锁定了旧模型则自动手术式同步更新（保留注释与其他配置块）
  - 新增 `-s`/`--session`（仅本会话临时试用）与 `-l`/`--local`（仅当前项目 `forkagent.local.yml`）作用域标志；启动参数 `-m`/`--fast-model` 与环境变量仍保持最高优先级
  - `SubagentManager.updateRuntimeLLM` 实时同步主会话切换后的 `model` / `fastModel` / `client`；同时 `delegate_subagent`、`parallel_subagents` 与 `/subagent run --model` 均支持**由 AI 或用户创建子任务时按次显式指定模型**（优先级：`本次传入 model > 角色默认 > 主会话实时模型`）
- 新增 **去中心化命令注册中心与无限级递归补全/子帮助引擎（`CommandRegistry`）**（`src/command/tree.ts`、`src/cli/commands.ts`、`src/plugin/kernel.ts`、`src/plugin/subagent-plugin.ts`、`src/plugin/memory-plugin.ts`、`src/cli/repl.ts`、`tests/command-tree.test.ts`）：
  - **无限级递归补全**：底层实现 `CommandNode` 声明式命令树与 `walkCommandTree` / `resolveCommandTreeCompletions`，支持 2 级、3 级、N 级嵌套 `subcommands`、位置参数 `args`、`--flag` 选项名及 `--flag <val>` 选项值精准补全，彻底杜绝进入子命令后泄漏父级菜单（如 `/provider add ` 自动展示 `add` 专属选项，`--api ` 自动弹出 `openai|anthropic|gemini`）
  - **全命令自动子帮助**：任意内置或插件命令在任意层级后输入 `help` / `--help` / `-h`（如 `/provider add --help`、`/subagent run --help`），自动渲染该层级的用法、位置参数、子命令与选项说明
  - **去中心化二开友好**：`PluginCommandSpec` 直接继承 `CommandNode`，内置与第三方插件调用 `ctx.registerCommand(...)` 时即可自包含声明完整多级子命令树（`/subagent`、`/memory` 已完成去中心化迁移，零耦合 `src/cli/commands.ts`）
  - **开箱即用 `/` 自动弹出与智能推荐算法**（`src/command/ranker.ts`、`src/cli/prompt-input.ts`、`src/cli/commands.ts`、`src/cli/repl.ts`）：行首敲 `/`（或词边界敲 `$`/`@`）免按 Tab 即刻自动弹出菜单，融合 **Frecency（对数频次 × 72h 指数衰减 + 10 分钟热动量，持久化于 `~/.forkagent/command-stats.json`）+ 实时会话态势感知（未配模型推 `/init`、刚出 Plan 推 `/proceed`、上下文 ≥65% 推 `/compact`、有快照推 `/diff`/`/undo`、空会话推 `/resume`）+ 缩写模糊匹配（`/cfg` → `/config`、`/fm` → `/fast-model`）**
- 新增 **多模型提供商与按需加载异构协议架构（`~/.forkagent/provider.yml` + `/provider`）**（`src/llm/protocols/`、`src/llm/multi-client.ts`、`src/config.ts`、`src/cli/init-wizard.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`src/index.ts`、`tests/multi-provider.test.ts`）：
  - **配置独立分离**：模型提供商与 API Key 独立存放于 `~/.forkagent/provider.yml`（权限 `0600` 扁平 YAML，亦兼容读取 `~/.fork-agent/provider.yml` 回退），与通用配置 `config.yml`、UI 偏好 `preferences.yml` 和项目共享 `forkagent.yml` 彻底解耦，支持 `${ENV_VAR}` 环境变量引用
  - **多厂商跨协议混搭**：支持在 `providers:` 下同时配置多个厂商与协议，大脑/小脑可通过 `<provider>/<model>` 跨厂商混搭（如大脑 `anthropic/claude-sonnet-4-20250514` + 小脑本地 `ollama/qwen2.5-coder:7b`），且仅当首段命中已注册提供商名时才拆分，不误伤网关自带斜杠模型 ID（如 `auto/deepseek-v4.1-flash`）
  - **异构协议按需懒加载**：核心常驻零依赖 `openai` 协议，原生 `anthropic`（`/v1/messages` SSE + thinking + tool_use）与原生 `gemini`（`streamGenerateContent?alt=sse` + thought + functionCall）仅在实际配置并调用时动态 `import()` 懒加载；同时支持在 `~/.forkagent/protocols/<name>.ts` 放置自定义协议适配器按需热加载
  - **REPL 管理命令**：新增 `/provider`（别名 `/providers`），支持 `list`、`add`（交互向导或快捷命令）、`use <名>`、`rm <名>`、`protocols` 及完整 Tab 自动补全；`/config` 同步展示已配置提供商摘要
- 新增 **用户自定义显示称呼与跨会话全局记忆（`--init` + `/name`）**（`src/config/preferences.ts`、`src/config.ts`、`src/cli/init-wizard.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`src/session/tree.ts`、`src/rpc/engine.ts`、`src/rpc/web-ui.ts`）：
  - 支持在 `--init` / `/init` 初始化向导阶段设置提示符称呼，也支持随时通过 `/name <新称呼>`（别名 `/user` / `/whoami`，`/name reset` 恢复默认 `you`）或点击 Web UI 气泡头即时修改
  - 自动写入 `~/.forkagent/preferences.yml` 全局持久化，跨所有项目、新建/恢复的历史会话回放、`/export` Markdown 导出与 Web UI 统一生效
- 完善 **配置三层物理隔离与新用户首次启动自动引导**（`forkagent.yml`、`src/config.ts`、`src/cli/init-wizard.ts`、`src/cli/repl.ts`、`src/index.ts`）：
  - **配置物理隔离**：从仓库公共 `forkagent.yml` 移除私有网关/模型硬编码（仓库仅保留团队共享工程策略），个人模型与 API Key 严格隔离至全局 `~/.forkagent/config.yml` 或项目私有 `forkagent.local.yml`（写入自动收敛 `0600` 权限，`/config` 支持脱敏展示来源与 Key 状态）
  - **首次启动即时引导**：精准检测未配置模型或占位符 Key（`llmConfigured`），新用户启动 REPL 自动提示并一键唤起配置向导（填完网关与 Key 自动实时探测网关 `/models` 弹出上下键/鼠标模型选择卡片，保存即热生效，发消息前未配置也会自动拦截引导）
- 完成 **开源全链路就绪与功能增强包（P0 + P1）**：
  - **单文件二进制资源内嵌**（`src/embedded-assets.ts`、`src/agent/prompt.ts`、`src/cli/theme.ts`、`src/agent/skills.ts`、`src/agent/patterns/workflow.ts`、`src/cli/doc-server.ts`）：通过 Bun 原生文本内嵌打包全部内置 Prompts / Themes / Skills / Workflows / Docs，单文件二进制在任意空目录运行均可自动解包至 `~/.forkagent/runtime-assets/v<version>/` 零崩溃启动
  - **全局配置与首次向导**（`src/config.ts`、`src/cli/init-wizard.ts`、`src/index.ts`、`src/cli/repl.ts`）：补齐全局 `~/.forkagent/config.yml` 配置层，新增 `--init` 与 REPL `/init` 交互式配置向导（内置 DeepSeek / OpenRouter / OpenAI / Ollama / Magpie / 自定义网关预设，保存即热生效）
  - **安装分发入口**（`package.json`、`src/index.ts`、`scripts/install.sh`）：补齐 `bin.forkagent`、`#!/usr/bin/env bun` 与 GitHub Releases 一键安装脚本
  - **零依赖联网阅读工具 `web_fetch`**（`src/tools/web-fetch.ts`、`src/tools/builtin.ts`）：自动将 HTML 转为干净 Markdown，内置私网/回环/元数据地址与重定向防 SSRF 校验及 1.5MB 流式体积保护
  - **会话累计用量统计 `/usage`**（`src/cli/repl.ts`、`src/cli/commands.ts`）：统计当前会话累计轮次、推理步数、工具调用次数、输入/输出/总 Token、活跃耗时与窗口占用率（支持 `/usage reset`）
  - **Web UI & RPC 能力对齐**（`src/rpc/engine.ts`、`src/rpc/web-ui.ts`）：新增 `agent.patterns` / `agent.setPattern` 与 `snapshot.list` / `snapshot.diff` / `snapshot.undo` RPC 接口，网页端顶部同步支持切换 4 大执行范式、流式展示 `pattern_phase`、一键查看 `± Diff` 与 `⏪ Undo` 回滚
  - **路线图与社区文档**（`ROADMAP.md`、`CONTRIBUTING.md`）：补齐 Stage 8 里程碑与开源贡献规范
- 完善 **GitHub 开源发布与 GitHub Releases 自动升级闭环**（`src/cli/updater.ts`、`src/config.ts`、`.github/workflows/ci.yml`、`.github/workflows/release.yml`、`LICENSE`、`package.json`）：
  - `updater.ts` 自动识别 `github.com` 远端（或 `forkagent.yml` `update.github_repo` / `FORKAGENT_GITHUB_REPO`），对接 GitHub Releases API 检查 SemVer 新版并匹配本机平台产物（`forkagent-darwin-arm64/x64`、`linux-x64`、`windows-x64.exe`），独立二进制支持下载原子替换与一键 `rollback` 恢复备份
  - 新增 MIT `LICENSE`、`bun run build` 单文件编译脚本，以及 GitHub Actions CI（`ci.yml`）与打 `v*` 标签自动跨平台编译发布 Release（`release.yml`）
- 新增 **双模式自升级与回滚系统（`--upgrade` / `/upgrade` / `-v`）**（`src/cli/updater.ts`、`src/index.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`）：
  - 支持 Git 源码快进升级（`--ff-only`）与 Release API SemVer 预留模式，自动拦截脏工作区并提供 `--stash` 自动暂存恢复
  - 每次升级自动持久化上一版本指针至 `~/.forkagent/upgrade-state.json`，支持 `--upgrade rollback` / `/upgrade rollback` 一键退回旧版
  - REPL 启动按 24h 节流在后台零阻塞静默检查更新并展示横幅提示；新增 `-v` / `--version` 查看版本、Git 提交与 Bun 运行时信息
- 新增 **本地文档中心 Web 服务（`--doc` / `--docs`）**（`src/cli/doc-server.ts`、`src/index.ts`）：支持 `npm run start -- --doc` / `bun start -- --doc [port]` 一键启动零依赖本地文档浏览器（默认 `http://127.0.0.1:4322` 并自动打开系统浏览器，可加 `--no-open`），实时直读 `README.md`、`docs/*.md`、`ROADMAP.md`、`CHANGELOG.md`、`skills/*/SKILL.md` 与 `workflows/*.yml`，支持侧栏即时搜索、Markdown 表格/代码块一键复制与文内 `.md` 相对链接跳转
- 新增 **项目总览与完整使用文档**（`README.md`、`docs/USER_GUIDE.md`）：补齐根目录总入口（产品定位、核心特性、5 分钟上手、无环分层架构、CLI 速查与文档导航）与全功能使用手册（串联 `/pattern`、`/goal`、`/plan`+`/grill-me`、`/undo`+`/diff`、语义索引、树形会话、Skills 与已有 4 篇专项文档）
- 新增 **零依赖代码语义索引工具集**（`src/tools/code-index.ts`、`src/tools/builtin.ts`、`prompts/coding.md`）：
  - 内置 3 个只读并发工具：`code_outline`（AST-lite 符号大纲与精确起止行号，支持 TS/JS/Python/Go/Rust/Java）、`find_symbol`（跨仓库定义精准定位与精确优先排序）、`find_references`（跨文件区分定义/导入/调用引用，自动跳过注释与字符串并标注所在外层函数/类），带 `mtime+size` 增量缓存
- 新增 **工作区自动快照安全网与一键后悔药**（`src/agent/builtin-hooks.ts`、`src/plugin/builtin-plugins.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`src/index.ts`）：
  - 挂载内置 `workspace-snapshot` Hook，在 `write`/`edit`/`bash` 改文件前后自动惰性捕获工作区快照（Git 仓库走独立隐藏 ref 不污染 HEAD，非 Git 目录回退文件副本）
  - 新增 `/undo [N]`（一键按步回滚）、`/diff [fromId] [toId]`（彩色 unified diff 审阅）、`/snapshots [clean]`（查看/清空快照）与 `/restore <id>`（跳转还原/重做，支持 Tab 补全）
- 新增 **可插拔多范式 Agent 执行引擎（`/pattern` / `/arch`）**（`src/agent/patterns/`、`src/plugin/kernel.ts`、`src/cli/repl.ts`、`src/cli/status-bar.ts`、`src/cli/commands.ts`、`workflows/repo-check.yml`）：
  - 抽象统一 `AgentPattern` + `PatternRegistry` 接口，内置 4 大经典工作模式：`react`（默认 ReAct 循环）、`plan-execute`（Planner 拆结构化步骤 → Executor 逐项推进 → 遇错自动 Re-plan）、`reflexion`（Actor 执行 → Critic 打分批判 → 提炼反思记忆迭代优化）、`workflow`（基于零依赖 YAML 的确定性流水线，`tool`/`shell`/`gate` 节点零 LLM 幻觉直调 + 条件分支 `when` + `{{steps.<id>.output}}` 插值 + 可选 `llm` 汇总节点，内置 `workflows/repo-check.yml`）
  - 支持 `/pattern <name>` 会话级切换（底部状态栏同步显示范式徽章）、`/pattern <name> <任务>` 单次执行、Tab 自动补全（含工作流名），`SKILL.md` frontmatter 支持可选 `pattern:` 字段，且 `PluginKernel` 暴露 `ctx.registerPattern()` 供外部插件热注册自定义范式（如 ToT/Debate）
### 优化与修复
- **统一交互式选择器引擎（`SelectorEngine`）与方向键全终端兼容修复**（`src/cli/selector-engine.ts`、`src/cli/choice-picker.ts`、`src/cli/prompt-input.ts`、`src/cli/repl.ts`、`src/plugin/kernel.ts`、`src/index.ts`）：
  - 抽象零依赖 `runCommandSelector` 引擎并暴露为插件 `ctx.select(...)` API，将 `/model`、`/fast-model`、`/prompt`、`/theme`、`/mode`、`/provider use` 全部收口（统一托管序号/精确/子串参数解析、TTY 滚动+实时打字搜索卡片与非 TTY 编号清单）
  - 修复部分终端下 `choice-picker` 方向键无响应的问题：统一解析 CSI（`\x1b[A`）、SS3 应用模式（`\x1bOA`）、Kitty 协议（`\x1b[1;1A`）并忽略 `:3` 释放事件；支持 `Ctrl+P`/`Ctrl+N`、`PageUp`/`PageDown` 与鼠标滚轮滚动；先挂 `stdin` 监听再 `setRawMode`/`resume` 防首包丢失；新增 `clipByTerminalWidth` 防止中文宽字符折行破坏光标重绘
- 完善 **`AGENTS.md` 项目规范与二开/发版指南**：补齐无环分层、5 类二开扩展点（Plugin/Pattern/Workflow/Skill/MCP）、CLI 端到端冒烟门禁、GitHub Releases 标准发版流程与升级数据兼容红线
- **Chat / Session 内部命令全闭环升级**（`src/session/tree.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`src/cli/markdown.ts`）：
  - 新增 `/new [标题]`（原地开启全新独立会话并自动清理旧空会话）、`/rename <新标题>`（会话重命名）、`/sessions rm <id>`（删除废弃历史会话，禁止误删当前会话）、`/export [路径.md]`（导出当前活跃分支为纯净 Markdown）
  - `/checkout`（`/co`）与 `/fork` 补齐当前会话书签标签 + 最近节点 ID（带消息预览）二级 Tab 补全，告别肉眼抄 8 位节点 ID
  - 修复 `/resume`（`/s`）与 `/clear` 切换时未清理 `recentImages` / `copyBuffer` / `currentPlanFile` 及残留 0 节点空会话 JSONL 文件的问题
- **CLI 命令行全面收口与闭环修复**（`src/index.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`src/agent/goal-runner.ts`）：
  - 启动参数新增 `--pattern <name>`、`--patterns`、`--mode <auto|plan|ask>`，并与 `-p`（Print Mode 无头模式）打通，支持脚本/CI 一键直跑确定性工作流（如 `bun start -- --pattern workflow -p "repo-check"`）
  - 修复 `/s` 别名只做补全未接执行、`/resume` 切会话未清空上一会话 `currentPlanFile`、`/context` 上限与状态栏不一致的问题
  - `/config` 补齐当前运行态（权限模式/执行范式/调试状态/已发现工作流）；`/proceed` 新增 Plan 文件名 Tab 补全；`/goal` 新增 `show [文件前缀]` 查看详情
  - 精简 `/help` 与一级补全中的 5 对单复数冗余命令（`/model`/`/prompt`/`/skill`/`/theme`/`/plugin` 无参直接列清单，旧复数命令保留作完全兼容别名），并在切换回显中明确标注「仅本会话生效」与「全局记住」
- 升级 **`/goal` 为 `Skill + Loop` 架构**（`src/agent/skills.ts`、`src/agent/goal-runner.ts`、`src/cli/repl.ts`、`skills/feature-delivery/SKILL.md`）：`SKILL.md` frontmatter 支持声明 `verify`（默认硬验收命令）、`max_rounds` 与 `done_criteria`（完成判定清单 DoD）；输入 `/goal $skill-name <目标>` 自动继承该 Skill 的 SOP 与双层验收（先跑硬验收命令，再由小脑 `fastModel` 逐条核对 `done_criteria`，缺项自动驳回继续补齐），并内置 `feature-delivery` 示例 Goal Skill
- 新增 **`/goal`（别名 `/task`）持久自治目标循环引擎**（`src/agent/goal-runner.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`、`src/index.ts`）：支持多轮自动接力推进直到输出 `<GOAL_DONE>`、可选 `--verify "<命令>"` 硬验收门禁（不通过自动驳回并喂回报错继续修）、`--max-rounds N` 轮次上限、连续停滞保护、每轮自动 Compaction 防爆窗、`Ctrl+C` 即时安全刹车，以及 `.forkagent/goals/` 持久化台账（`done` 保留 12 小时，其余保留 3 天自动清理）
- 新增 **CLI 代码块零依赖语法高亮**（`src/cli/highlight.ts`、`src/cli/markdown.ts`）：单遍词法扫描支持 TS/JS/Python/Go/Rust/JSON/YAML/Bash/SQL/Diff 与跨行块注释，自动跟随当前 Theme 24-bit TrueColor 配色（`/copy` 仍保持纯净无 ANSI 原文）
- 新增 **交互式选择题卡片与 `ask_user` 工具**（`src/cli/choice-picker.ts`、`src/tools/ask-user.ts`、`src/cli/repl.ts`）：`/grill-me` 与 `/plan /grill-me` 逐题拷问时自动弹出主题化交互卡片，支持 **SGR 鼠标左键精准点击（DSR 光标行标定）**、**`↑`/`↓` 方向键 + `Enter`**、`A-Z`/`1-9` 快选，以及选中「✏️ 自定义输入」原地自由打字填写
- 新增 **`/grill-me` 与 `/plan /grill-me <需求>` 交互式逐题设计拷问模式**（`src/cli/repl.ts`、`src/cli/commands.ts`）：自动进入只读 Plan 模式，严格遵循「一次只问一题」纪律，根据用户每步选择动态裁剪/调整下一题与选项，全部对齐后再输出最终 Plan（无缝衔接 `/proceed` / `/plando` 一键执行）
- 新增 **Plan 完整生命周期与自动清理引擎**（`src/agent/plan-store.ts`、`src/cli/repl.ts`、`src/index.ts`、`forkagent.yml`）：
  - `/plan <任务>` 生成的方案带 YAML frontmatter 状态（`pending`/`running`/`rejected`）按 `plan-<sessionId>-<nodeId>.md` 隔离落盘
  - `/proceed`（`/plando`）执行完毕后将方案标记为 `status: done` 并**保留 12 小时（半天）**供复盘验收，超时由每小时巡检的 `unref()` 后台定时器自动清理（中途中断则恢复 `pending` 重试）；`/plan reject` 标记拒绝并切回 `auto` 模式；未理睬与已拒绝方案按保留天数（默认 3 天，可由 `session.plan_retention_days` 配置）自动清理；支持 `/plan list` 与 `/plan clean`
- 新增 **Plan → Proceed 一键闭环工作流**（`src/cli/repl.ts`、`src/cli/commands.ts`）：`/plan <任务>` 输出方案后按「会话 ID + 节点 ID」唯一落盘至 `.forkagent/plans/plan-<sessionId>-<nodeId>.md`（多终端/多方案完全隔离不互相覆盖）并展示一键决策卡片；支持 `/plan list` 查看历史方案，输入 `/proceed`（别名 `/plando` / `/go`，可指定 `<文件名>` 或附加裁剪范围与 `--ask`）自动解除只读并按本会话专属方案立即执行
- P1-3 Web UI 与 CLI 能力全面对齐（`src/rpc/engine.ts`、`src/rpc/http-server.ts`、`src/rpc/web-ui.ts`）：
  - 新增 `agent.models` / `agent.setModel` / `agent.prompts` / `agent.setPrompt` / `session.tree` / `session.fork` RPC 方法，Web UI 顶部新增模型与 Prompt 角色下拉热切换，新增 `🌳 分支树` 弹窗支持可视化查看与一键 `Checkout` / `Fork` 分叉
  - Web 端上传/粘贴的图片自动落盘至 `.forkagent/attachments/` 并通过 `GET /api/attachments/:name` 安全提供，刷新页面或切换历史会话回来图片永不丢失
- P1-2 流式 Markdown 正文零延迟输出（`src/cli/markdown.ts`）：
  - `StreamingMarkdownRenderer` 新增安全纯文本前缀即时刷出算法：普通正文段落无需等待 `\n` 即可逐 token 实时输出，遇到行内语法（`` ` ``/`*`/`[`）或块级语法自动无缝切回完整 Markdown 渲染
- P1-1 权限审批与只读 Plan 模式（`src/agent/permission.ts`、`src/cli/repl.ts`、`src/cli/status-bar.ts`）：
  - 基于 Hook 管道新增 `permission-guard`，支持 `/mode auto|plan|ask` 与 `/plan` 一键开关只读规划模式（`plan` 模式放行 `read`/`grep`/`glob` 与只读 `bash`，硬拦截写操作；`ask` 模式执行写工具前交互询问 `[y] 放行一次 / [a] 本会话自动放行 / [n] 拒绝`），状态栏实时高亮 `📋 PLAN` / `🛡 ASK`
- P0-2 LLM 容错与动态模型上下文上限（`src/llm/openai-client.ts`、`src/cli/repl.ts`）：
  - `OpenAICompatClient.streamChat` 新增指数退避自动重试（兼容 HTTP 408/429/500/502/503/504 与临时网络抖动，尊重 `Retry-After` 响应头并支持 `AbortSignal` 随时中断）与 `reasoning_effort` 参数透传
  - REPL 启动时后台零阻塞预拉取 `/models` 元数据，状态栏与自动 Compaction 阈值自动适配当前模型的真实 `contextWindow` 上限
- P0-1 强工具原语与只读工具并发执行（`src/tools/builtin.ts`、`src/tools/types.ts`、`src/agent/loop.ts`）：
  - 新增零依赖只读搜索工具 `grep`（文本/正则搜索，自动跳过二进制与 `.git`/`node_modules`）与 `glob`（基于 `Bun.Glob` 极速路径扫描）
  - 升级 `edit` 工具支持 `edits: [{ oldText, newText }]` 同文件多处原子批量替换（任一校验失败则整文件不写入）
  - `Tool` 新增 `readOnly` 标记，`runAgentLoop` 检测到单步多个只读工具调用时自动走 `Promise.all` 并发执行并按原序回报结果
- Stage 7：实现 **Headless RPC / 多端接入模式**（零第三方依赖，支持 stdio JSON-RPC 2.0 + HTTP/SSE + 内嵌 Web UI）：
  - 新增协议无关无头引擎 `RpcEngine`（`src/rpc/engine.ts`），完整暴露 `ping` / `agent.info` / `agent.prompt` / `agent.abort` / `session.list|create|get|checkout|label` / `tools.list` / `plugins.list`，复用 `runAgentLoop` 事件流与树形 `SessionTree` 持久化
  - 新增无头 stdio JSON-RPC 2.0 服务端（`src/rpc/stdio-server.ts`，`bun start -- --rpc`）：NDJSON 流式推送 `rpc.ready` 与 `agent.event` 通知，并发非阻塞支持随时 `agent.abort` 中止，供 IDE / Electron / 外部脚本直接驱动
  - 新增 HTTP/SSE + 零构建内嵌 Web UI 服务端（`src/rpc/http-server.ts`、`src/rpc/web-ui.ts`，`bun start -- --serve [port] [--token <secret>]`）：提供 `GET /`（暗夜风格两栏流式 Web Chat，含实时 Markdown 渲染、代码块一键复制、表格、折叠思考卡片、左侧历史会话切换回放，以及浏览器直接 `Cmd+V` 贴截图 / 拖拽 / 选图、缩略图预览删除与 Lightbox 放大）、`POST /api/chat`（SSE 推流 + 多模态图片）、`POST /rpc`（含 `session.switch`）、`POST /api/abort`、`GET /api/info|sessions` 与可选 Bearer Token 鉴权
  - 编写完整多端接入指南 `docs/RPC_GUIDE.md` 并新增端到端测试（`tests/rpc.test.ts`）
- Stage 6：实现 **Subagent 多代理协作系统**（原生子代理 + 外部 CLI Agent 统一适配 + `git worktree` 隔离）：
  - 新增统一子代理引擎 `SubagentManager`（`src/subagent/types.ts`、`src/subagent/runner.ts`），同时支持 `native`（基于 ForkAgent 自身 `runAgentLoop`、工具白名单与防递归保护）与 `cli`（`src/subagent/cli-backend.ts`，通过 `Bun.spawn` 安全数组传参接入 `claude` / `codex` / `gemini` / 任意自定义 CLI，支持 `{{task}}`/`stdin` 传参、`json`/`text` 解析与 `${ENV_VAR}` 注入）
  - 新增零依赖 `git worktree` 隔离管理器（`src/subagent/worktree.ts`）：写代码子代理自动创建独立分支与目录，无改动自动回收、有改动保留分支并输出 diff 摘要，支持 `/subagent worktrees` 与 `/subagent clean`
  - 以标准插件 `subagent` 挂载进 Mini-Cordis 内核（`src/plugin/subagent-plugin.ts`）：提供 `delegate_subagent`、`parallel_subagents`（支持原生与外部 CLI 混合并发扇出）、`/subagent` 命令与 `subagent` 服务 DI
  - 扩展 `forkagent.yml` 支持 `subagents:` 自定义/覆盖配置，新增完整指南 `docs/SUBAGENT_GUIDE.md` 与端到端单元测试（`tests/subagent.test.ts`）
  - 补齐 **AI 自助对接 (`manage_subagent`) 与 CLI 全生命周期管理**：支持 `scan` 扫描本机 AI CLI、`probe` 探测 `--help`、`upsert` 持久化写入项目 `.forkagent/subagents.yml` / 全局 `~/.forkagent/subagents.yml` 并热生效、`test` 连通性自检；支持 `--bg` 后台异步运行、`/subagent jobs` / `logs <runId>` / `stop <runId>`、`add`/`show`/`enable`/`disable`/`remove` 及 `/` 二级 Tab 自动补全（`src/subagent/store.ts`）
  - 强化 **Subagent 触发与交互体验**：`prompts/*.md` 写入多代理拆解准则（响应“开 N 个子任务来做”“用子任务来做”）、支持 `/subagent <角色名> <任务>` 免 `run` 快捷直达、支持句子内 `@subagent` 精准点名与 `@` 交互式 Tab 补全（单 `@` 委派、多 `@` 自动并发）
- 升级 **多行终端输入框与按项目持久化输入历史**（`src/cli/prompt-input.ts`、`src/cli/input-history.ts`、`src/cli/repl.ts`）：
  - 支持 `Shift+Enter`（开启 Kitty 键盘协议与 xterm modifyOtherKeys）、`Alt+Enter`、`Ctrl+J` 与行尾 `\`+`Enter` 插入换行而不发送，纯 `Enter` 发出整段多行内容；开启 Bracketed Paste 粘贴多行代码/日志不误提交
  - 新增按当前项目/目录独立的 JSONL 输入历史（`.forkagent/input-history.jsonl`），按「整条提交」存储并完整保留多行内容；`↑`/`↓` 在多行内自动移动，到达首行/末行时翻阅整条历史并支持回车即发出
- 新增 **Pi/OMP 风格可主题化底部状态栏**（`src/cli/status-bar.ts`、`src/cli/theme.ts`、`themes/*.yml`、`src/cli/prompt-input.ts`、`src/cli/repl.ts`）：
  - 输入框正下方常驻显示当前模型、上下文用量/最大上下文 + 8 格彩色预警进度条、零子进程极速读取的 Git 分支（兼容 worktree）、Prompt 预设、粘性技能、后台 Subagent 数、Debug 状态与当前主题名；菜单展开或提交消息时自动擦除零残留，窄终端自动裁剪防折行
  - 扩展主题 YAML 规范（`status_bg` / `status_fg` / `status_accent` 与 `icons.model` / `icons.context`），4 套内置主题全适配并兼容旧自定义主题
- 新增 **CLI 路径 Tab 自动补全** 与 **剪贴板文字/图片多模态粘贴**（`src/cli/commands.ts`、`src/cli/clipboard.ts`、`src/cli/prompt-input.ts`、`src/llm/openai-client.ts`、`src/cli/repl.ts`）：
  - 句子任意位置输入 `./`、`../`、`~/`、`src/...` 或绝对路径按 `Tab` 即可上下键补全（目录带 `📁` 优先、文件带 `📄`、图片带 `🖼` 与大小，自动跳过 `.git`/`node_modules`）
  - 支持 `Ctrl+V` / `Cmd+V`（兼容 Kitty CSI-u 协议 `\x1b[118;5u`、空 Bracketed Paste 及 macOS `PNGf`/`TIFF+sips`）粘贴截图图片与拖入本地图片，自动生成 `[🖼 #N ...]` 原子标记；粘贴超过 6 行或 400 字的长文本自动折叠为 `[📋 #N X行/Y字]` 原子标记；所有图片与折叠长文本标记均支持一次 `Backspace`/`Delete` 整块删除（删掉即同步移除附件），提交时自动无损展开保留的标记
  - 新增 **多模态附件预览、鼠标点击交互与展开编辑**（`src/cli/preview.ts`、`src/cli/prompt-input.ts`）：有附件时按需开启 SGR 鼠标点击监听（无附件时零干扰终端划词复制），左键点击 `[🖼 #N ...]` 立即弹窗看原图，点击 `[📋 #N ...]` 首次弹出实时预览面板、再点一次原地展开为可自由修改的多行原文；同步支持快捷键 `Ctrl+O`（预览）、`Ctrl+X`（展开编辑）、`Ctrl+P`（看原图）及 `/preview [编号|open]`
- 完善远期 MCP 支持（`src/mcp/types.ts`、`src/mcp/http-client.ts`、`src/plugin/mcp-plugin.ts`、`docs/MCP_GUIDE.md`）：
  - 新增零依赖 **Streamable HTTP 远程 MCP 客户端**，同时兼容 `2025-03-26` 有状态（自动维护 `Mcp-Session-Id`）与 `2026-07-28` 无状态（`stateless: true`），复用手写 `parseSSEStream` 支持 `application/json` 与 `text/event-stream` 双响应
  - 统一支持 `structuredContent` 解析、MCP `resources/list` + `resources/read`（自动注册 `mcp_<server>_read_resource` 工具）及 `headers`/`env` 的 `${ENV_VAR}` 安全环境变量展开
  - 编写完整接入与底层协议指南 `docs/MCP_GUIDE.md`，新增真实 `Bun.serve()` Streamable HTTP 端到端测试（`tests/mcp.test.ts`）
- Stage 5：以标准 Mini-Cordis 插件形态实现 **L3 跨会话长期记忆系统** 与 **零依赖手写 MCP Client（stdio JSON-RPC 2.0）**：
  - 新增 `MemoryStore`（`src/memory/store.ts`，基于 Bun 原生 `bun:sqlite`，项目/全局双库物理隔离、去重写入、关键词检索与置顶优先）与 `memory-store` 插件（`src/plugin/memory-plugin.ts`，提供 `memory` 服务 DI、`memory_write`/`memory_search`/`memory_forget` 工具、保 Prompt Cache 的首步自动注入 Hook 与 `/memory` 命令）
  - 从零手写 `StdioMcpClient`（`src/mcp/client.ts`，完整实现 `initialize` → `notifications/initialized` → `tools/list` → `tools/call` 与行缓冲拆包解析）与 `mcp-client` 插件（`src/plugin/mcp-plugin.ts`，读取 `forkagent.yml` 的 `mcp.servers`，自动以 `mcp_<server>_<tool>` 注册外部工具、提供 `/mcp` 命令并在卸载/退出时回收子进程）
  - 新增长期记忆与真实子进程 stdio MCP 端到端单元测试（`tests/memory.test.ts`、`tests/mcp.test.ts`）
- 借鉴 DSH（DeepSeek Harness / Cordis）实现 **Mini-Cordis 零依赖插件微内核**（`src/plugin/kernel.ts`、`src/plugin/builtin-plugins.ts`）：
  - 支持可逆副作用（`ctx.registerTool` / `registerHook` / `registerCommand` / `onDispose`）、`setup()` 异常原子回滚、LIFO 逆序零残留卸载与退出自动清理
  - 内置护栏收编为标准插件 `core-guardrails`，自动发现 `plugins/*.ts` / `plugins/<name>/index.ts` 与全局 `~/.forkagent/plugins/`，`forkagent.yml` 新增 `plugins.disabled`，REPL 新增 `/plugins` 与 `/plugin <on|off> <name>` 热拔插，插件命令自动接入 `/` Tab 补全与 `/help`
  - 编写完整二次开发指南 `docs/PLUGIN_DEV.md`（选型表、架构原理、5 分钟完整示例、API 速查与单测范式）并附单元测试（`tests/plugin-kernel.test.ts`）
- 实现**可插拔上下文 Hook 管道系统**（`src/agent/hooks.ts`、`src/agent/builtin-hooks.ts`）：
  - 统一 `beforeModel` / `beforeTool` / `afterTool` / `afterTurn` 4 个生命周期钩子点，内置异常隔离保护与 `defineHook()` 辅助，`/debug` 单步调试无缝统一为标准 Hook
  - 内置 3 个开箱即用上下文 Hook：`bash-guard`（拦截 `rm -rf /`、`git push --force` 等高危命令）、`secret-redactor`（自动脱敏 `sk-`/`ghp_`/`AKIA`/`.env` 密钥）、`tool-output-spiller`（统一保护所有工具的超大输出落盘）
  - 支持 `hooks/*.ts`（及全局 `~/.forkagent/hooks/*.ts`）零编译自动发现，`forkagent.yml` 新增 `hooks.disabled` 开关，REPL 新增 `/hooks` 命令一览状态（`tests/hooks.test.ts`）
- 新增**单步上下文调试模式**（`--debug` / `/debug [on|off]`）：为 `runAgentLoop` 增加零开销调试钩子（`beforeStep` / `beforeTool` / `afterTool`），在每步发给 LLM 前、工具执行前、工具返回后自动暂停，展示 `[NEW]` 新增消息与 Token 预算快照，支持单键 `Enter` 下一步、`m` 展开完整上下文/工具输出、`s` 放行本轮、`q` 中止（`src/cli/debugger.ts`、`src/agent/loop.ts`、`src/cli/repl.ts`、`tests/debugger.test.ts`）
- Stage 4：实现上下文工程与无损自动 Compaction 摘要压缩：
  - 新增中英文混合 Token 预算分析器与大工具输出自动落盘截断 `.forkagent/tool-outputs/`（`src/agent/context.ts`、`src/tools/builtin.ts`）
  - 新增小脑压缩引擎 `compactHistoryWithFastModel` 与安全切分算法 `splitForCompaction`（绝不劈断 `assistant(toolCalls) + tool` 工具调用组）（`src/agent/compactor.ts`）
  - `SessionTree` 新增 append-only 无损 `compaction` 节点：压缩不删历史，随时可 `/tree` + `/checkout` 回到压缩前完整上下文（`src/session/tree.ts`）
  - `forkagent.yml` 新增 `context.max_tokens` / `compact_threshold` / `keep_recent_messages`，REPL 新增 `/context` 预算进度条与 `/compact [重点]` 手动压缩及超阈值自动压缩（`src/config.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`）
- 新增全局用户偏好持久化 `~/.forkagent/preferences.yml`（`src/config/preferences.ts`）：在 REPL 执行 `/theme` 切换主题后自动全局记住，下次在任意项目启动直接沿用（`src/config.ts`、`src/cli/repl.ts`、`tests/theme.test.ts`）
- 实现可插拔终端配色与图标主题系统（`src/cli/theme.ts`、`themes/*.yml`）：支持 24-bit TrueColor（`#RRGGBB`）与自定义 icons，内置 `tokyo-night`（默认）、`catppuccin`、`dracula`、`minimal` 4 套主题，支持三层自动发现（内置 / `~/.forkagent/themes/` / 项目 `themes/`）；`forkagent.yml` 新增 `ui.theme`，CLI 新增 `--themes` / `--theme`，REPL 新增 `/themes`（带色板预览）与 `/theme <Tab>` 热切换，升级圆角卡片启动横幅（`tests/theme.test.ts`）
- 实现零依赖流式终端 Markdown 渲染器与代码块/表格一键复制（`src/cli/markdown.ts`、`src/cli/repl.ts`、`src/cli/commands.ts`）：边流式输出边渲染标题/粗体/行内代码/列表/引用；代码块带 `📋` icon、语言标签、行号与边框；表格带 `📊` icon 与中英文宽字符对齐的 Unicode 框线；自动编号缓存至 `CopyBuffer`，支持 `/copy [编号]`（含 `Tab` 上下键选择）一键写入系统剪贴板（`tests/markdown.test.ts`）
- 完善会话退出与恢复体验：`Ctrl+C` 优雅中断流式生成或退出并输出本次 `sessionId` 及恢复命令（空会话自动清理）；新增 `-s` / `--session` 参数（不带 ID 弹出交互式 `↑`/`↓` + `Enter` 会话选择器，带 ID 直接接上）、REPL `/resume <Tab>` 动态补全、`--completions zsh` 终端补全脚本，以及默认 3 天自动过期清理（`session.retention_days: 3`）（`src/session/tree.ts`、`src/cli/session-picker.ts`、`src/cli/repl.ts`、`src/index.ts`）
- 支持句子任意位置 `$xxx` 按 `Tab` 弹出技能补全菜单（带 `desc` 说明，选完继续写句子），同时将全部 Skills 注册进 `/` 一级菜单支持 `/技能名 [任务]` 选中 `Enter` 一步直达立刻执行（`src/cli/commands.ts`、`src/cli/repl.ts`、`tests/commands.test.ts`）
- 升级终端输入器为交互式弹窗补全菜单（`src/cli/prompt-input.ts`、`src/cli/repl.ts`）：按 `Tab` 在输入行下方渲染带 `desc` 说明的高亮候选列表，支持 `↑`/`↓` 循环选中、`Enter` 确认（无参命令或二级参数选完直接执行，带参命令自动展开下一级候选）、`Esc` 关闭、实时输入过滤与历史翻阅（`tests/prompt-input.test.ts`）
- 新增斜杠命令统一注册表与 Tab 自动补全引擎（`src/cli/commands.ts`、`src/cli/repl.ts`）：支持一级 `/xxx` 命令补全与二级参数动态补全（`/prompt`、`/skill`、`/learn -u`、`/model`、`/checkout`），多候选时自动展示带 `desc` 介绍的对齐清单，并统一驱动 `/help` 分组文档（`tests/commands.test.ts`）
- 增强旧 Skill 增量更新能力：支持 `/learn -u <name> [说明]` 定向原位修订旧技能并输出 `change_summary`、自动感知当前激活的粘性技能优先增量更新而非重复造轮子，同时更新 `skills/skill-creator/SKILL.md` 规范 `read -> edit` 修订流程（`src/agent/skill-learner.ts`、`src/cli/repl.ts`、`tests/skill-learner.test.ts`）
- 实现 **Skills 实战学习进化机制**：新增小脑提炼与增量融合引擎 `learnSkillFromSession`（`src/agent/skill-learner.ts`）、REPL `/learn [-g] [主题]` 一键沉淀命令、内置元技能 `skills/skill-creator/SKILL.md`，以及复杂多步排查后的轻量提醒（`src/cli/repl.ts`、`tests/skill-learner.test.ts`）
- 补齐生产级 Skills 5 项能力：多轮粘性技能（`/skill off` 卸载 + 小脑路由附带最近对话摘要）、附带资源目录（`scripts/`、`references/`、`assets/`）与 `skill_dir` 注入、对话内 `$skill-name` 行内 0ms 快捷挂载、单技能正文超长截断与 `allowed_tools` 约束提示、`forkagent.yml` 的 `skills.disabled` 屏蔽列表（`src/agent/skills.ts`、`src/agent/skill-router.ts`、`src/config.ts`、`src/cli/repl.ts`、`src/index.ts`）
- 实现 **小脑两阶段技能路由器（Skill Router）**（`src/agent/skill-router.ts`）：支持本地中英文关键词粗筛 Top-K + 小脑 `fastModel` 精准挑出 0~3 个匹配技能，并在当前轮次 `user` 消息前动态装配正文（不改 `messages[0]`，100% 保护 Prompt Cache）；`forkagent.yml` 新增 `skills.router`（`auto`/`always`/`off`）、`router_threshold`、`max_selected`，REPL 新增 `/skill <name>` 手动挂载命令（`tests/skill-router.test.ts`）
- 实现 **Skills 渐进式披露系统**（`src/agent/skills.ts`）：复用手写 YAML 解析器解析 `SKILL.md` Frontmatter，三层自动发现（内置 / `~/.forkagent/skills/` / 项目 `skills/`），仅将轻量索引注入 System Prompt、任务命中时由模型按需 `read` 正文；内置示例技能 `skills/git-commit-review/SKILL.md`，新增 `--skills` / `/skills` 命令与热更新支持（`tests/skills.test.ts`）
- 支持 `AGENTS.md` / `AGENTS.MD` 分层自动发现与注入（全局 `~/.forkagent/AGENTS.md` → 仓库根 → 当前子目录，遇到 `.git` 边界停止），并纳入文件指纹实现保存即自动热更新，同时为本项目新增根目录 `AGENTS.md`（`src/agent/agents-md.ts`、`src/config.ts`、`prompts/*.md`）
- 支持多套 Markdown System Prompt 预设（`prompts/coding.md`、`prompts/research.md`、`prompts/review.md`，目录内新建任意 `<name>.md` 自动发现），CLI 新增 `--prompts` / `--prompt <name>`，REPL 新增 `/prompts` / `/prompt <name|序号>` 热切换（`src/agent/prompt.ts`、`src/config.ts`、`src/cli/repl.ts`、`src/index.ts`、`forkagent.yml`）
- Stage 3：实现树形 JSONL 会话持久化引擎 `SessionTree`（`src/session/tree.ts`），支持 append-only 落盘、`id + parentId` 分支树、短 ID 前缀/标签定位、`fork` 分叉、`checkout` 切分支与 ASCII 树形可视化
- Stage 3：小脑模型正式上岗，实现 `generateShortTitle`（`src/session/namer.ts`），首轮对话后后台异步为会话生成简短中文标题
- Stage 3：CLI/REPL 全面接入树形会话，新增 `--sessions`、`--resume [id]` 及 `/tree`、`/fork`、`/checkout`、`/label`、`/sessions`、`/resume` 命令（`src/cli/repl.ts`、`src/index.ts`）
- 新增树形会话分叉与持久化单元测试（`tests/session-tree.test.ts`）

### 修复
- 优化 `/debug` 单步调试按键与回显：放行本轮由易与 step 混淆的 `s` 改为标准调试键 `c`（Continue），所有按键即时回显动作（`→ 下一步` / `→ 放行本轮剩余断点`），并在 `beforeTool` 前重置 ANSI 避免 `[思考]` 暗色残留；移除 `package.json` 中会触发联网下载的 `bunx tsc` 脚本（`src/cli/debugger.ts`、`src/cli/repl.ts`、`package.json`）

### 修复
- 修复 `/plan` 与 `maxSteps` 实战暴露的 4 项问题（`src/agent/loop.ts`、`src/tools/builtin.ts`、`src/agent/permission.ts`、`src/cli/repl.ts`）：
  - `runAgentLoop` 触达 `maxSteps` 上限时不再直接空手退出，而是自动追加 1 步无工具收敛总结，确保始终输出完整结论或实施计划
  - 修复 `grep` 传入单个文件路径时抛出 `ENOTDIR` 错误，现同时支持单文件与目录搜索；`bash` 工具新增 `AbortSignal` 监听支持 `Ctrl+C` 即时强杀子进程
  - 收紧 `isReadOnlyBashCommand` 禁止单管道 `|`（防范 `ls | tee` 绕过 Plan 只读限制），并在 `/plan <任务>` 中加入 3~5 步快速调研收敛纪律
- 修复 `/plan <任务>` 只切换了模式而吞掉后续任务文本的问题：现在支持 `/plan <任务>` 一步直达（自动开启只读 Plan 模式并立即将 `<任务>` 发给 AI 执行只读调研规划），`/plan` / `/plan on|off` 仍作为纯开关使用（`src/cli/repl.ts`、`src/cli/commands.ts`）
- 修复 `/subagent` 插件命令字段名误写为 `handler`/`description` 导致执行报错 `pluginCmd.execute is not a function`，统一对齐 `PluginCommandSpec`（`desc` / `takesArgs: true` / `execute`）并补齐执行回归测试（`src/plugin/subagent-plugin.ts`、`tests/subagent.test.ts`）

### 优化
- 优化首字响应体感与工具 Schema 体积（`src/cli/repl.ts`、`src/plugin/subagent-plugin.ts`）：
  - TTY 模式下等待模型响应时新增实时动态 Spinner（`⠋ 思考中... 0.4s`），首字节到达瞬间无缝擦除；底部元信息新增 `ttft` 与 `total` 耗时统计
  - 精简 `delegate_subagent` / `parallel_subagents` / `manage_subagent` 工具 JSON Schema 描述，显著降低每轮常驻输入 Token 开销
  - 升级终端按键解析为完整 Kitty CSI-u / xterm modifyOtherKeys 位掩码解析器（`parseTerminalKey`，自动剥离 CapsLock/NumLock 锁定位、忽略 key release `:3` 事件），全面兼容 `Cmd+V` / `Ctrl+V` / `Shift+Enter` 各类变体，底部状态栏同步提示 `Ctrl+V 贴图`
- 升级 Mini-Cordis 插件内核 4 项生产级能力（`src/plugin/kernel.ts`、`src/config.ts`、`src/cli/repl.ts`、`docs/PLUGIN_DEV.md`、`tests/plugin-kernel.test.ts`）：
  - 插件间服务共享（`ctx.provide` / `ctx.getService`）+ `requires` 拓扑排序挂载与级联卸载
  - 插件专属配置透传（`forkagent.yml` 中 `plugins.<name>:` 自动注入 `ctx.config`）
  - 绕过 Bun ESM 缓存的磁盘代码真热重载（`/plugin reload <name>`）
  - Tool / Hook / Command / Service 命名冲突检测与归属权保护
- 为 `OpenAICompatClient` 的 HTTP 请求显式设置可配置的客户端标识 `llm.client_name`（默认 `ForkAgent`，自动同步至 `User-Agent` 与 `X-Title`），避免在 Magpie 等网关中被识别为 `bun`（`src/llm/openai-client.ts`、`src/config.ts`、`forkagent.yml`）
- 通过 `-s` 或 `/resume` 进入历史会话时，自动在终端回放当前分支的历史对话内容（含 `you>`、`bot>` 及折叠的工具调用记录），直观接上上次进度（`src/cli/repl.ts`）
- 将 System Prompt 迁移至独立 Markdown 模板 `prompts/system.md`，手写零依赖模板渲染器（支持 `{{var}}` 与 `{{#if}}`），并纳入文件指纹实现保存即自动热更新（`src/agent/prompt.ts`、`src/config.ts`、`forkagent.yml`）
- 移除手动 `/refresh` 命令，改为基于文件指纹（`mtimeMs + size`）的无感自动热更新：改完 `forkagent.yml` 保存后下一次对话自动生效，不打断终端输入且兼容编辑器原子保存（`src/config.ts`、`src/cli/repl.ts`）

### 新增
- REPL 新增 `/refresh`（兼容 `/reload`）配置热重载命令：无需重启即可重新解析 `forkagent.yml`，同步更新模型、网关客户端、最大步数与当前会话的 `system_prompt` 并展示变更项（`src/cli/repl.ts`、`src/index.ts`）
- 从零手写零依赖 YAML 子集解析器（`src/config/yaml.ts`），支持缩进嵌套对象、块级/行内列表、`|`/`>` 多行文本块、注释与带行号语法报错，并附单元测试（`tests/yaml.test.ts`）
- 迁移至 `forkagent.yml`（及忽略提交的 `forkagent.local.yml`）配置体系，支持 `-c/--config` 参数与 REPL `/config` 查看生效配置（`src/config.ts`、`src/cli/repl.ts`、`src/index.ts`）
- 拆分结构化 System Prompt 组装模块（`src/agent/prompt.ts`）：采用静态前缀（保 Prompt Cache）+ 动态环境尾部，补全正反成对工具边界约束，抑制同会话重复调工具
- 引入大脑/小脑双模型配置（`model` + `fastModel`）与小脑补全封装 `completeText`（`src/llm/complete.ts`、`src/config.ts`），CLI/REPL 新增 `--fast-model` 与 `/fast-model` 命令
- 新增 System Prompt 单元测试（`tests/prompt.test.ts`）

## [2026-12-12]
### 新增
- 默认适配本地 Magpie 网关（`http://127.0.0.1:3425/v1`，默认模型 `auto/deepseek-v4.1-flash`），新增 `--models` CLI 参数与 REPL `/models` 动态模型发现及序号切换（`src/config.ts`、`src/llm/openai-client.ts`、`src/cli/repl.ts`、`src/index.ts`）
- Stage 2：扩展 OpenAI 协议层支持 `tools` 入参与 `tool_call_delta` 流式解析（`src/llm/types.ts`、`src/llm/openai-client.ts`）
- Stage 2：实现 `ToolRegistry` 与 Pi 经典 4 工具 `read` / `write` / `edit` / `bash`（`src/tools/types.ts`、`src/tools/builtin.ts`）
- Stage 2：实现事件驱动 ReAct 引擎 `runAgentLoop`（`src/agent/loop.ts`），支持分片 `tool_calls` 拼装与最大步数保护
- Stage 2：CLI REPL 与 `-p` 模式接入 `runAgentLoop`，新增 `/tools` 命令与工具执行折叠预览（`src/cli/repl.ts`、`src/index.ts`）
- 新增内置工具与 AgentLoop 完整闭环单元测试（`tests/tools.test.ts`、`tests/agent-loop.test.ts`）
- 初始化 ForkAgent（Bun + TypeScript）工程结构与 7 阶段学习路线图 `ROADMAP.md`
- Stage 1：实现零 SDK 依赖的 OpenAI 兼容协议流式客户端（`src/llm/sse.ts`、`src/llm/openai-client.ts`、`src/llm/types.ts`）
- Stage 1：实现终端交互式 REPL 与 `-p` 单次执行模式（`src/cli/repl.ts`、`src/index.ts`），支持 `/help`、`/clear`、`/model`、`/history`、`/exit`
- 添加手写 SSE 解析器的单元测试（`tests/sse.test.ts`），覆盖拆包与多字节 UTF-8 边界
