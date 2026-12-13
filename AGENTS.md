# ForkAgent 项目规范（AGENTS.md）

本文件会被 ForkAgent 启动时自动发现并注入 System Prompt（修改保存即自动热更新）。

## 工程原则
- **技术栈**：Bun + TypeScript，核心能力坚持**零第三方运行时依赖**，重在手写吃透底层原理（SSE、Tool Loop、YAML 解析、树形 JSONL、MCP 等）。
- **无环分层**：`llm/`（协议层） → `tools/`（工具层） / `session/`（会话层） → `agent/`（引擎层） → `cli/`（表现层），禁止反向依赖。
- **验证命令**：修改代码后务必运行 `bun test` 确保全部单元测试通过。

## 协作与 Git 约定
- 每个独立功能或阶段完成后使用**中文**提交 `git commit`，阶段里程碑打 `stage-N` 标签。
- 每次代码变更同步更新根目录 `CHANGELOG.md`（按日期倒序，分新增/优化/修复）。
