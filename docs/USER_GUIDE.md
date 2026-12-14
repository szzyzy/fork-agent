# ForkAgent 完整使用手册

本手册覆盖 ForkAgent 的日常工作流、核心命令与进阶配置。插件二开、MCP、Subagent 与 RPC 专题请参考同目录下的专项指南。

---

## 1. 终端交互与快捷键

- **多行输入**：`Shift+Enter` / `Alt+Enter` / `Ctrl+J` 换行，`Enter` 发送；支持跨行 `↑/↓` 移动光标与按项目目录持久化的整条历史回溯（`.forkagent/input-history.jsonl`）。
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
1. **`react`（默认）**：标准 `Reason → Tool → Observe` 单循环，响应最快，适合日常问答与快速修改。
2. **`plan-execute`**：Planner 先生成结构化步骤清单 → Executor 逐项推进 → 某步工具报错时自动触发 Re-planner 修订剩余步骤。
3. **`reflexion`**：Actor 产出初版 → Critic（小脑）按 1~10 打分挑刺 → 未达阈值将根因浓缩为反思记忆喂给下一轮 Actor 重写。支持参数：
   ```text
   /pattern reflexion --max-iters 3 --threshold 8 重构错误处理与边界校验
   ```
4. **`workflow`（Deterministic Tool Use）**：基于零依赖 YAML 驱动固定流水线，`tool`/`shell`/`gate` 节点**全程不经过 LLM、零幻觉可复现**，仅在显式 `llm` 节点调用模型。

### 编写自定义确定性工作流
在项目 `.forkagent/workflows/<名称>.yml` 新建文件即自动发现（内置示例见 `workflows/repo-check.yml`）：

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

交互式运行：`/pattern workflow repo-check 提交前检查`；无头/CI 运行：`bun start -- --pattern workflow -p "repo-check"`。

---

## 3. 规划、设计拷问与权限边界（`/mode` · `/plan` · `/grill-me` · `/proceed`）

- **三种权限模式**：
  - `/mode auto`（默认）：自动执行工具（仍受 `bash-guard` 高危黑名单与 `permissions.deny` 规则保护）。
  - `/mode plan`（只读规划）：放行 `read` / `grep` / `glob` / 语义索引与只读 `bash`，硬拦截写操作。
  - `/mode ask`（逐次审批）：写文件前展示内联彩色 Diff，询问 `y 同意一次 / p 改范围放行 / a 本会话放行 / s 跳过 / q 结束本轮`。
- **声明式权限引擎（`/permissions`）**：
  - 支持在 `forkagent.yml` / `forkagent.local.yml` 中配置 `permissions.allow` / `permissions.deny`（如 `bash(bun test*)`、`write(docs/)`、`read(.env*)`），自动归一化项目内外路径防止绝对路径与 `./` 绕过；
  - 交互式终端命中 `deny` 规则时弹出人工判定（`y` 同意一次 / `p` **修改同意路径范围**，如将 `xxx/xx1` 改为 `xxx` 放行整个目录 / `s` 跳过 / `q` 结束本轮）；
  - 子命令：`/permissions [list | allow <规则> [--save] | deny <规则> [--save] | remove <规则> [--save] | check <工具> [目标] | report [--tool write|edit|read] | log [N] | reset [--all]]`（均支持全层级 Tab 补全）。
- **行内 `@file` / `@dir/` 路径引用**：
  - 输入 `@` 自动补全工作区文件与文件夹（选文件夹 `@src/` 不加空格无缝逐层钻取，输入 `@.` 显示隐藏项，支持 `@../` 与 `@~/`）；
  - 发送前自动预装载小文件内容与目录一级清单（强制经由权限引擎读检查，命中 `deny` 同样弹出人工判定）。
- **Plan → Proceed 闭环**：
  - `/plan <任务>`：进入只读调研并输出方案，自动按「会话 ID + 节点 ID」隔离落盘至 `.forkagent/plans/`；
  - `/grill-me <需求>` 或 `/plan /grill-me <需求>`：一次只问一个关键设计问题，弹出支持**鼠标点击 + `↑/↓` + 自定义输入**的选择题卡片，逐步收敛后再出最终方案；
  - `/proceed [--ask] [文件名] [补充范围]`（别名 `/plando` / `/go`）：批准方案、解除只读并立即按计划执行（支持 Plan 文件名 Tab 补全）；执行完毕标记 `done` 并保留 12 小时供复盘，未理睬/已拒绝方案默认 3 天后自动清理。
  - `/plan list` / `/plan reject` / `/plan clean`：查看、拒绝或清空方案。
- **首轮意图清晰度门禁（Intent Gate · `/gate`）**：
  - 在交互式终端的会话首轮遇到非琐碎需求时，小脑自动快速判定意图清晰度（超时或异常兜底直放）：`clear` 直接执行；`ambiguous` 回显复述并弹出 1 题澄清卡片，把你的选择拼回需求后再开跑；`vague-risky`（高模糊或含删除/强推/重置等高风险动作）建议一键转入 `/grill-me` 只读逐题拷问。
  - 运行时可通过 `/gate [status|on|off|strict]` 实时切换（仅当前会话生效）；持久化请在 `forkagent.yml` 配置 `agent.intent_gate: auto | off | strict`（默认 `auto`）。

---

## 4. 持久自治目标循环（`/goal` · 别名 `/task`）

用于需要多轮接力直到彻底交付的复杂任务（与 `/pattern` 解耦，专注于外层持久迭代与验收闭环）：

```text
# 挂载内置 feature-delivery 技能（自动继承 verify="bun test"、12 轮上限与 3 条 DoD）
/goal $feature-delivery 为 ForkAgent 补齐导出 CSV 能力

# 手动指定硬验收命令与最大轮次
/goal --verify "bun test" --max-rounds 10 修复并发竞态并补齐单测

# 查看台账、查看详情、清空记录
/goal list
/goal show [文件名前缀]
/goal clean
```

- 每轮自动检查上下文预算并在超阈值时触发小脑无损压缩防爆窗；
- 大脑输出 `<GOAL_DONE>` 后，依次通过 `--verify` **硬命令门禁** 与 Skill 声明的 `done_criteria` **小脑软验收门禁**，任意一项未通过自动驳回并喂回具体缺项继续修复；
- 随时按 `Ctrl+C` 安全刹车并保留已有进度。

---

## 5. 工作区后悔药与内联 Diff（`/undo` · `/diff` · `/rewind` · `/snapshots` · `/restore`）

内置 `workspace-snapshot` Hook 会在 `write` / `edit` / `bash` 改文件前后自动记录轻量快照（Git 仓走独立隐藏 ref，绝不污染 `HEAD` 和 `git status`；非 Git 目录自动回退文件副本），并在审批与编辑完成后即时展示终端内联彩色 Diff：

| 命令 | 说明 |
| :--- | :--- |
| `/diff [fromId] [toId]` | 无参自动展示最近一次 AI 改动（或未捕获工作区改动）的彩色 unified diff |
| `/undo [N]` | 一键回滚最近 `N` 步文件改动（默认 1 步） |
| `/rewind <ID\|标签\|root> [--force]` | **对话节点 + 工作区快照同步回溯**（自动检测未归档手改防误覆盖，加 `--force` 强制还原） |
| `/restore <快照ID>` | 还原到任意历史快照点（支持 `/undo` 后前进救回，带 Tab 补全） |
| `/snapshots [clean]` | 列出所有快照（含 `+A ~M -D` 统计与触发工具）或清空 |

---

## 6. 零依赖语义代码导航

ForkAgent 内置 3 个只读并发语义工具（支持 TS/JS/Python/Go/Rust/Java，带 `mtime+size` 增量缓存，在 `/mode plan` 下天然可用）：

- **`code_outline`**：提取文件/目录的类、函数、方法、接口、类型及精确起止行号，读大文件前先看大纲。
- **`find_symbol`**：跨仓库定位符号定义，精确匹配优先排序。
- **`find_references`**：跨文件区分 **Definitions / Imports / References**，自动跳过注释与字符串，并标注每处调用所在的外层函数/类。

---

## 7. 树形会话、上下文管理与无损压缩

所有会话以树形 JSONL 保存在 `.forkagent/sessions/`（默认保留 3 天）。每个消息节点都是只追加不覆写的，像 Git 提交一样支持分叉、回退与压缩。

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
| `/context [detail]` | 查看当前会话上下文窗口占用（优先显示 API 实测值 + 本地明细估算）、15% Slack 健康度与已挂载 Skill / MCP / 工具 Schema 占用 |
| `/usage [reset]` | 查看当前会话累计 Token 消耗、TTFT/耗时瓶颈三段剖析、今日费用聚合与当前窗口占用（`reset` 仅清零累计计数器，不破坏窗口占用） |
| `/think [-s] [level]` | 查看或切换当前模型的思考级别层次（按模型 ID 维度全局记忆，`-s` 仅本会话生效；别名 `/reasoning`） |
| `/compact [保留重点]` | 由小脑无损浓缩早期对话并保留最近几轮（原完整历史保留在 `/tree`，随时可 `/checkout` 回溯） |
| `/mcp [use <名>\|off [名]]` | 查看 MCP 状态，或按会话按需挂载/卸载指定 MCP Server（支持配置 `lazy: true`） |

### 7.2 `/clear` vs `/new` vs `/compact` 怎么选？

| 需求场景 | 推荐命令 | 原对话会丢吗？ | 对上下文窗口 & `/usage` 的影响 | 如何回到之前状态 |
| :--- | :--- | :--- | :--- | :--- |
| 同一任务想从零换个问法，但保留原尝试方便对比 | **`/clear`** | **不会**（留在当前会话 `/tree`） | 窗口立即回落空上下文估算；累计 `/usage` 保留 | `/tree` 查节点 ID → `/checkout <ID>` |
| 切换到完全不相关的新任务 | **`/new [标题]`** | **不会**（旧会话已落盘保存） | 切到新会话文件，窗口与累计 `/usage` 全部归零重算 | `/sessions` → `/resume <旧ID>` |
| 对话很长、窗口快满，但想带着前文结论继续做 | **`/compact [重点]`** | **不会**（追加压缩节点，旧历史仍在 `/tree`） | 窗口立即回落为压缩后估算，下一轮对齐 API 实测 | `/tree` 找到压缩前节点 → `/checkout <ID>` |

> **上下文窗口读数说明（底栏 / `/context` / `/usage`）**：
> - **执行中与轮末**：直接采用模型 API 真实回传的最近一步窗口占用（`prompt_tokens + completion_tokens`，含 System Prompt、历史对话与 Tool Schema），多步 Tool Loop 不会跨步虚高。
> - **退出恢复与切分支**：每轮最终回复节点会自动持久化真实 `windowTokens`，下次 `-s` / `/resume` / `/checkout` / `/fork` 回来直接还原精确值（标记为 `API 实测`）；旧会话或刚执行 `/clear` / `/compact` / `/new` 时自动回退为本地明细估算，发一轮消息后即刻对齐真实值。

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

## 8. 技能、三轨触发与可持久化自学习

- **四级发现（支持外部技能库）**：内置 `skills/`、外部扩展 `skills.extra_dirs`（在 `forkagent.yml` 配置，支持 `~` 与软链，如 `~/.agents/skills/tools`）、全局 `~/.forkagent/skills/`、项目 `skills/`（同名项目优先）。
- **统一三轨触发与 4 层感知**：
  1. **`$` 主通道（行内）**：输入 `$` 弹出纯技能列表（按自适应学习热度置顶常用技能），如 `$feature-delivery`；
  2. **`@` 兼容通道（行内）**：除 `@subagent` 与 `@file`/`@dir/` 外，同步兼容 `@技能名`（标注 `[skill]`）与 `@skill:` 过滤；
  3. **`/` 命令与自然语言**：`/skill <名>` 多轮粘性挂载（`/skill off` 卸载并自动记纠偏反馈）、`/技能名` 行首快捷调用；首轮空问「帮我看看用什么技能来做」「有哪些技能」触发 **L0 0ms 交互式技能选择卡片**（0 token 不调大脑）；技能数超过 `skills.router_threshold` 自动启用「本地粗筛 + 自学加权 + 小脑精准装配」。
- **可持久化、防一根筋、可复制的自学习引擎（`AdaptiveLearner`）**：
  - **双层作用域 + CLI 环境感知**：项目层 `<cwd>/.forkagent/adaptive-routing.json`（2x 权重）+ 全局层 `~/.forkagent/adaptive-routing.json`（1x 权重）隔离防串台；自动识别当前项目技术栈（`bun`/`node`/`typescript`/`go`/`rust`/`python`/`git`）优化冷启动；
  - **防一根筋机制**：14 天半衰期自然衰减、技能连续失败 ≥ 2 次触发熔断降权、快车道欠拟合带 7 天冷却恢复，绝不永久锁死；
  - **实战沉淀与便携管理**：
    - `/learn [主题]` / `/learn -u <旧技能名>`（加 `-g` 写全局）：从对话提炼或增量更新 Skill（复杂多步成功回合结束后自动给出 1 行非侵入提示）；
    - `/learn stats`：查看 CLI 环境栈、双层路径、高频技能成功率/熔断状态与路由纠偏统计；
    - `/learn pin <名>` / `/learn mute <名>` / `/learn unpin <名>`：随时人工置顶/屏蔽/恢复自动学习；
    - `/learn export [路径.json] [--project|--global]` & `/learn import <路径.json> [--replace] [--global]`：导出/无损合并导入**脱敏便携学习包**（不含密钥与本机绝对路径，可跨机与团队复制）；
    - `/learn reset [--project|--global]`：一键重置学习账本。
- **内置 P0 工程技能**：默认附带 `diagnosing-bugs`（系统排障）、`tdd`（垂直切片红绿循环）、`codebase-design`（深度模块设计）、`grilling`（设计树分轮拷问，仅手动触发）、`handoff`（脱敏跨会话交接，仅手动触发）、`feature-delivery`、`git-commit-review`、`skill-creator`。
- **`SKILL.md` Frontmatter 扩展字段**：支持 `allowed_tools`、`verify`、`max_rounds`、`done_criteria`、`pattern`、`disable_model_invocation`（设为 `true` 时仅允许用户显式调用，零上下文占用）。

---

## 9. 调试、配置与热更新

- `/debug [on|off]`：单步上下文调试模式，每次调用 LLM 与执行工具前暂停，按 `Enter` 下一步、`m` 展开完整消息、`c` 放行本轮、`q` 中止。
- `/config`：查看生效配置文件、权限模式、执行范式、模型、Skills、工作流与会话路径。
- **双层防死循环护栏（Loop Guard）、同错升维与成本路由**：
  - 内置三项自动熔断保护（触发即追加一次无工具收尾总结并明确提示原因）：**重复调用熔断**（相同 `tool + args` 近窗重复 ≥ 3 次）、**连续报错熔断**（连续 5 步工具全部报错）、**无进展空转熔断**（基于信息增益判定：连续 6 步既无成功写入、又无任何新的非空工具输出时自动收尾，正常多步只读调研/验证绝不误杀）；同类报错连续 2 次触发 L1 根因诊断指令，第 3 次升至 L2 强制换路/回滚；
  - 支持快慢车道双控路由（`routing`，纯概念问答/翻译/元咨询走 `chat_only` 无工具极速档消灭工具惯性）、备用模型容灾（`fallback`）与日预算熔断（`budget`），可通过 `bun run eval` 离线回归评测路由准确率与成本/延迟收益；
  - **SQLite FTS5 记忆全文检索 + 每轮自动召回**：内置记忆库自动启用 FTS5（`unicode61`）BM25 排序与中文多词互补召回，每轮自动将高相关长期记忆只读注入上下文（不污染会话历史）；
  - **长任务桌面完成通知**：单轮耗时 ≥ 15s 或 `/goal` 结束时自动触发跨平台系统通知（macOS `osascript` / Linux `notify-send`，CI/测试/非 TTY 自动静默，可设 `FORKAGENT_NOTIFY=0` 关闭）；
  - `forkagent.yml` 的 `agent.max_steps`（默认 `50`）作为单轮绝对步数硬顶兜底，避免正常多步开发被误杀，同时保持 `researcher`（10）/ `reviewer`（8）/ `coder`（30）等子代理步数语义精确不变。
- `/model` / `/fast-model` / `/model-detection` / `/prompt` / `/plugin` / `/hooks` / `/tools`：运行时查看、能力探测与热切换。
  - `/model-detection [show|list|reset] [模型ID] [--deep] [--force]`：按纯模型名探测并持久化能力档案（`~/.forkagent/model-profiles.json`，跨提供商复用），自动调优工具下发、思考档位、视觉拦截、小脑路由与压缩阈值；重复探测默认先展示旧档案并要求确认。
- 修改保存 `forkagent.yml`、`AGENTS.md`、`prompts/*.md`、`themes/*.yml` 后**无需重启，下一轮自动热更新**。

---

## 10. 无头模式与多端接入

- **CI / 脚本单次执行**：`bun start -- -p "任务"`（可组合 `--pattern`、`--mode`、`-m`）。
- **stdio JSON-RPC 2.0**：`bun start -- --rpc`（供 IDE / 桌面端集成）。
- **HTTP/SSE + Web UI**：`bun start -- --serve [port] [--token <secret>]`，浏览器打开即用（支持会话侧栏、Markdown 渲染、贴图上传、模型/Prompt 切换与分支树分叉）。详见 [RPC_GUIDE.md](./RPC_GUIDE.md)。
