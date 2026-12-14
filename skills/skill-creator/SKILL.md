---
name: skill-creator
description: 当用户要求“创建一个新 skill”、“更新/修订某个旧 skill”、“把这个流程沉淀成 skill”或“教 Agent 学会/改进某个固定工作流”时触发，按 ForkAgent 标准目录与 Frontmatter 规范创建或增量修订 SKILL.md。
---

# ForkAgent Skill 编写与更新指南

## 一、创建新 Skill
1. **确定作用域与命名**：
   - 项目专属技能写入 `skills/<kebab-case-name>/SKILL.md`；
   - 跨项目通用技能写入 `~/.forkagent/skills/<kebab-case-name>/SKILL.md`。
   - 技能名统一使用简短英文 `kebab-case`（如 `docker-deploy`、`api-debug`）。
2. **编写精准的 YAML Frontmatter（上下文指针原则）**：
   - 必填 `name` 与 `description`；`description` 是常驻上下文的**触发指针（Context Pointer）**，每轮都消耗注意力，必须遵守三条纪律：
     - **关键词前置**：开篇直说“做什么 + 何时触发”；
     - **一分支一触发**：每个独立触发场景写清一次，去掉同义词堆砌；
     - **不重复正文废话**：只留路由所需的最小辨识信息。
   - **区分自动路由与仅手动调用**：
     - 通用方法论/高频规则（如 `tdd`、`diagnosing-bugs`）保持默认，允许渐进式披露与小脑自动路由；
     - 仅应由用户显式发起的流程（如 `handoff`、`grilling`）设置 `disable_model_invocation: true`，不占默认索引也不参与自动路由，仅通过 `/skill`、`/技能名` 或 `$技能名` 触发。
   - 可选治理字段：`allowed_tools: [read, bash]`、`verify: "bun test"`、`max_rounds: 10`、`done_criteria: [...]`、`pattern: "plan-execute"`。
3. **组织信息层级与渐进式披露（Progressive Disclosure）**：
   - **主文件 `SKILL.md`**：只放所有分支都必须遵守的有序步骤与核心约束，同类规则就近聚合（Co-location），避免冗长摊大饼导致注意力稀释。
   - **下沉按需参考**：只有部分分支才需要查阅的示例、清单、脚本统一放入同目录的 `references/`、`scripts/` 或 `assets/`，在主文件用简短指针说明「何时用 `read` 读取」；ForkAgent 会在装配时自动扫描并注入附带资源清单。
   - **去敏与泛化**：不要写死一次性临时路径、明文密码或私有 Token。

## 二、更新旧 Skill（增量修订原则）
当用户要求“更新某个旧 skill”或发现现有技能步骤过时/有坑时：
1. 先用 `read` 读取原 `SKILL.md` 全文，理解现有结构与仍有效的步骤。
2. **优先用 `edit` 做精准局部修订**（增补避坑点、更新触发 `description`、修正过时命令），避免用 `write` 整文件覆写误删旧经验。
3. 更新完成后，简明汇报改动摘要与文件路径（保存后会自动热重载生效）。
