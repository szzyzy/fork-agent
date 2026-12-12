# Changelog

## [2026-12-12]
### 新增
- 初始化 ForkAgent（Bun + TypeScript）工程结构与 7 阶段学习路线图 `ROADMAP.md`
- Stage 1：实现零 SDK 依赖的 OpenAI 兼容协议流式客户端（`src/llm/sse.ts`、`src/llm/openai-client.ts`、`src/llm/types.ts`）
- Stage 1：实现终端交互式 REPL 与 `-p` 单次执行模式（`src/cli/repl.ts`、`src/index.ts`），支持 `/help`、`/clear`、`/model`、`/history`、`/exit`
- 添加手写 SSE 解析器的单元测试（`tests/sse.test.ts`），覆盖拆包与多字节 UTF-8 边界
