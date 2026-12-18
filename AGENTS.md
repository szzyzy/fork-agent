# ForkAgent 开发指南（AGENTS.md）

## 1. 架构与核心接线地图（改功能防漏闭环）
- **扩展点优先（少改核心循环）**：新能力优先走 `HookManager` / `PluginKernel` / `PatternRegistry` / `ToolRegistry` / YAML 工作流增量挂载，仅通用底层能力下沉内核，禁止往 `loop.ts` / `repl.ts` 堆砌特化补丁。
- **零第三方运行时依赖 & 无环分层**：Bun + TypeScript；严格单向依赖 `llm/` → `tools/` / `session/` / `snapshot/` → `agent/` / `plugin/` → `cli/` / `rpc/`（根层 `src/logger.ts`、`src/paths.ts` 零向上依赖）。
- **新增配置 / 能力必查 5 处主入口**：
  1. 配置解析：`src/config/{types,yaml-loader}.ts` + `src/config.ts`
  2. 运行时装配：`src/cli/bootstrap.ts`
  3. 交互端：`src/cli/repl-turn-pipeline.ts` / `src/cli/slash-handlers/` / `src/cli/commands/specs-*.ts`
  4. 无头端：`src/cli/headless.ts` / `src/cli/headless-goal.ts`
  5. 服务与桌面端：`src/rpc/engine.ts` / `src/rpc/web-ui/`

## 2. 高频硬门禁与暗坑（违反即挂单测或破坏体验）
- **代码质量门禁（`tests/code-quality.test.ts`）**：同逻辑块禁 `≥3` 分支 `if/else if`（改表驱动/卫语句）；`src/` 禁 `process.exit()`；非 CLI 核心层禁裸 `console.*`（用 `createLogger`）；新增源码文件 `≤850` 行、存量大文件只减不增。
- **运行态存储红线**：全部运行态数据统一走 `src/paths.ts` 落盘至 `~/.forkagent/projects/<id>/` 与 `~/.forkagent/logs/`，**绝不在用户项目目录自动创建 `.forkagent/`**；兼容已有磁盘格式（新字段给默认值）。
- **内嵌资源门禁**：凡新增 `prompts/`、`themes/`、`workflows/`、`docs/` 文件，**必须同步注册到 `src/embedded-assets.ts`**，否则单文件构建门禁必挂。
- **核心正交边界**：`/mode`、`/prompt`、`/pattern`、`/goal` 独立正交；运行态异常交 `src/agent/error-analyzer.ts`，不得崩溃进程。

## 3. 验证、自检与交付门禁
- **命令环境**：非登录 shell 先 `export PATH="$HOME/.bun/bin:$HOME/.nvm/versions/node/v25.7.0/bin:$HOME/.nvm/versions/node/v18.20.8/bin:$PATH"`。
- **提交前 4 项闭环自检**：① 上述 5 处入口是否全接线闭环（禁只写模块+单测）；② 有无边界 Bug 或漏透传；③ 有无可简化优化点；④ 发现问题当场修完并补回归测试再提交。
- **必跑验证**：`bun run typecheck && bun test` 全绿；改 CLI 参数/斜杠命令须实跑冒烟验证。
- **提交与双端推送**：中文精炼 commit（基于实际代码变更，禁照搬口语）+ 同步更新 `CHANGELOG.md`；推送统一走 `sync-push.sh`（Gitee SHA-1 + GitHub SHA-256 异构同步）。
