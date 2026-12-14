---
name: git-commit-review
description: 当用户要求“检查改动准备提交”、“写中文 commit 信息”或“做提交前自检”时触发，自动检查 git diff、测试状态与 CHANGELOG 同步情况。
---

# 提交前自检与中文 Commit 工作流

当触发本技能时，按以下 4 步依次执行：

1. **查看变更范围**：使用 `bash` 运行 `git status --short` 和 `git diff --stat`，确认无误入的临时文件或敏感密钥（如 `.env`、`forkagent.local.yml`）。
2. **运行验证测试**：若项目包含 `package.json` 且有 `test` 脚本，运行 `bun test` 确认全部通过。
3. **检查文档同步**：确认根目录 `CHANGELOG.md` 是否已补充本次改动（按日期倒序，分新增/优化/修复）。
4. **输出提交建议**：汇总检查结果，并给出 1 条符合 Conventional Commits 风格的**中文**提交命令（如 `feat(scope): 简明描述`）。提交信息必须基于**实际解决的问题与代码变更**编写，保持客观、精炼的工程化表述，**严禁照搬用户与 Agent 的口语化对话内容**。未经用户明确要求，不要擅自执行 `git push`。
