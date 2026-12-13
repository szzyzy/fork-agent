# Changelog

## [2026-12-13]
### 新增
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
