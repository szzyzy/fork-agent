---
name: skill-creator
description: 当用户要求“创建一个新 skill”、“把这个流程沉淀成 skill”或“教 Agent 学会某个固定工作流”时触发，按 ForkAgent 标准目录与 Frontmatter 规范生成 SKILL.md。
---

# ForkAgent Skill 编写与沉淀指南

当用户希望把某个套路、SOP 或排查经验沉淀为可复用 Skill 时，按以下步骤执行：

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
4. **落盘并验证**：
   - 用 `write` 写入目标 `SKILL.md`（若同名技能已存在，先 `read` 旧版再融合更新，不要丢失已有步骤）；
   - 告知用户新技能路径与触发方式（保存后会自动热发现，可用 `/skills` 查看或直接用 `$<name>` 立即测试）。
