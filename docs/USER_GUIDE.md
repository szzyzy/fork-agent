# ForkAgent 完整使用手册

本手册覆盖 ForkAgent 的日常工作流、核心命令与进阶配置。插件二开、MCP、Subagent 与 RPC 专题请参考同目录下的专项指南。

---

## 0. 小白 30 秒上手与 5W2H 选型指南

功能很多，但**你不需要背命令**。记住下面 5 句话就能用好 95% 的场景：

1. **问问题 / 改几行小代码** → 直接打字说话（默认 `react` 自动处理，什么命令都不用敲）。
2. **需求没想清楚 / 怕 AI 乱改代码** → 先 `/grill-me` 聊清需求，再 `/plan` 出方案，看完满意再 `/proceed`。
3. **固定可复现流程（提交前检查 / PR 审查 / 发版自检 / 并行调研+改码+验证）** → `/pattern workflow <名称>`（或直接说触发词如“提交前检查 / PR 审查”，AI 会按需自动调用）。
4. **大任务要 AI 自己写完 → 跑测试 → 修错直到全绿** → `/goal <目标> --verify "bun test"`。
5. **改坏了别慌** → `/undo` 撤回文件，或 `/rewind` 连对话带代码一起时光倒流。

### 完整 5W2H 选型全景表

| What（能力） | Why（解决什么痛点） | When（什么时候用 / 什么时候别用） | Who（谁触发） | Where（适用场景） | How（最简用法） | How much（成本与耗时） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **直接对话（默认 `react`）** | 零门槛快进快出，日常效率最高 | **用**：问答、查代码、修小 Bug、单文件改动<br>**别用**：需要反复试错跑测试的大需求 | 人直接说话 | REPL / `-p` / Web UI / RPC | 直接输入需求即可 | **低**（1–5 步，纯问答自动走极速小脑） |
| **`/grill-me` → `/plan` → `/proceed`** | 防止需求模糊时 AI 盲目改烂代码 | **用**：重构、架构设计、不确定边界的功能<br>**别用**：已经非常明确的简单小修改 | 人主动发起（`/guard` 会自动拦截讨论期越权写） | REPL / Web UI | `/grill-me 重构登录` → `/proceed --ask` | **低–中**（先只读对齐，零误改风险） |
| **`/pattern plan-execute`** | 复杂单轮任务先列清单再稳步推进，遇错自动重规划 | **用**：跨 3–6 个文件、步骤清晰但不想分多次催的改动<br>**别用**：一句话就能解决的小问题 | 人切换或单次调用 | REPL / `-p` | `/pattern plan-execute 拆出独立配置模块` | **中**（共享上下文复用缓存，减少重复读） |
| **`/pattern reflexion`** | Actor 写完由小脑 Critic 挑刺打分、反复打磨质量 | **用**：高质量代码实现、复杂文档/方案评审<br>**别用**：简单查询或纯命令执行 | 人切换或单次调用 | REPL / `-p` | `/pattern reflexion 优化错误提示文案` | **中–高**（2–3 轮自我迭代） |
| **`/pattern workflow`（Graph 状态机）** | 固定流程零幻觉可复现；支持并行隔离改码、纯代码归并、预算感知回环与检查点续跑/分叉 | **用**：仓库自检、PR 审查、发版前检查、CI 排障、并行调研+编码+验证、需要人工审批断点<br>**别用**：一次性闲聊或随手改一行代码 | **人或 AI 自动**（说触发词或挂起检查点时 AI 自动调用 `run_workflow`） | REPL / `-p` / CI / Web UI / RPC | `/pattern workflow repo-check` 或 `/pattern workflow graph-delivery <目标>` | **极低–中**（纯 tool/shell 节点 **0 Token**；Graph 含 `usd_limit` 预算硬顶） |
| **`/goal`（自治目标 + Spec）** | 无人值守多轮“写码→硬验收→防作弊→同错回滚”直到达标 | **用**：有明确测试/验收命令的复杂功能、按 Spec 契约交付、需要禁改红线<br>**别用**：没有验收标准的开放闲聊 | **人或 AI 自动**（提供 Spec 或明确要求多轮验收时 AI 调 `run_goal`） | REPL / `--goal` / CI | `/goal 补齐单测 --verify "bun test"` 或 `/goal --spec specs/a.md` | **高**（多轮迭代，受 `max_rounds` 与日预算熔断保护） |
| **`Subagent`（`@researcher` 等）** | 把大范围调研/审查隔离到独立上下文，不撑爆主对话窗口 | **用**：跨模块调研、并行查代码、隔离分支试写<br>**别用**：读 1–2 个已知文件 | **人（`@角色`）或 AI 自动**（调 `delegate_subagent`） | REPL / `-p` / Web UI / RPC | `@researcher 梳理鉴权链路` | **中**（只读角色默认走小脑，费用统一入账） |
| **`/undo` · `/rewind` · `/fork`** | 改坏秒撤回、换思路不污染主线 | **用**：代码改坏、想退回上一节点、想对比两种方案<br>**别用**：无副作用的纯问答 | 人按需触发（`/goal` 同错也会自动回滚） | REPL / Web UI | `/undo` · `/rewind <节点>` · `/fork` | **0 Token**（毫秒级本地磁盘/树形会话操作） |

### 小白最常纠结的 3 组二选一

- **`/pattern workflow` vs `/goal`**：流程步骤**固定、要可复现或中途人工审批/续跑** → 选 `workflow`；步骤**不固定、靠不断试错直到测试全绿** → 选 `/goal`。
- **`/plan + /proceed` vs `/pattern plan-execute`**：想**先看方案亲自批准再动代码** → 选 `/plan`；信任 AI **自己拆步骤当轮一口气做完** → 选 `plan-execute`。
- **`/undo` vs `/rewind` vs `/fork`**：**只撤回文件改动** → `/undo`；**文件和聊天记录一起倒流** → `/rewind`；**保留当前进度另开一条实验分支** → `/fork`。

---

## 1. 终端交互与快捷键

- **多行输入**：`Shift+Enter` / `Alt+Enter` / `Ctrl+J` 换行，`Enter` 发送；支持跨行 `↑/↓` 移动光标与按项目目录持久化的整条历史回溯（`~/.forkagent/projects/<id>/input-history.jsonl`）。
- **智能补全**：
  - 行首输入 `/` 按 `Tab`：补全全部内置/插件命令与 `/技能名`，支持 `↑/↓ + Enter` 选中并展示中文说明。
  - 句子任意位置输入 `$`：补全 Skills；输入 `@`：点名 Subagent；输入 `./` 或 `src/`：补全本地路径。
- **粘贴图片与长文本**：
  - `Ctrl+V`（macOS 支持 Kitty 协议下的 `Cmd+V`）或直接拖入图片路径，自动转为原子令牌 `[🖼 #1]`；
  - 粘贴超过 6 行或 400 字的文本自动折叠为 `[📋 #1]`，退格可原子删除；
  - `Ctrl+O` 预览最近图片/展开粘贴文本、`Ctrl+X` 外部编辑器修改粘贴文本、`/preview [编号|open]` 终端内联预览（Kitty/iTerm2）或系统看图器打开。
- **代码高亮与复制**：输出自动流式渲染 Markdown 并按当前主题语法高亮，输入 `/copy [编号]` 一键复制最近代码块或表格原文到剪贴板。
- **主题与自定义称呼全局持久化**：
  - `/theme` 列出主题，`/theme catppuccin` 热切换配色；若因自定义主题异常导致终端显示错乱，可用 `npm run start -- --notheme`（或 `--no-theme`）以无皮肤纯文本安全模式启动，进入后再用 `/theme` 重选恢复；
  - `/name <新称呼>`（别名 `/user` / `/whoami`，或在 `--init` 向导中设置）修改聊天提示符 `❯ you>` 中的称呼（支持中英文昵称，`/name reset` 恢复默认 `you`），自动写入 `~/.forkagent/preferences.yml`，跨所有项目、历史回放、Markdown 导出与 Web UI 会话永久生效。

---

## 2. 多范式执行引擎（`/pattern`）

ForkAgent 将**思考与执行拓扑**抽象为可插拔的 `AgentPattern`，与安全模式（`/mode`）、角色预设（`/prompt`）正交解耦：

| 命令 | 作用 |
| :--- | :--- |
| `/pattern`（别名 `/arch`） | 列出全部已注册范式与已发现的确定性工作流 |
| `/pattern <name>` | 持久切换当前会话默认范式（仅本会话生效，状态栏同步显示徽章） |
| `/pattern <name> <任务>` | 单次以指定范式运行任务，不改变会话默认范式 |

### 内置 4 大范式
1. **`react`（默认）**：事件驱动 `Reason → Wave-Barrier Parallel Tools → Observe` 循环，连续只读工具（含经校验的只读 `bash`）自动按有界并发波次提速，写工具严格独占屏障保序，适合日常问答与高效改码。
2. **`plan-execute`**：Planner 结合前序多轮对话背景拆解结构化步骤清单 → Executor 在**共享递增消息链**上逐项推进（自动复用前序步骤已 `read` 的源码与 Prompt Cache 前缀，零重复读文件）→ 遇阻时携带真实失败工具与报错证据触发 Re-planner 动态修订剩余步骤。
3. **`reflexion`**：Actor 产出方案与代码 → Critic（小脑）结合**客观工具执行证据**（实际修改文件、验证命令与未消除报错）按 1~10 打分挑刺 → 未达阈值时：若已发生磁盘写入则保持工具状态连续增量修复（防“磁盘已改、上下文失忆”），纯文本/只读任务则携带反思记忆干净重写。支持参数：
   ```text
   /pattern reflexion --max-iters 3 --threshold 8 重构错误处理与边界校验
   ```
4. **`workflow`（Graph 状态机与确定性编排引擎）**：底层由零依赖 `src/agent/graph/` 状态机驱动，**100% 向后兼容旧版线性 `steps[]` YAML**，并原生支持新版 Graph 拓扑（`State / Node / Edge / Router / Reducer / Checkpoint`）：
   - **8 类一等节点**：`tool` / `shell` / `gate` / `fn`（纯代码归并去重）/ `llm`（单次调用）/ `loop`（节点内运行局部 `runAgentLoop` 或内置 `researcher`/`coder`/`reviewer` 角色）/ `verify`（复用 `goal-verifier` 测试与防作弊扫描）/ `human`（跨 CLI/RPC/Headless 人工介入）；
   - **真依赖并发与写能力隔离**：按 `edges` / `depends_on` 自动分波次（Wave）并发派发；并行波次中的写节点自动启用 `git worktree` 隔离防脏读与竞态，`Reducer` 自动 `git apply --3way` 合并回主工作区并回收临时分支（冲突时写入 `state.errors` 交由 Router 路由），只读节点共享零开销基准视图；
   - **预算感知路由与受控环回**：`edges` 支持条件求值（`&&`/`||`/比较运算符）、`else: true` 兜底边与 `kind: feedback` 失败环回边（自动受 `max_visits`、步数与真实 USD 费用门控，环回时 BFS 精确复位下游状态）；
   - **Checkpoint 持久化、时间旅行与跨状态自动触发**：每波次自动追加落盘至 `~/.forkagent/projects/<id>/graphs/<runId>.jsonl`（写节点同步绑定 `SnapshotManager` 磁盘快照），REPL 中 `human` 节点当场弹窗决策、Headless 自动暂停落盘；工作流 YAML 支持声明式 `triggers`（命中或存在 `paused_for_human` 挂起检查点时，`routed-turn` 自动防快车道误杀，`beforeModel` 挂尾 `<pending_workflow_checkpoint>` 唤醒 AI 自动续跑）；内置 `loop-tools` 注册 `run_workflow` 工具并通过单一事实源决策矩阵让 AI 在 REPL / `-p` / RPC / `/goal`（分级放行只读工作流）按需自主调用。

### 编写自定义工作流（线性 `steps[]` 或 Graph `nodes/edges`）
在项目 `.forkagent/workflows/<名称>.yml` 新建文件即自动发现（线性示例见 `workflows/repo-check.yml`，完整生产 Graph 拓扑见 `workflows/graph-delivery.yml`）：

```yaml
name: repo-check
description: 确定性仓库健康自检流水线
steps:
  - id: git_status
    type: shell
    command: git status --short
  - id: test_suite
    type: shell
    command: bun test
    continue_on_error: true
  - id: src_files
    type: tool
    tool: glob
    args:
      pattern: "src/**/*.ts"
  - id: summary
    type: llm
    model: fast
    when: "{{steps.test_suite.ok}} == true"
    prompt: |
      基于检查结果输出 3 行中文摘要：
      {{steps.git_status.output}}
```

常用命令：
- 交互式运行：`/pattern workflow repo-check 提交前检查` 或 `/pattern workflow graph-delivery 实现新功能`
- 无头/CI 运行：`bun start -- --pattern workflow -p "repo-check"`
- 查看历史运行与检查点时间线：`/pattern workflow runs` · `/pattern workflow inspect <runId>`
- 断点续跑 / HITL 人工决策恢复：`/pattern workflow resume <runId> --choice "发布" --note "已确认"`
- 从任意历史检查点分叉重跑（可选回溯磁盘快照）：`/pattern workflow fork <runId> <checkpointId> --restore-snapshot`

---

## 3. 规划、设计拷问、权限引擎与防越权护栏（`/mode` · `/guard` · `/permissions` · `/plan` · `/grill-me` · `/proceed`）

### 3.1 三种权限模式（`/mode`）

- `/mode auto`（默认）：自动执行工具，但仍受 `bash-guard` 高危黑名单与 `permissions.deny` 规则保护。
- `/mode plan`（只读规划）：放行 `read` / `grep` / `glob` / 语义索引与只读 `bash`（自动拦截换行多命令、重定向、管道、`find -delete/-exec` 与 `git branch -D`），硬拦截写操作。
- `/mode ask`（逐次审批）：每次执行写操作前展示内联彩色 Diff 或参数预览，由用户按键判定。

### 3.2 声明式权限引擎（`PermissionEngine` · `/permissions`）

ForkAgent 内置预编译分桶权限引擎（按工具名 `Map` 分桶，热路径零正则编译），统一覆盖 **REPL、Headless `-p`、Web UI / JSON-RPC（`--serve` / `--rpc`）与 `@file` 预装载** 四端：

#### 规则语法、路径归一化与派生读工具联防
- 支持 `工具名`（如 `write`、`edit`）或 `工具名(glob模式)`（如 `bash(bun test*)`、`write(docs/*)`、`read(.env*)`、`*(.env*)`）。
- **目录自动识别**：规则以 `/` 结尾（如 `write(docs/)`）自动等价于 `write(docs/*)`，匹配该目录下所有文件与子目录。
- **项目路径边界与多路径联防**：全部路径类工具（`write`/`edit`/`read`/`batch_read`/`glob`/`grep`/`code_outline`/`find_symbol`/`find_references`/`lsp_*`）自动识别路径与当前项目根目录的关系（`inside_project` / `outside_project`），并将项目内的绝对路径或 `./` 前缀归一化为 POSIX 相对路径；`batch_read` 逐项校验全部文件，且 **`read(...)` 的 `deny` / `override` / `allow` 规则自动等效覆盖 `batch_read`、`code_outline`、`grep(path=...)`、`lsp_*` 等派生读工具**，彻底封堵换工具或绝对路径绕过。

#### 判定优先级（从高到低）
1. **本会话人工范围覆盖（`user_override`）**：拦截弹窗中按 `p` 键临时放宽的目录/范围（最高优先级，仅当前会话生效，`/permissions remove` 或 `/permissions reset --all` 可随时撤销）。
2. **`permissions.deny` 规则**：在 `auto` / `ask` / `plan` 所有模式下均触发拦截。
3. **`/mode plan` 只读拦截**：拦截非只读写操作。
4. **`permissions.allow` 规则 & 本会话临时放行**：在 `ask` 模式下免弹窗直接放行。
5. **交互审批 / 默认放行**：`ask` 模式下弹窗询问；`auto` 模式下直接放行。

#### 拦截后的人工判定弹窗（覆盖 `deny`、`ask` 与 `@file`）
当交互式终端（TTY）触发 `deny` 拦截或 `ask` 审批时，终端会醒目打印 `⛔ [REJECT]` / `🛡 [审批]` 并展示内联彩色 Diff，由你按键判定：
- **`y`（同意一次）**：人工覆盖本次拦截，仅放行这一次操作。
- **`p` / `m`（修改同意路径范围）**：打开**预填当前路径的可编辑输入框**，可直接删改放宽范围（例如拦截 `xxx/xx1` 时删成 `xxx`，自动生成 `write(xxx/*)` 加入本会话覆盖层，后续 `xxx/xx2`、`xxx/sub/xx3` 全部直接放行不再重复弹窗；`bash` 自动补 `*`）。
- **`a`（仅 `ask` 模式）**：本会话放行该工具。
- **`s` / `n`（跳过此操作）**：保持拦截，拒绝本次工具调用并把原因回传给模型，让模型换路继续。
- **`q` / `e` / `Esc` / `Ctrl+C`（结束本轮）**：通过 Hook `abort: true` 立即中止整轮执行并安全补齐占位消息，交还控制权。

> 非 TTY / Headless `-p` 环境下无法人工交互，命中 `deny` 规则时保持硬拦截（`skip`），绝不自动放行。

#### `/permissions` 完整子命令与 Tab 补全

| 命令 | 别名 | 选项 | 说明 |
| :--- | :--- | :--- | :--- |
| `/permissions` / `/permissions list` | `ls` | — | 查看引擎状态（模式、项目根目录、已加载规则数与编译耗时、本会话 `ACCEPT/REJECT/ASK` 统计、规则与覆盖列表） |
| `/permissions allow <规则>` | `add-allow` | `--save` / `-s` | 添加 `ask` 免审批放行规则（支持括号内工作区目录/文件补全；加 `--save` 原子写入 `forkagent.local.yml`） |
| `/permissions deny <规则>` | `add-deny` | `--save` / `-s` | 添加最高优先级拦截规则（支持模板与括号内路径补全；加 `--save` 持久化） |
| `/permissions remove <规则>` | `rm`, `del` | `--save` / `-s` | 移除指定规则（同步清理 `allow` / `deny` / 本会话人工 `override`，Tab 动态补全当前生效规则） |
| `/permissions check <工具> [目标]` | `test` | `--mode auto\|plan\|ask` | 极速模拟判定指定操作会被 `✓ ALLOW`、`⛔ REJECT` 还是 `🛡 ASK`，附带 `[项目内]`/`[项目外路径]` 标记与耗时（路径类工具自动补全目录与文件） |
| `/permissions report` | `impact`, `scan` | `--tool write\|edit\|read`, `--mode ...` | 扫描当前项目所有关联路径，统计总路径数（目录/文件）及 **ACCEPT / REJECT / ASK** 分布与样本路径 |
| `/permissions log [N]` | `audit`, `history` | — | 查看本会话最近 N 条运行时权限判定审计日志（含项目内/外标记、命中规则与耗时） |
| `/permissions reset` | `clear` | `--all` | 清空本会话临时放行；加 `--all` 同步撤销本会话动态增删与 `p` 键人工覆盖规则，恢复配置文件基线 |

**配置示例（`forkagent.yml` 或 `forkagent.local.yml`）：**

```yaml
permissions:
  allow:
    - "bash(bun test*)"
    - "bash(git status*)"
    - "write(docs/)"
  deny:
    - "write(.env*)"
    - "edit(.env*)"
    - "read(.env*)"
    - "bash(rm -rf*)"
```

### 3.3 行内 `@file` / `@dir/` 路径引用（L2 闭环）

- **交互补全体验**：
  - 词边界输入 `@` 或 `@src/` 自动弹出补全菜单，同时支持工作区文件（`📄`）、目录（`📁`）、`@subagent` 与 `@技能名` / `@skill:`；
  - **文件夹逐层钻取**：选中 `📁 目录` 补全为 `@src/`（**不加尾随空格**）并立即刷新该目录的直接子项；选中 `📄 文件` 补全为 `@src/index.ts `（加空格结束本次引用）；
  - **智能排序与边界**：按“文件名开头 > 路径前缀 > 文件名包含 > 路径包含 > 跳字子序列模糊（如 `@perm` → `@src/agent/permission-engine.ts`）”排序；平时隐藏 `.` 开头项，输入 `@.` 显示隐藏项；输入 `@../`、`@~/`、`@./` 实时走文件系统补全；工具修改文件后自动清空扫描缓存。
- **发送前预装载与安全联动**：
  - 自动解析真实存在的 `@文件` 与 `@目录/`（词边界匹配，不误伤邮箱 `foo@bar.com` 与 `@subagent`）：
    - **小文件（≤ 8KB，单轮总预算 ≤ 20KB，非二进制）**：只读预装载至 `<referenced_workspace_paths>`（不写入持久化会话历史），省掉模型多跑 1 轮 `read`；
    - **大文件 / 二进制文件**：仅注入路径与体积元信息，防爆上下文；
    - **目录（如 `@docs/`）**：注入一级目录清单（最多 30 项，跳过 `.git`/`node_modules`），省掉模型多跑 1 轮 `glob`/`ls`；
  - **强制权限检查**：预装载前自动经由 `PermissionEngine` 校验 `read` 权限，若命中 `deny`（如 `read(.env*)`），交互式终端弹出同样的人工判定（`y` 同意本次 / `p` 改范围放行 / `s` 跳过 / `q` 取消发送）。

### 3.4 Plan → Proceed、意图清晰度门禁与防越权写护栏（`/plan` · `/grill-me` · `/proceed` · `/gate` · `/guard`）

- **Plan → Proceed 闭环**：
  - `/plan <任务>`：进入只读调研并输出方案，自动按「会话 ID + 节点 ID」隔离落盘至 `~/.forkagent/projects/<id>/plans/`（同时物理裁剪 `write`/`batch_write`/`edit` 工具，避免规划期越权落盘）；
  - `/grill-me <需求>` 或 `/plan /grill-me <需求>`：一次只问一个关键设计问题，弹出支持**鼠标点击 + `↑/↓` + 自定义输入**的选择题卡片，逐步收敛后再出最终方案；
  - `/proceed [--ask] [文件名] [补充范围]`（别名 `/plando` / `/go`）：批准方案、解除只读并立即按计划执行（支持 Plan 文件名 Tab 补全）；执行完毕标记 `done` 并保留 12 小时供复盘，未理睬/已拒绝方案默认 3 天后自动清理。
  - `/plan list` / `/plan reject` / `/plan clean`：查看、拒绝或清空方案。
- **防越权写护栏（Write Guard · `/guard`）**：
  - 专为高主动性 Coding 模型设计，无需手动反复切换 `/mode plan` 与 `/mode auto`：在默认 `/mode auto` 下自动通过 0ms 规则判定每轮输入属于**方案讨论（`discuss`）**、**只读调研（`inspect`）**还是**明确执行（`execute`）**；
  - **三种策略模式**：
    - `auto`（默认，推荐）：显式禁写（如“先别改”“仅讨论”）与强方案讨论/只读调研句自动**物理裁剪 `write`/`edit` 工具**并单轮覆写为只读 `plan`（保留只读 `bash` 白名单，且快车道升档至慢车道亦严守裁剪）；边界探讨句（如“是不是应该加个缓存？”）不隐藏工具，但首次触发写操作前自动单轮降级为 `ask` 弹窗确认；回合结束自动还原，不污染全局 `/mode`；
    - `ask`（保守）：不隐藏写工具，凡讨论/只读态触发写操作一律弹出确认框；
    - `off`：关闭护栏，完全交由当前 `/mode` 决定；
  - **模型画像联动**：经 `/model-detection --deep` 检出 L2 存在工具抢跑倾向的模型会自动收紧护栏（边界讨论句同步升级为只读裁剪）；若在弹窗中拒绝写操作，系统会向模型回流方案讨论指引，防止模型死循环重试；
  - 运行时可通过 `/guard [status|auto|ask|off]` 实时切换（`/config` 可查看当前状态）；持久化请在 `forkagent.yml` 配置 `agent.write_guard: auto | ask | off`（默认 `auto`）。
- **统一脱敏与防外泄服务（Unified DLP · `/dlp` · `dlp_manage`）**：
  - 全链路覆盖 LLM 出站前（`beforeModel`）、出站网络/MCP/bash 工具拦截（`beforeTool`）、工具输出回灌（`afterTool`）、Session/Memory 持久化落盘与日志递归脱敏，支持 `redact` / `block` / `reversible`（可逆 Vault）/ `off` 四种模式及可选 PII、自定义规则与白名单。
  - 完整规则清单、可逆 Vault 原理、`security.dlp` 配置与 `/dlp` / `dlp_manage` 操作手册见专篇指南：[DLP_SECURITY_GUIDE.md](./DLP_SECURITY_GUIDE.md)。
- **首轮意图清晰度门禁（Intent Gate · `/gate`）**：
  - 在交互式终端的会话首轮遇到非琐碎或短模糊需求（如 `帮我看看用什么技能来做`、`用skill来做`）时，小脑结合当前可用技能 Top-16 清单快速判定意图清晰度（超时或异常兜底直放）：`clear` 直接执行；`ambiguous` 回显复述并弹出 1 题澄清卡片（选项可直接绑定真实技能），把你的选择拼回需求后再开跑；`vague-risky`（高模糊或含删除/强推/重置等高风险动作）建议一键转入 `/grill-me` 只读逐题拷问。
  - 运行时可通过 `/gate [status|on|off|strict]` 实时切换（仅当前会话生效）；持久化请在 `forkagent.yml` 配置 `agent.intent_gate: auto | off | strict`（默认 `auto`）。

---

## 4. 持久自治目标循环（`/goal` · `--goal` · Spec-First 契约）

用于需要多轮接力、自动验收并最终交付的复杂任务（与 `/pattern` 解耦，专注于外层持久自治闭环；核心编排位于 `src/agent/goal-engine.ts`，REPL 与无头 CLI 共用同一套引擎）。

### 4.1 快速上手：四种常见用法

```text
# 1) 挂载内置 feature-delivery 技能（自动继承 verify="bun test"、12 轮上限与 3 条 DoD）
/goal $feature-delivery 为 ForkAgent 补齐导出 CSV 能力

# 2) 指定多条硬验收门禁（全部 exit 0 才算通过，任一失败自动退回修复）
/goal --verify "bun test" --verify "bun run typecheck" --max-rounds 10 修复并发竞态并补齐单测

# 3) 从 Spec-First 契约文件启动（自动加载 verify / done_criteria / forbidden_paths / non_goals）
/goal --spec specs/auth-refactor.md

# 4) 查看历史台账、回看完整交付卡、清空记录
/goal list
/goal show [文件名前缀]
/goal clean
```

> 脱离终端交互、用于脚本/CI/夜间任务时，可直接使用无头命令行：
> ```bash
> forkagent --goal "补齐 CSV 解析器边界修复" --verify "bun test" --verify "bun run typecheck" -o json
> forkagent --goal-file specs/auth-refactor.md -o json
> ```

### 4.2 Spec-First 契约文件写法（`spec.md`）

把“目标、非目标、验收命令、禁止修改路径”写成一份 Markdown + YAML Frontmatter 契约文件，人类只需把控边界，AI 负责闭环实现：

```markdown
---
title: "重构 Token 校验模块"
max_rounds: 8
verify:
  - "bun test"
  - "bun run typecheck"
done_criteria:
  - "新增单元测试覆盖过期与非法签名场景"
  - "同步更新 CHANGELOG.md"
forbidden_paths:
  - "legacy/**"
  - "package.json"
non_goals:
  - "不修改数据库表结构与历史迁移脚本"
---

将分散在中间件中的 Token 解析与校验逻辑抽取为纯函数模块 `src/auth/token.ts`，并保持现有对外接口完全兼容。
```

| 字段 | 必填 | 作用 |
| :--- | :---: | :--- |
| `title` | 否 | 契约标题（省略时自动取正文首行标题） |
| `verify` / `verify_cmds` | 否 | 一条或多条硬验收命令，全部退出码为 0 才算通过 |
| `max_rounds` | 否 | 最大自动接力轮次（1–100，默认 8） |
| `done_criteria` / `dod` | 否 | 交付完成标准清单，由小脑结合客观证据逐条核验 |
| `forbidden_paths` | 否 | 禁止修改的路径或 Glob（如 `legacy/**`、`docs/`），**越界即硬拦截驳回** |
| `non_goals` | 否 | 明确声明的非目标边界，自动注入首轮提示防范围蔓延 |

### 4.3 内置四重防线与决策级交付卡（Delivery Brief）

1. **证据驱动验收 + 防作弊扫描（Anti Reward Hacking）**：
   - 大脑输出 `<GOAL_DONE>` 后，先顺序执行全部 `--verify` 硬门禁并自动提取多语言测试运行器（`bun test` / `vitest` / `jest` / `pytest` / `node --test` / `cargo test` / `go test`）的通过/失败/跳过计数；
   - 自动采集 `git status --porcelain -uall`（自动剔除 `.forkagent/` 内部运行态产物）、`git diff --stat` 与全量测试 diff（含**新建未跟踪的 `?? tests/**` 文件**），检测可疑作弊信号：**删除测试文件**、**新增 `.skip`/`test.skip`/`xtest`**、**净删 ≥3 处 `expect()` 且无新增断言**；
   - 小脑 DoD 软验收裁判会强制拿到上述客观证据与工具调用次数，杜绝“口头汇报已通过”；若小脑异常/解析失败，会明确标记 `degraded: true` 并在交付卡标黄提醒人工复核，绝不伪装绿灯。
2. **禁改路径 L1+L2 双重硬拦截（`forbidden_paths`）**：
   - **L1 写前实时护栏**：Goal 运行期间自动挂载 `goal-forbidden-paths-guard`，在 `write` / `edit` 落盘前 0ms 拦截对 `forbidden_paths`（支持 `**/` 零层或多层目录 Glob）的修改（结束后 `finally` 自动卸载不污染后续对话）；
   - **L2 验收兜底核查**：验收阶段再次扫描 Git 实际变更文件（覆盖通过 `bash` 产生的间接改动），一旦越界立即驳回本轮完工。
3. **同错 ≥2 次自动真 Checkpoint 回滚**：
   - Goal 启动前与每次硬验收通过后，自动联动 `SnapshotManager` 打下干净检查点；
   - 若连续 2 轮命中同类硬验收失败（按去噪后的错误指纹判定），系统会**先备份当前失败尝试**（随时可 `/restore` 救回），再自动把工作区还原回干净检查点，并在下一轮提示大脑彻底换思路，打断“脏补丁死循环”。
4. **决策级交付卡（Delivery Brief）**：
   - 无论成功、达到轮次上限还是 `Ctrl+C` 刹车，结束时都会输出一份紧凑交付卡并自动落盘到 `~/.forkagent/projects/<id>/goals/goal-*.md`（随时用 `/goal show` 回看）：
     - 最终状态、轮次/步数/耗时/估算费用；
     - 每条硬验收命令的通过状态与耗时；
     - 变更文件按 `code / test / doc / config` 分类统计；
     - 自动触发的回滚次数与快照 ID；
     - 需人类拍板的风险清单（如未配 `--verify`、DoD 降级、防作弊告警、无文件改动等）。

---

## 5. 工作区后悔药、内联 Diff 与同步回溯（`/undo` · `/diff` · `/rewind` · `/snapshots` · `/restore`）

内置 `workspace-snapshot` Hook 会在 `write` / `edit` / `bash` 改文件前后自动记录轻量快照（Git 仓走独立隐藏 ref，绝不污染 `HEAD` 和 `git status`；非 Git 目录自动回退文件副本）。每次工具落盘后会自动把本轮非基线快照回填绑定到本轮落盘的会话节点 `headId`（首次修改前基线保留对应 `root`）。

| 命令 | 影响范围 | 说明 |
| :--- | :--- | :--- |
| `/diff [fromId] [toId]` | 仅查看 | 无参自动展示最近一次 AI 改动（或未捕获工作区改动）的彩色 unified diff |
| `/undo [N]` | 仅文件 | 一键回滚最近 `N` 步文件改动（默认 1 步；历史快照不删除，可 `/restore` 救回） |
| `/checkout <ID\|标签\|root>` | 仅对话 | 切换对话树 `HEAD` 到历史节点或分支，**不动工作区文件** |
| `/rewind <ID\|标签\|root> [--force]` | **对话 + 文件同步** | 沿目标节点祖先链定位对应快照，**同步还原对话节点与工作区文件**；若检测到相对当前 head 快照有未归档手工修改，默认拦截提示先 `/diff` 检查，确认丢弃手改时加 `--force` / `-f` |
| `/restore <快照ID>` | 仅文件 | 还原到任意历史快照点（支持 `/undo` 后前进救回，带 Tab 补全） |
| `/snapshots [clean]` | 管理 | 列出所有快照（含 `+A ~M -D` 统计、关联节点与触发工具）或清空 |

- **内联彩色 Diff 渲染**：
  - `/mode ask` 审批或 `deny` 拦截弹窗中，对 `edit` / `write` 直接展示行级 LCS 彩色 Diff（新文件标注 `(新文件)`，覆盖文件读取原文件精准对比，超 24 行自动截断并提示 `/diff` 查看全文）；
  - `edit` / `write` 执行成功后，在工具结果 `✓` 下方紧跟输出简洁内联 Diff，无需手动切去跑 `git diff`。

---

## 6. 零依赖语义代码导航与四级抗漂移编辑

ForkAgent 内置只读并发语义工具（支持 TS/JS/Vue/Svelte/Python/Go/Rust/Java，`write`/`edit` 落盘后即时自动刷新符号缓存，在 `/mode plan` 下天然可用）：

- **`code_outline`**：提取文件/目录的类、函数、方法、接口、类型及精确起止行号，读大文件前先看大纲。
- **`find_symbol`**：跨仓库定位符号定义，精确匹配优先排序。
- **`find_references`**：跨文件区分 **Definitions / Imports / References**，自动跳过注释与字符串，并标注每处调用所在的外层函数/类。
- **增强 `grep`（支持 `contextLines: 0..5`）**：一次检索直接附带匹配行上下各 N 行上下文并自动合并相邻区间，省去二次 `read` 往返。
- **四级确定性抗漂移 `edit` 引擎**：前置拦截无实质空改；依次执行 L1 精确匹配 → L2 CRLF 换行保留适配 → L3 行尾不可见空白归一与块级整体缩进基线自动补偿 → L4 `read` 连续行号前缀自剥离（严格校验连续递增行号，不误伤 `200: "OK"` 数字键）；多处命中一律零猜测拒绝并报精确行号，写盘后 `<1ms` 执行语法快检。

---

## 7. 树形会话、上下文管理与无损压缩

所有会话以树形 JSONL 保存在 `~/.forkagent/projects/<id>/sessions/`（默认保留 3 天，可通过 `/project` 管理与清理）。每个消息节点都是只追加不覆写的，像 Git 提交一样支持分叉、回退与压缩。

### 7.1 命令速查

| 命令 | 说明 |
| :--- | :--- |
| `/tree` | 可视化查看当前会话的完整分叉树与 `*HEAD*` |
| `/fork [节点ID] [标签]` | 在当前或指定节点打分叉点，下一条消息长出新分支（支持节点/标签 Tab 补全） |
| `/checkout <ID\|标签\|root>`（`/co`） | 切换 `HEAD` 到任意节点、书签或 `root`（支持 Tab 补全） |
| `/rewind <ID\|标签\|root> [--force]` | **对话节点 + 工作区文件快照同步回溯**（自动检测未归档手改防误覆盖） |
| `/label <标签名>` | 给当前 `HEAD` 贴书签 |
| `/clear` | 将 `HEAD` 退回 `root` 开启干净分支，同时清理粘性技能、按需 MCP、待办 Plan、图片与复制缓存（**不删除原历史**，仍在 `/tree` 中） |
| `/new [标题]` | 原地开启全新独立会话文件（自动保存旧会话；若旧会话为空则自动清理） |
| `/rename <新标题>` | 重命名当前会话标题 |
| `/sessions [rm <id>]` | 列出历史会话或删除废弃会话（禁止误删当前会话） |
| `/resume [id]`（`/s`） | 切换到指定历史会话并自动回放对话（退出后也可用 `bun start -- -s [id]` 恢复） |
| `/export [路径.md]` | 将当前活跃分支导出为干净的 Markdown 文档 |
| `/context [detail]` | 查看当前会话上下文窗口占用（优先显示 API 实测值 + 本地明细估算）、Prompt Cache 热态倒计时、写后过期 `read` 折叠统计、15% Slack 健康度与 Skill / MCP / 工具 Schema 占用 |
| `/cache [status\|ttl\|keepalive\|reset]` | 查看或热调多模型 Prompt Cache 策略（`ttl auto\|5m\|1h\|off`、有界空闲/长工具保活开关、重置路由实测画像） |
| `/guard [status\|auto\|ask\|off]` | 查看或切换单轮防越权写护栏模式（防止方案讨论轮模型擅自改写代码） |
| `/dlp [status\|mode\|pii\|rules\|enable\|disable\|allow\|unallow\|test\|audit\|vault]` | 查看与管理统一脱敏防外泄服务（切换 `redact\|block\|reversible\|off`、开关 PII、管理规则与白名单、干跑测试、查看审计日志与可逆 Vault 掩码映射） |
| `/usage [reset]` | 查看当前会话累计 Token 消耗、TTFT/耗时瓶颈三段剖析、今日费用聚合（含原生 Subagent 消耗）与当前窗口占用（`reset` 仅清零累计计数器，不破坏窗口占用） |
| `/think [-s] [level]` | 查看或切换当前模型的思考级别层次（按模型 ID 维度全局记忆，`-s` 仅本会话生效；别名 `/reasoning`） |
| `/compact [保留重点]` | 由小脑无损浓缩早期对话并保留最近几轮（原完整历史保留在 `/tree`，随时可 `/checkout` 回溯） |
| `/mcp [use <名>\|off [名]]` | 查看 MCP 状态，或按会话按需挂载/卸载指定 MCP Server（支持配置 `lazy: true`） |
| `/lsp [status\|refresh\|start\|stop\|restart]` | 查看或管理本地 LSP 语义增强服务器（`typescript`/`python`/`go`/`rust`/`java` 按需懒启动，0 可用时 0 Token 零打扰） |

### 7.2 `/clear` vs `/new` vs `/compact` 怎么选？

| 需求场景 | 推荐命令 | 原对话会丢吗？ | 对上下文窗口 & `/usage` 的影响 | 如何回到之前状态 |
| :--- | :--- | :--- | :--- | :--- |
| 同一任务想从零换个问法，但保留原尝试方便对比 | **`/clear`** | **不会**（留在当前会话 `/tree`） | 窗口立即回落空上下文估算；累计 `/usage` 保留 | `/tree` 查节点 ID → `/checkout <ID>` |
| 切换到完全不相关的新任务 | **`/new [标题]`** | **不会**（旧会话已落盘保存） | 切到新会话文件，窗口与累计 `/usage` 全部归零重算 | `/sessions` → `/resume <旧ID>` |
| 对话很长、窗口快满，但想带着前文结论继续做 | **`/compact [重点]`** | **不会**（追加压缩节点，旧历史仍在 `/tree`） | 窗口立即回落为压缩后估算，下一轮对齐 API 实测 | `/tree` 找到压缩前节点 → `/checkout <ID>` |

> **上下文窗口读数与抗失忆压缩说明（底栏 / `/context` / `/usage` / `/compact`）**：
> - **执行中与轮末**：直接采用模型 API 真实回传的最近一步窗口占用（`prompt_tokens + completion_tokens`，含 System Prompt、历史对话与 Tool Schema），多步 Tool Loop 不会跨步虚高。
> - **退出恢复与切分支**：每轮最终回复节点会自动持久化真实 `windowTokens`，下次 `-s` / `/resume` / `/checkout` / `/fork` 回来直接还原精确值（标记为 `API 实测`）；旧会话或刚执行 `/clear` / `/compact` / `/new` 时自动回退为本地明细估算，发一轮消息后即刻对齐真实值。
> - **首尾双锚点 + 客观账本抗失忆压缩**：自动压缩、窗口溢出（含 HTTP 413 / 多厂商 Token 超限）自愈压缩与手动 `/compact` 均采用“首轮核心目标锚点 + 确定性执行账本（已改文件/近期命令/未消除报错/前序压缩摘要）+ 近期轨迹锚点”，即使经历多轮二次压缩也不会遗忘最初需求与已改代码。

### 7.3 典型实战场景示例

**场景 1：误输 `/clear` 或想对比旧思路，一键找回原对话**
```text
❯ /clear                 # HEAD 回到 root，清空当前上下文开始新分支
❯ /tree                  # 查看当前会话树，找到之前的节点（如 602dfcda）
❯ /checkout 602dfcda     # 立即切回原对话节点，上下文与实测窗口值同步恢复
```

**场景 2：同一需求分叉试错（方案 A vs 方案 B 互不污染）**
```text
❯ /label baseline        # 给当前节点贴书签 baseline，作为共同起点
❯ 请用方案 A 实现缓存层   # 在当前分支验证方案 A
❯ /fork baseline opt-b   # 从 baseline 切出新分支并贴标签 opt-b
❯ 请改用方案 B 实现缓存层 # 在干净分支验证方案 B
❯ /tree                  # 两条分支并存，随时 /checkout 切换对比
```

**场景 3：长对话窗口偏高时排查大户并精准压缩**
```text
❯ /context detail        # 查看是谁占了大头（System / Tool Schema / 工具输出 / 某 MCP）
❯ /mcp off heavy-server  # 若某按需 MCP 暂时不用，先卸载立省 Tool Schema
❯ /compact 保留接口契约与未修复的 2 个单测报错
                         # 带着重点结论无损压缩，窗口立刻瘦身
❯ /usage                 # 核对压缩后的窗口占用与本会话累计消耗
```

**场景 4：多任务并行与下班续聊**
```text
❯ /new 修复登录超时       # 开一个带标题的独立会话，旧会话自动保存
# ...处理完退出（Ctrl+C 或 /exit）...
$ bun start -- -s        # 下次启动上下键选择历史会话恢复，直接还原上次真实窗口占用
```

---

## 8. 技能、4 层自适应感知与可持久化自学习

### 8.1 四级技能发现与外部技能库复用

按优先级从低到高扫描（同名高优先级覆盖低优先级）：
1. **内置技能**：ForkAgent 自带 `skills/`（含 `diagnosing-bugs`、`tdd`、`codebase-design`、`grilling`、`handoff`、`feature-delivery`、`git-commit-review`、`skill-creator`）；
2. **外部扩展目录（`skills.extra_dirs`）**：在 `forkagent.yml` 配置外部技能库路径（支持 `~` 展开与软链，零拷贝复用本机已有技能库）：
   ```yaml
   skills:
     extra_dirs:
       - "~/.agents/skills/tools"
       - "~/.agents/skills/projects"
   ```
3. **用户全局技能**：`~/.forkagent/skills/`；
4. **当前项目技能**：`<cwd>/skills/`。

- **`SKILL.md` Frontmatter 扩展字段**：支持 `allowed_tools`、`verify`、`max_rounds`、`done_criteria`、`pattern`、`disable_model_invocation`（设为 `true` 时仅允许用户显式调用，零上下文占用）。

### 8.2 三轨触发与 4 层感知管线

| 触发方式 | 适用场景 | 交互行为 |
| :--- | :--- | :--- |
| **`$`（行内主入口）** | 精准指定技能（如 `$tdd`） | 输入 `$` 弹出纯技能列表，按自适应学习热度置顶常用技能 |
| **`@`（行内兼容入口）** | 习惯 Cursor / Claude Code 肌肉记忆 | 在 `@subagent` 与 `@file`/`@dir/` 基础上兼容 `@技能名`（标注 `[skill]`）与 `@skill:` 过滤，行内点名同步生效 |
| **`/` 命令** | 粘性挂载与管理 | `/skill <名>` 多轮保持、`/skill off` 卸载并自动记纠偏反馈、`/技能名` 行首快捷触发 |
| **自然语言（L0–L3）** | 不记得技能名或口语提问 | 按 L0 → L1 → L2 → L3 自动分流，兼顾 0ms 响应与精准路由 |

**4 层感知分流机制**：
- **L0 · 0ms 本地元意图直答**：首轮空问「帮我看看用什么技能来做」「有哪些技能」时 **0ms、0 token 不调 LLM**，直接弹出按自学热度排序的交互式技能选择卡片（选技能即挂载，选「其他」直接输入任务；非 TTY 则输出技能清单）。
- **L1 · 技能感知 Intent Gate**：首轮模糊需求交给小脑澄清时，自动附带 Top-16 可用技能清单，澄清选项可直接绑定真实技能。
- **L2 · `chat_only` 无工具极速档（`toolFilter: "none"`）**：纯概念问答、翻译、无文件锚点元咨询直接走小脑 + 关闭深度思考 + **空工具集**，彻底消除“1 句话能答完却机械调工具空转”的惯性。
- **L3 · 小脑两阶段路由**：技能数超过 `skills.router_threshold` 时，结合最近 4 轮对话摘要与自适应历史权重粗筛 Top-15，再由小脑精准装配 1~3 个技能。

### 8.3 可持久化、防一根筋、可复制的自学习引擎（`AdaptiveLearner`）

- **双层作用域 + CLI 环境感知**：
  - 项目层 `~/.forkagent/projects/<id>/adaptive-routing.json`（**2x 权重**）与全局层 `~/.forkagent/adaptive-routing.json`（**1x 权重**）隔离存储，切换 Go / Rust / Python / Bun 仓库互不串台；
  - 0ms 探测当前目录技术栈特征（`bun`/`node`/`typescript`/`go`/`rust`/`python`/`git`），冷启动时自动给匹配当前技术栈的技能加权。
- **防一根筋机制（可随时纠偏、不永久锁死）**：
  - **14 天半衰期自然衰减**：历史热度随时间平滑衰减，新任务快速上位；
  - **连续失误熔断**：记录 `recentStreak`（连胜/连败），技能连续失败 ≥ 2 次直接触发熔断降权（`-25`），不会凭旧热度霸榜；
  - **快慢车道净分 + 7 天冷却恢复**：慢车道连续 0 工具短答 ≥ 2 次形成快车道偏置；快车道报错欠拟合仅在 7 天冷却期内保守回切慢车道，后续正向积累可重新恢复快车道；
  - **人工即时纠偏**：`/skill off <名>` 卸载自动挂载技能时自动记负反馈；随时可用 `/learn pin` / `/learn mute` / `/learn unpin` 覆盖权重。
- **脱敏便携包（跨机与团队复制）**：
  - 导出的 `forkagent-adaptive-bundle`（v2）**严格不含任何本机绝对路径、用户名、密钥或原始对话正文**，仅含脱敏技能偏好、关键词共现计数、路由特征与环境栈标签，可直接放进项目仓库或发给同事无损合并导入。

#### `/learn` 完整子命令速查

| 命令 | 说明 |
| :--- | :--- |
| `/learn [-g] [-u <名>] [主题]` | 从当前对话由小脑提炼新 Skill，或 `-u` 定向增量更新旧 Skill（复杂多步成功回合结束后自动给出 1 行非侵入提示） |
| `/learn stats`（别名 `status`） | 查看 CLI 环境栈、项目/全局双层路径、高频技能成功率/连胜熔断/pin-mute 状态与快慢车道纠偏统计 |
| `/learn pin <技能名>` | 人工置顶推荐指定技能（带技能名 Tab 补全） |
| `/learn mute <技能名>` | 人工屏蔽指定技能，不再优先推荐 |
| `/learn unpin <技能名>`（别名 `unmute`） | 取消人工覆盖，恢复自动学习排序 |
| `/learn export [路径.json] [--project\|--global]` | 导出脱敏便携学习包（默认合并导出至 `forkagent-adaptive-bundle.json`） |
| `/learn import <路径.json> [--replace] [--global]` | 导入学习包（默认无损合并 `merge` 至项目层；加 `--replace` 替换、`--global` 写入全局层） |
| `/learn reset [--project\|--global]`（别名 `clear`） | 清空自适应学习账本，恢复初始排序与路由偏置 |

---

## 9. 调试、配置与热更新

- `/debug [on|off]`：单步上下文调试模式，每次调用 LLM 与执行工具前暂停，按 `Enter` 下一步、`m` 展开完整消息、`c` 放行本轮、`q` 中止。
- `/config`：查看生效配置文件、权限模式、执行范式、模型、Skills、工作流与会话路径。
- **双层防死循环护栏（Loop Guard）、同错升维与成本路由**：
  - 内置三项自动熔断保护（触发即追加一次无工具收尾总结并明确提示原因）：**重复调用熔断**（相同 `tool + args` 近窗重复 ≥ 3 次）、**连续报错熔断**（连续 5 步工具全部报错）、**无进展空转熔断**（基于信息增益判定：连续 6 步既无成功写入、又无任何新的非空工具输出时自动收尾，正常多步只读调研/验证绝不误杀）；同类报错连续 2 次触发 L1 根因诊断指令，第 3 次升至 L2 强制换路/回滚；
  - 支持快慢车道双控路由（`routing`，纯概念问答/翻译/元咨询走 `chat_only` 无工具极速档消灭工具惯性）、备用模型容灾（`fallback`）与日预算熔断（`budget`），可通过 `bun run eval` 离线回归评测路由准确率与成本/延迟收益；
  - **SQLite FTS5 记忆全文检索 + 每轮自动召回**：
    - 内置 `MemoryStore` 自动创建 `memories_fts`（`unicode61`）虚表与增删改触发器（首次建表自动 `rebuild` 回填旧数据，不支持 FTS5 的构建自动降级 `LIKE`）；英文走 BM25 相关度排序，中文自动补充多词 `LIKE` 召回，跨 `project`/`global` 合并时保留相关度权重；
    - 每轮用户提问长度 ≥ 4 字时，自动召回 Top-3 高置信度记忆（`confidence >= 0.35`，总长 ≤ 750 字）以 `<auto_recalled_memory>` 只读块前置注入，**不写入持久化会话历史**；
  - **长任务桌面完成通知**：
    - 单轮耗时 ≥ 15s 或 `/goal` 完成/失败/达轮次上限时，异步非阻塞触发系统通知（macOS 走 `osascript`，Linux 走 `notify-send`，其他终端兜底 BEL `\x07`）；
    - 在 CI、测试环境或非 TTY 管道下自动静默，也可通过环境变量 `FORKAGENT_NOTIFY=0` 手动关闭；
  - `forkagent.yml` 的 `agent.max_steps`（默认 `50`）作为单轮绝对步数硬顶兜底，避免正常多步开发被误杀，同时保持 `researcher`（10）/ `reviewer`（8）/ `coder`（30）等子代理步数语义精确不变。
- **模型能力主动探测与自适应调优（`/model-detection`）**：
  - **分层并发探针**：L0 元数据先验（0 token）+ L1 协议硬能力快测（工具调用/Schema、并行工具、思考流与 `none` 开关、严格纯 JSON、32×32 PNG 视觉输入）+ `--deep` 可选 L2 Agent 实战探针（抗工具惯性、工具报错自纠、局部精准编辑）；
  - **跨提供商复用**：剥离网关/厂商前缀后按纯模型名持久化至 `~/.forkagent/model-profiles.json`，切换中转/提供商 0ms 复用；
  - **内核自动调优**：依据实测档案自动关闭无工具模型 `tools` 下发、屏蔽不支持的 `reasoning_effort`、小脑 JSON 不稳时切 0ms 规则快路径、拦截无视觉模型贴图、小窗口（≤32k）提前至 65% 压缩；
  - **子命令**：`/model-detection [模型ID] [--deep] [--force]` | `show [模型ID]` | `list` | `reset [模型ID]`（切到未探测模型时自动提示；重复探测先展示旧档案并确认，已有 L1 执行 `--deep` 可仅补跑 L2）。
- **小脑统一协作中枢（CerebellumHub）与多维运行面板**：
  - **四级优先级舱壁与持久化续跑**：所有小脑任务（`P0` 压缩/报错诊断、`P1` 联合前哨/高危风险摘要、`P2` 大日志感官提纯/异常监工/DoD 验收、`P3` 画像学习/技能提炼/会话命名/记忆整理）统一由 `CerebellumHub` 治理，支持 Singleflight 并发防惊群、429 自动冻结 `P3` 并落盘 `~/.forkagent/projects/<id>/cerebellum/pending-jobs.jsonl` 重启自动续跑，以及 `AdaptiveLearner` 0ms 自我消解闭环；
  - **多维 A+ 极简面板**：输入 `/fast-model detail [session | recent [N] | 24h | 7d | all]` 查看本会话调用、免模型率、P95 延迟、省 Token 与最近执行流水；`/cerebellum [status | tasks | drain | flush]` 管理任务与待办队列；`/memory consolidate` 可手动触发小脑去重整理长期记忆；
  - **项目级调优**：可在 `forkagent.yml` 的 `plugins.cerebellum` 中按需配置 `distill_min_chars`（默认 4500）、`watchdog_error_threshold`（默认 2）与 `backpressure_window_ms`（默认 300000）。
- `/model` / `/fast-model [detail]` / `/cerebellum` / `/prompt` / `/plugin` / `/hooks` / `/tools`：运行时查看与热切换。
- 修改保存 `forkagent.yml`、`AGENTS.md`、`prompts/*.md`、`themes/*.yml` 后**无需重启，下一轮自动热更新**。

---

## 10. 无头模式与多端接入

- **CI / 脚本单次执行**：`bun start -- -p "任务"`（可组合 `--pattern`、`--mode`、`-m`、`-o text|json|jsonl`、`--max-cost`、`--max-steps`）。
- **无头持久自治目标（`--goal` / `--goal-file`）**：
  ```bash
  # 直接传目标 + 多硬验收门禁，输出机器可解析的 JSON 交付卡（未达成返回非零退出码）
  forkagent --goal "修复限流器窗口边界 Bug" --verify "bun test" --verify "bun run typecheck" --max-rounds 6 -o json

  # 从 Spec-First 契约文件启动（含 verify / done_criteria / forbidden_paths）
  forkagent --goal-file specs/auth-refactor.md --max-cost 0.50 -o json
  ```
- **stdio JSON-RPC 2.0**：`bun start -- --rpc`（供 IDE / 桌面端集成）。
- **HTTP/SSE + Web UI**：`bun start -- --serve [port] [--token <secret>]`，浏览器打开即用（支持会话侧栏、Markdown 渲染、贴图上传、模型/Prompt 切换与分支树分叉）。详见 [RPC_GUIDE.md](./RPC_GUIDE.md)。

---

## 11. 端到端评测基准与 Bad-Case 闭环（`eval:tasks` · `/eval capture`）

为了避免“改了提示词或换了模型却不知道效果是涨是跌”，ForkAgent 内置了一套零依赖的端到端评测与回归沉淀体系，打通 **Loop 1（编码自治）→ Loop 2（交付卡与 Spec）→ Loop 3（真实 Bad-Case 反哺 Eval）**。

### 11.1 端到端 Task Eval 沙箱基准（`bun run eval:tasks`）

仓库 `eval/tasks/` 内置首批 6 个隔离沙箱编码任务（覆盖 `bugfix`、`feature`、`refactor`、`test`）。每道题都在独立临时 `git init` 目录中运行：先确认初始状态必失败 → 执行目标引擎 → 在沙箱侧**独立复验所有测试 + 防作弊扫描**。

```bash
# 1) 0-token 离线自检：验证全部题目沙箱初始必失败、goldPatch 必通过且 0 防作弊误报
bun run eval:tasks --gold

# 2) 实跑真实 CLI 自治闭环并保存 JSON 报告至 .forkagent/eval-reports/
bun run eval:tasks --save

# 3) 按关键字/分类过滤、指定模型与预算上限
bun run eval:tasks --filter bugfix -m auto/glm-5.4 --max-cost 0.30 --save

# 4) 消融与回归对比：对比两份报告的通过率、轮次、耗时、费用及逐题 IMPROVED/REGRESSED
#    （存在 REGRESSED 时自动返回非零退出码，可直接作为 CI 回归门禁）
bun run eval:tasks --compare .forkagent/eval-reports/base.json .forkagent/eval-reports/cand.json
```

> 路由分级与成本双控离线评测仍通过 `bun run eval`（读取 `eval/routing-cases.json`）运行。

### 11.2 一键沉淀真实 Bad-Case（`/eval capture`）

日常使用中遇到 AI 改错、路由误判或人工打断纠偏的场景时，直接在 REPL 输入 `/eval capture`，系统会自动脱敏凭据（`sk-*`、`Bearer`、GitHub/AWS Token）与本机绝对路径（`/Users/<name>` → `~`），将当前会话转为可回归样本：

```text
# 导出为沙箱编码回归用例（默认落盘 .forkagent/eval-captured/captured-*.json）
/eval capture --verify "bun test" 修复解析器引号转义边界

# 导出为路由回归样本（默认落盘 .forkagent/eval-captured/routing-captured.json）
/eval capture --type routing --tier simple --readonly 简单概念问答误入慢道

# 加 --save-repo 直接写入仓库 eval/tasks/ 或 eval/routing-cases.json 供团队共享回归
/eval capture --type routing --tier complex --save-repo 多文件重构路由样本

# 查看所有已沉淀的 Bad-Case 回归样本
/eval list
```

### 11.3 AI 自主触发工具（`loop-tools` 内置插件）

除人类手动执行 `/goal`、`/eval` 与 `bun run eval:tasks` 外，ForkAgent 通过内置 Mini-Cordis 插件 `loop-tools` 将整套闭环暴露为 **AI 可直接调用的原生工具**（REPL / `-p` / `--rpc` / `--serve` 全端生效，与 `delegate_subagent` / `parallel_subagents` 协同）：

| 工具名 | 权限属性 | AI 典型触发场景 |
| :--- | :---: | :--- |
| `run_goal` | `dangerous` | 用户丢来 `spec.md` 或复杂多步验收任务时，AI 主动拉起 `GoalEngine`（自动享受多门禁验收、防作弊、禁改守卫与同错自动回滚；内置防递归锁禁止嵌套套娃） |
| `run_eval` | 只读/沙箱 | AI 改完代码或调整提示词后，主动跑 `gold` / `live` 沙箱基准或 `compare` 两份报告量化收益 |
| `capture_eval_case` | 写本地目录 | AI 在会话中被用户纠偏或修完真实 Bug 后，主动将当前会话脱敏沉淀为 `task` 或 `routing` 回归样本 |

**AI 如何自动感知并正确触发（B + C + D 三层正交设计）**：
- **感知层（插件自声明）**：`loop-tools` 自带 `beforeModel` Hook，自动扫描工作区 `specs/*.md` 与 `.forkagent/specs/*.md` 并向有工具的会话注入极简索引（纯问答 `chat_only` / Goal 内部 / 禁用插件时严格 0 token）；
- **确定性触发层（`@spec`）**：在对话里直接输入 `@specs/auth.md 帮我做完`，预装载器会自动识别其 Spec Frontmatter 并标注 `[Spec Contract]`，引导 AI 精准调用 `run_goal(spec_file="specs/auth.md")`；
- **深度 SOP 层（`$spec-loop-delivery`）**：内置 `skills/spec-loop-delivery/SKILL.md` 平时 0 token，需要端到端走完“起草 Spec → 跑 Goal → 跑 Eval 对比 → 沉淀 Bad-Case”时按需装配。

### 11.4 如何添加自定义 Task Eval 题目

在 `eval/tasks/` 下新建 JSON 文件（如 `07-bugfix-my-case.json`），运行 `bun run eval:tasks --gold --filter 07` 即可立刻验证题目是否有效：

```json
{
  "id": "07-bugfix-my-case",
  "category": "bugfix",
  "title": "简短标题",
  "goal": "交给 --goal 的明确任务描述",
  "verifyCmds": ["bun test"],
  "maxRounds": 4,
  "files": {
    "src/demo.ts": "export const add = (a: number, b: number) => a - b;\n",
    "tests/demo.test.ts": "import { expect, test } from 'bun:test';\nimport { add } from '../src/demo.ts';\ntest('add', () => expect(add(1, 2)).toBe(3));\n"
  },
  "goldPatch": {
    "src/demo.ts": "export const add = (a: number, b: number) => a + b;\n"
  }
}
```
