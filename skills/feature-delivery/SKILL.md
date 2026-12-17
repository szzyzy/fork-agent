---
name: feature-delivery
description: 端到端功能开发、主程序接线、单测全绿与 CHANGELOG 交付闭环（配合 /goal $feature-delivery 使用）
verify: "bun test"
max_rounds: 12
done_criteria:
  - 核心功能已完整实现并接入主程序入口/REPL/插件（不存在孤立未接线代码）
  - 已完成提交前四项闭环自检（实现质量/边界 Bug/全入口接线/优化点）并将检出问题当场修复
  - 已通过 bun run typecheck 零错误校验与 bun test 全量测试
  - 已按约定同步更新根目录 CHANGELOG.md
---

# 功能交付标准 SOP（配合 `/goal $feature-delivery`）

1. **先摸清现状**：优先用 `glob` / `grep` / `read` 并行只读定位相关模块与分层边界，遵守项目无环分层与零第三方运行时依赖原则。
2. **完整闭环接线**：写完底层模块后，必须完成 CLI/插件/配置入口的完整接线，绝不留下未接入的孤立代码。
3. **提交前四项闭环自检与即时修复**：提交前逐项核查实现质量、边界 Bug、全入口接线（REPL/`-p`/RPC/`bootstrap.ts`/`config.ts`）与优化点，**发现问题当场修复并补端到端回归测试**。
4. **门禁验证**：运行 `bun run typecheck` 与 `bun test` 确保 0 失败；若涉及 CLI 斜杠命令或参数，必须管道实测命令本身无运行时报错。
5. **文档与收尾**：同步更新 `CHANGELOG.md`，在全部验收项满足后再提交或输出 `<GOAL_DONE>`。
