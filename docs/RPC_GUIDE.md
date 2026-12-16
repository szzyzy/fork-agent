# ForkAgent Headless RPC 与多端接入指南（Stage 7）

得益于事件驱动的 `runAgentLoop` 与无环分层设计，ForkAgent 支持以**无头内核（Headless Engine）**形态运行，提供两种零第三方依赖的多端接入协议：

1. **stdio JSON-RPC 2.0（`--rpc`）**：适合 IDE 插件（VS Code / Neovim / Zed）、Electron/Tauri 桌面端、Python/Go/Node 自动化脚本通过子进程管道直连。
2. **HTTP / SSE + 零构建 Web UI（`--serve`）**：适合浏览器直接对话、局域网/本机 Web 前端、飞书/企微/Telegram 机器人桥接。

![Headless RPC and Multi-surface](./assets/multi-surface-rpc.svg)

---

## 1. 模式一：stdio JSON-RPC 2.0（`--rpc`）

```bash
bun run src/index.ts --rpc
```

- **协议格式**：换行分隔的 JSON-RPC 2.0（NDJSON）。`stdout` 严格只输出协议帧，所有日志走 `stderr`。
- **就绪握手**：启动后会立即推送一条单向通知：
  ```json
  {"jsonrpc":"2.0","method":"rpc.ready","params":{"name":"ForkAgent","version":"0.7.0","sessionId":"..."}}
  ```
- **发起流式对话**：向 `stdin` 写入：
  ```json
  {"jsonrpc":"2.0","id":1,"method":"agent.prompt","params":{"prompt":"分析 src/rpc/ 的结构"}}
  ```
- **实时流式事件**：执行期间 `stdout` 实时推送 `agent.event` 单向通知（`step_start` / `reasoning_delta` / `text_delta` / `tool_call_start` / `tool_call_end` / `usage` / `done`），完成后输出带 `"id": 1` 的最终响应。
- **随时中止**：执行期间可随时再向 `stdin` 发送 `{"jsonrpc":"2.0","id":2,"method":"agent.abort"}` 立即中止当前推理与工具调用。

### 支持的全部 RPC 方法

| 方法 | 参数 | 说明 |
| :--- | :--- | :--- |
| `ping` | `{}` | 健康检查 |
| `agent.info` | `{}` | 获取当前模型、权限模式、Prompt Cache 状态、上下文预算、工具清单、插件状态与会话 ID |
| `agent.prompt` | `{ prompt, images?, sessionId?, model?, pattern?, reasoningEffort?, maxSteps? }` | 发起一轮对话并流式推送 `agent.event`，自动落盘到 `SessionTree` |
| `agent.abort` | `{}` | 立即中止当前运行中的轮次 |
| `agent.setModel` / `agent.setFastModel` | `{ model }` / `{ fastModel }` | 热切换当前会话主大脑或小脑模型 |
| `agent.setReasoning` | `{ level, model?, scope? }` | 设置模型思考深度档位（支持会话级或全局） |
| `agent.setPrompt` / `agent.setPattern` | `{ prompt }` / `{ pattern }` | 切换角色人设模板或单轮执行范式 |
| `agent.setPermissionMode` | `{ mode: "auto" \| "plan" \| "ask" }` | 切换无头/Web UI 运行时权限引擎模式（`plan` 只读护栏 / `auto` / `ask`） |
| `cache.status` / `cache.reset` | `{}` / `{ route? }` | 查询多模型 Prompt Cache 热态快照或重置路由实测画像 |
| `usage.summary` | `{}` | 获取当前会话与当日 Token、费用、缓存节省及耗时瓶颈分析 |
| `session.list` / `session.search` | `{}` / `{ query, limit? }` | 列出或全文搜索历史会话摘要 |
| `session.create` / `session.switch` | `{}` / `{ sessionId }` | 新建空白会话或切换到指定历史会话 |
| `session.get` / `session.tree` | `{ sessionId? }` / `{}` | 获取会话活跃消息列表或渲染 ASCII 分支树 |
| `session.fork` / `session.checkout` | `{ target?, label? }` / `{ target }` | 从指定节点创建新分支或切换到历史节点/书签/`root` |
| `session.label` / `session.export` | `{ label }` / `{}` | 给当前 HEAD 贴标签或导出当前分支 Markdown |
| `snapshot.list` / `snapshot.undo` / `snapshot.diff` | `{}` / `{ steps? }` / `{ fromId?, toId? }` | 查看工作区快照、一键回滚文件变更或生成补丁 Diff |
| `tools.list` / `plugins.list` | `{}` / `{}` | 列出全部已注册工具 JSON Schema 与 Mini-Cordis 插件状态 |

---

## 2. 模式二：HTTP/SSE + 内嵌 Web UI（`--serve`）

```bash
# 默认监听 127.0.0.1:4321
bun run src/index.ts --serve

# 自定义端口 + 开启 Bearer Token 鉴权（也可通过环境变量 FORKAGENT_RPC_TOKEN）
bun run src/index.ts --serve 8080 --token my-secret-token
```

启动后直接浏览器访问 **`http://127.0.0.1:4321/`**（如开启了鉴权则访问 `http://127.0.0.1:4321/?token=my-secret-token`）即可打开零构建暗夜风格 Web Chat UI。

### HTTP 端点一览

| 端点 | 方法 | 说明 |
| :--- | :--- | :--- |
| `/` | `GET` | 内嵌零构建 Web Chat UI |
| `/health` | `GET` | 健康检查（免鉴权） |
| `/api/info` | `GET` | 系统与上下文状态快照 |
| `/api/sessions` | `GET` | 历史会话列表 |
| `/api/chat` | `POST` | **SSE 流式对话**（`text/event-stream`，推送 `event: agent_event` 与最终 `event: result`） |
| `/api/abort` | `POST` | 中止当前运行中的推理 |
| `/rpc` | `POST` | 标准 JSON-RPC 2.0 端点（支持上述全部 RPC 方法） |

### curl 快速测试示例

```bash
# 1. 调用 JSON-RPC 获取状态
curl -s http://127.0.0.1:4321/rpc \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"agent.info"}'

# 2. 订阅 SSE 流式对话
curl -N http://127.0.0.1:4321/api/chat \
  -H "Content-Type: application/json" \
  -d '{"prompt":"用一句话介绍 ForkAgent"}'
```
