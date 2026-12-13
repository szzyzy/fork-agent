# 贡献指南（Contributing to ForkAgent）

感谢关注并参与 **ForkAgent** 开发！为了让项目保持轻量、透明与高质量，提交 PR 前请阅读以下约定。

---

## 1. 核心架构红线

1. **零第三方运行时依赖**：所有核心能力基于 Bun + TypeScript 原生 API 实现，请勿在 `package.json` 引入运行时 npm 依赖。
2. **严格无环分层**（禁止反向依赖）：
   ```text
   llm/ → tools/ & session/ & snapshot/ → agent/ & plugin/ → cli/ & rpc/
   ```
3. **优先走扩展点**：新增垂直能力优先以 **Plugin**（`plugins/*.ts`）、**Pattern**（`ctx.registerPattern`）、**Workflow**（`workflows/*.yml`）或 **Skill**（`skills/<name>/SKILL.md`）实现，详见 [`AGENTS.md`](./AGENTS.md) 与 [`docs/PLUGIN_DEV.md`](./docs/PLUGIN_DEV.md)。

---

## 2. 本地开发与验证

```bash
# 1. 启动开发模式
bun start

# 2. 运行全量单元测试（提交前必须全绿）
bun test

# 3. 若修改了 CLI 参数或斜杠命令，必须执行管道端到端冒烟验证
printf '/help\n/config\n/exit\n' | bun run src/index.ts

# 4. 预览本地文档中心
bun start -- --doc

# 5. 验证单文件二进制编译
bun run build && ./dist/forkagent -v
```

---

## 3. 提交与 PR 规范

- 新增模块或修复 Bug 须在 `tests/*.test.ts` 补齐单元测试；
- 同步在 [`CHANGELOG.md`](./CHANGELOG.md) 顶部补充改动说明（分「新增」与「优化与修复」）；
- 使用清晰的**中文**提交信息（如 `feat(tools): 新增 ...` / `fix(cli): 修复 ...`）；
- 确保不破坏 `~/.forkagent/` 与 `.forkagent/` 既有磁盘数据的向后兼容性。
