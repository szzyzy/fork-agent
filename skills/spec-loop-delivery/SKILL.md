---
name: spec-loop-delivery
description: AI-Native Loop 端到端交付 SOP：起草 Spec-First 契约、调用 run_goal 多轮自治验收、用 run_eval 跑沙箱基准对比，并用 capture_eval_case 沉淀 Bad-Case 回归集
verify: "bun test"
max_rounds: 10
done_criteria:
  - Spec 契约已明确定义目标、非目标、verify 硬验收命令与 forbidden_paths 禁改边界
  - 已通过 run_goal 或硬验收门禁验证且无防作弊告警与越界修改
  - 若涉及行为变化或修复典型 Bad-Case，已运行 run_eval 或通过 capture_eval_case 沉淀回归样本
---

# AI-Native Loop 端到端交付 SOP（`$spec-loop-delivery`）

当任务需要从需求契约、自治编码闭环、量化评测到 Bad-Case 回归沉淀全链路推进时，严格按以下 4 步执行：

1. **Step 1 · 起草/校验 Spec 契约（Loop 2 → Loop 1）**
   - 若用户尚未提供 `spec.md`，先在 `.forkagent/specs/<slug>.md` 或 `specs/<slug>.md` 写清 YAML Frontmatter：
     - `verify`：至少包含测试与类型检查（如 `["bun test", "bun run typecheck"]`）；
     - `done_criteria`：2–4 条可客观核验的交付标准；
     - `forbidden_paths`：明确划定不得触碰的历史/敏感路径；
     - `non_goals`：写明本次不做的内容，防止范围蔓延。
2. **Step 2 · 启动自治闭环（Loop 1：`run_goal`）**
   - 调用 `run_goal(spec_file="<path>")` 交由 `GoalEngine` 自动完成“编码 → 多门禁硬验收 → 防作弊扫描 → 禁改边界守卫 → 证据驱动 DoD 软验收 → 同错自动 Checkpoint 回滚”。
   - 复杂只读调研或独立子模块开发可在闭环内配合 `delegate_subagent` / `parallel_subagents`（写代码传 `worktree: true`）。
3. **Step 3 · 交付卡复盘与量化评测（Loop 1 → Loop 2：`run_eval`）**
   - 向用户呈现 `run_goal` 产出的决策级交付卡（状态、硬验收明细、变更文件分类、回滚记录与需人工拍板的风险点）。
   - 若本次改动影响 Agent 路由、工具编排或核心引擎，调用 `run_eval(action="gold")` 校验基准题目有效性，必要时跑 `run_eval(action="live", filter="...", save=true)` 与基线报告 `compare` 确认无回归。
4. **Step 4 · 沉淀真实 Bad-Case（Loop 3 → Loop 1：`capture_eval_case`）**
   - 若过程中排查出高价值边界 Bug 或收到用户纠偏，主动调用 `capture_eval_case` 将脱敏后的样本沉淀至 `.forkagent/eval-captured/`（团队共享时传 `save_repo: true`）。
