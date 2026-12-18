# ForkAgent 项目规范（AGENTS.md）

## 1. 架构与编码铁律（`tests/code-quality.test.ts` 自动门禁）
- **零三方运行时依赖**：Bun + TypeScript，核心底层模块手写可控；优先通过插件 / Pattern / YAML 工作流等扩展点增量接入，少改核心循环（详见 `docs/PLUGIN_DEV.md`、`docs/MCP_GUIDE.md`、`docs/SUBAGENT_GUIDE.md`、`docs/RPC_GUIDE.md`）。
- **严格无环分层**（禁反向依赖）：`llm/` → `tools/` / `session/` / `snapshot/` → `agent/` / `plugin/` → `cli/` / `rpc/`（根层 `src/logger.ts`、`src/paths.ts` 零向上依赖）。
- **正交解耦**：`/mode`、`/prompt`、`/pattern`、`/goal` 独立正交，不将 `/pattern` 与 `/goal` 强耦合嵌套。
- **Anti `if/else` 链**：同逻辑块禁止 `≥ 3` 分支 `if / else if` 链或巨型 `switch`；改用表驱动（`Map`/`Record`/`SPECS[]`）、策略注册表或扁平卫语句早返回（简单二选一保持 `if/else`）。
- **弹性与统一日志**：
  - `src/` 禁止直接调用 `process.exit()`（统一设 `process.exitCode` 走 `finally`）；
  - 非 CLI 核心层禁止裸调用 `console.*`，统一使用 `src/logger.ts`（`createLogger("scope")`）；
  - 运行态异常不得崩溃进程，统一交 `src/agent/error-analyzer.ts` 分级诊断。
- **磁盘兼容红线**：运行态数据统一收口在 `~/.forkagent/`（`src/paths.ts`），不得破坏已有磁盘格式，新增字段一律提供向后兼容默认值。

## 2. 验证与提交门禁（改完必做）
- **提交前 4 项闭环自检**：`git commit` 前必须自查：① 是否真正端到端闭环（REPL / `-p` / RPC / `bootstrap.ts` / `config.ts` 主入口全接线，禁止只写模块和单测）；② 有无边界 Bug 或漏透传；③ 有无可简化优化点；④ 发现问题当场修完并补回归测试再提交。
- **验证命令**：每次修改跑 `bun run typecheck && bun test` 全绿；凡改 CLI 入口/命令/REPL 须实际运行被改动的参数或斜杠命令冒烟验证；新增命令/参数同步补全 Tab 补全与文档。
- **Git & Changelog**：中文提交，commit message 基于实际问题与代码变更客观精炼编写（严禁照搬口语对话），同步更新根目录 `CHANGELOG.md`；发版流程见 `docs/RELEASE.md`。
