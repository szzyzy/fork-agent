# ForkAgent 项目规范与二开指南（AGENTS.md）

本文件会被 ForkAgent 启动时自动发现并注入 System Prompt（修改保存即自动热更新），同时作为人类贡献者与 AI 协作二开的统一依据。

## 1. 工程原则与分层架构
- **技术栈**：Bun + TypeScript，核心能力坚持**零第三方运行时依赖**，手写透明可控的底层模块（SSE、Tool Loop、YAML 解析、树形 JSONL、MCP、语义索引、工作区快照、文档服务、自升级引擎等）。
- **严格无环分层**（禁止反向依赖）：
  - `llm/`（协议层）→ `tools/` / `session/` / `snapshot/`（基础能力层）→ `agent/` / `plugin/`（引擎与插件内核层）→ `cli/` / `rpc/`（表现与接入层）。
- **核心正交解耦约定**：
  - 权限边界（`/mode`）、角色人设（`/prompt`）、单轮执行范式（`/pattern`）、多轮持久验收目标（`/goal`）保持正交独立，**不将 `/pattern` 与 `/goal` 强耦合嵌套**，各自解决不同形态任务。
- **控制流与分支复杂度规范（Anti `if/else` 链，由 `tests/code-quality.test.ts` 自动门禁）**：
  - **硬阈值**：同一逻辑块出现 **≥ 3 个分支的 `if / else if` 链**，或巨型 `switch` 内嵌大段业务逻辑时，**必须重构，禁止继续追加 `else if`**。
  - **优先替代方案**：
    1. **表驱动（`Map` / `Record` / 规格数组 `SPECS[]`）**：适用于参数解析、命令路由、类型/状态映射（参考 `src/cli/args.ts`）；
    2. **策略注册表（`{ match, run }[]`）**：适用于带条件谓词的模式分发（参考 `src/cli/entry-commands.ts`、`src/cli/bootstrap.ts`）；
    3. **卫语句早返回（Early Return）**：适用于前置校验与边界拦截，用扁平 `if (!ok) return;` 替代嵌套 `else`。
  - **豁免边界**：独立的扁平卫语句校验不计入 `if/else` 链；简单的 2 分支二选一保持 `if / else` 即可，不强行建表。
- **CLI 斜杠命令命名空间纪律（防顶层命令膨胀）**：
  - 同一业务域只暴露 **1 个顶层主命令 + 子命令**（如 `/project [list|disk|show|clean|migrate]`、`/plan [list|reject|clean]`、`/goal [list|show|clean]`、`/subagent [...]`），**禁止**为同一领域的每个动作平铺新建 `/foo-show`、`/foo-clean`、`/foo-migrate` 等顶层命令；
  - 如需兼容历史别名，仅在 `aliases` 或 handler 映射中静默兼容，不污染顶层 `/` 补全列表。
- **运行态弹性、统一日志与小脑诊断铁律（由 `tests/code-quality.test.ts` 自动门禁）**：
  - `src/` 下**禁止直接调用 `process.exit()`**，所有退出路径统一设置 `process.exitCode` 并走正常 `finally` 资源释放；
  - 非 CLI 核心引擎层（`llm/`、`tools/`、`session/`、`snapshot/`、`memory/`、`lsp/`、`mcp/`、`subagent/`、`eval/`、`agent/`、`plugin/kernel.ts`、`rpc/{engine,http-server,stdio-server}.ts`、`index.ts`）**禁止裸调用 `console.*`**，所有诊断/告警/异常日志统一通过 `src/logger.ts`（`createLogger("scope")`）输出至 `stderr`（自动脱敏、级别可控、支持 `FORKAGENT_LOG_LEVEL`/`FORKAGENT_LOG_FILE` JSONL 落盘，绝不污染 `--rpc` 与 `-o json` 的 `stdout` 协议流）；
  - REPL / `/goal` / `--serve` / `--rpc` 运行中任何异常不得导致进程崩溃，统一交由 `src/agent/error-analyzer.ts` 分级处理（认证/网络/限流/余额 0ms 规则秒判防雪崩，其余异常由小脑 `fastModel` 介入分析根因与恢复建议）。

## 2. 二次开发扩展点（按推荐优先级）
优先通过扩展点增量接入，尽量少改动核心循环：
1. **Mini-Cordis 插件（最推荐）**：放 `plugins/*.ts` 或 `~/.forkagent/plugins/*.ts`，用 `definePlugin` 声明，通过 `ctx.registerTool` / `registerHook` / `registerCommand` / `registerPattern` / `provide` 挂载能力；开发期用 `/plugin reload <名>` 绕过 ESM 缓存秒级热重载，详见 `docs/PLUGIN_DEV.md`。
2. **自定义执行范式（Agent Pattern）**：内置位于 `src/agent/patterns/`（`react` / `plan-execute` / `reflexion` / `workflow`），外部通过 `ctx.registerPattern()` 注册，实现 `AgentPattern.run(): AsyncGenerator<PatternEvent>` 即可天然复用 REPL 流式渲染、工具展示、`/debug` Hook 与 `Ctrl+C` 中断。
3. **确定性 YAML 工作流**：在 `workflows/*.yml` 或 `.forkagent/workflows/*.yml` 声明 `tool` / `shell` / `gate` / `llm` 节点，零幻觉直调工具，可用 `--pattern workflow -p "<名>"` 无头运行。
4. **Skills / Prompts / Themes / Hooks 热扩展**：
   - `skills/<name>/SKILL.md`（Frontmatter 支持 `allowed_tools`、`verify`、`max_rounds`、`done_criteria`、`pattern`）；
   - `prompts/<name>.md`、`themes/<name>.yml`、`hooks/*.ts`（`defineHook`），均免重启热发现。
5. **外部生态接入**：MCP 服务器（stdio / Streamable HTTP）与外部 CLI Subagent（`claude`/`codex`/`gemini`/自定义）统一在 `forkagent.yml` 配置，详见 `docs/MCP_GUIDE.md`、`docs/SUBAGENT_GUIDE.md`、`docs/RPC_GUIDE.md`。

## 3. 验证与质量门禁（改完必做）
- **提交前闭环自检（硬性门禁）**：凡修改、新增功能或较大改动，在 `git commit` 之前**必须先自查四件事**：① 实现质量与是否真正端到端闭环（REPL / `-p` / RPC / `bootstrap.ts` / `config.ts` 主入口是否全部接线，禁止只写模块和单测）；② 是否存在边界 Bug 或漏透传；③ 是否有可简化的调整优化点；④ 发现问题当场修完并补端到端回归测试后，再提交 commit。
- **单元测试**：每次修改后务必运行 `bun test` 确保全部用例通过；新增模块或修复 Bug 须同步补齐 `tests/*.test.ts`。
- **CLI 端到端冒烟**：凡修改 `src/cli/repl.ts`、`src/cli/commands.ts` 或 `src/index.ts`，除 `bun test` 外**必须实际执行被改动的 CLI 参数或斜杠命令**（例如 `printf '/help\n/pattern\n/exit\n' | bun run src/index.ts`），防止漏导入或运行时 `ReferenceError`。
- **文档同步**：新增命令/参数须同步补齐 `src/cli/commands.ts` Tab 补全、`README.md` / `docs/USER_GUIDE.md`（本地可通过 `npm run start -- --doc` 实时预览）。

## 4. 开源发布与升级规范（GitHub Releases）
- **升级源解析顺序**：`FORKAGENT_GITHUB_REPO` 环境变量 > `forkagent.yml` 的 `update.github_repo` > 自动识别 `git remote origin` 的 `github.com/<owner>/<repo>` > 回退标准 Git 分支升级。
- **标准发版流程**：
  1. 更新 `package.json` 的 `version`（SemVer）并核对 `CHANGELOG.md`；
  2. 运行 `bun test` 全绿（可选 `bun run build` 本地验证单文件编译）；
  3. 中文提交后打标签并推送：`git tag vX.Y.Z && git push origin main --tags`；
  4. `.github/workflows/release.yml` 自动跑测试并跨平台编译发布 macOS（arm64/x64）、Linux（x64）、Windows（x64）单文件二进制至 GitHub Releases，客户端通过 `--upgrade` / `/upgrade` 即可原子升级与一键 `rollback`。
- **升级兼容红线**：任何升级改动不得破坏已有 `~/.forkagent/`（偏好、升级状态）与 `.forkagent/`（树形 JSONL 会话、长期记忆、Plan、Goal、快照）磁盘格式，新增字段一律提供向后兼容默认值。

## 5. 协作与 Git 约定
- 每个独立功能或阶段完成后使用**中文**提交 `git commit`，阶段里程碑打 `stage-N` 标签，正式发版打 `vX.Y.Z` 标签。
- **Commit 信息规范**：提交信息必须基于**实际解决的问题与代码变更**编写（客观、精炼的工程化中文描述，如 `feat(scope): 简明描述` 或 `修复/优化/新增 + 模块与问题`），**严禁直接照搬用户与 Agent 的口语化对话内容**作为 commit message。
- 每次代码变更同步更新根目录 `CHANGELOG.md`（按日期倒序，分新增/优化/修复）。
