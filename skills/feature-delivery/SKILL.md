---
name: feature-delivery
description: 端到端功能开发、主程序接线、单测全绿与 CHANGELOG 交付闭环（配合 /goal $feature-delivery 使用）
verify: "bun test"
max_rounds: 12
done_criteria:
  - 核心功能已完整实现并接入主程序入口/REPL/插件（不存在孤立未接线代码）
  - 已为新增或修改的核心逻辑补齐单元测试且 bun test 全部通过
  - 已按约定同步更新根目录 CHANGELOG.md
---

# 功能交付标准 SOP（配合 `/goal $feature-delivery`）

1. **先摸清现状**：优先用 `glob` / `grep` / `read` 并行只读定位相关模块与分层边界，遵守项目无环分层与零第三方运行时依赖原则。
2. **完整闭环接线**：写完底层模块后，必须完成 CLI/插件/配置入口的完整接线，绝不留下未接入的孤立代码。
3. **测试与自验**：编写针对性的单元测试，运行 `bun test` 确保 0 失败；若涉及 CLI 斜杠命令，务必通过管道实测命令本身无运行时报错。
4. **文档与收尾**：同步更新 `CHANGELOG.md`，在全部验收项满足后再输出 `<GOAL_DONE>`。
