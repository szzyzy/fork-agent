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
2. **编写规范 YAML Frontmatter**：
   - 必填 `name` 与 `description`（`description` 必须写清**什么时候触发**，方便小脑路由器与渐进式披露精准命中）；
   - 如该技能只应使用特定工具，可声明可选字段 `allowed_tools: [read, bash]`。
3. **组织高密度 SOP 正文**：
   - 按编号步骤写清前置检查、核心命令/操作、验证方式与常见避坑点；
   - **去敏与泛化**：不要写死一次性临时路径、明文密码或私有 Token；
   - 若包含可复用脚本或长参考文档，放入同目录的 `scripts/` 或 `references/`，ForkAgent 会在装配时自动把目录和资源清单注入上下文。

## 二、更新旧 Skill（增量修订原则）
当用户要求“更新某个旧 skill”或发现现有技能步骤过时/有坑时：
1. 先用 `read` 读取原 `SKILL.md` 全文，理解现有结构与仍有效的步骤。
2. **优先用 `edit` 做精准局部修订**（增补避坑点、更新触发 `description`、修正过时命令），避免用 `write` 整文件覆写误删旧经验。
3. 更新完成后，简明汇报改动摘要与文件路径（保存后会自动热重载生效）。
