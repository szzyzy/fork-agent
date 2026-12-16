# ForkAgent MCP 接入与底层原理指南

ForkAgent 内置**零第三方 SDK 依赖**的 MCP（Model Context Protocol）客户端插件 `mcp-client`，基于统一接口 `McpClient`（[src/mcp/types.ts](../src/mcp/types.ts)）同时覆盖 **本地 `stdio`** 与 **远程 `Streamable HTTP`** 两大主流传输层。

![Subagent, MCP and LSP ecosystem](./assets/subagent-mcp-ecosystem.svg)

---

## 一、MCP 协议版本与传输层选型

MCP 采用日期版本号，目前已演进至 **2026 无状态 Streamable HTTP**：

| 传输方式 | 适用场景 | 协议版本兼容 | ForkAgent 实现 |
| :--- | :--- | :--- | :--- |
| **`stdio`** | 本地 CLI 工具、文件系统、Git、本地数据库 | `2024-11-05` ~ `2026-07-28`（一直稳定） | [src/mcp/client.ts](../src/mcp/client.ts)（`Bun.spawn` + 行缓冲 JSON-RPC 2.0） |
| **`Streamable HTTP`** | 远程 SaaS、团队共享网关、Serverless 云端 MCP | `2025-03-26`（有状态 `Mcp-Session-Id`）+ `2026-07-28`（`stateless: true` 无状态） | [src/mcp/http-client.ts](../src/mcp/http-client.ts)（`fetch` + 复用手写 `parseSSEStream`） |

> 两种传输层对外完全统一：外部工具一律以 **`mcp_<serverName>_<toolName>`** 注入 `ToolRegistry`，自动享受 `secret-redactor` 密钥脱敏与 `tool-output-spiller` 大输出落盘保护。

---

## 二、快速配置（`forkagent.yml` 或 `forkagent.local.yml`）

### 1. 接入本地 `stdio` MCP Server
```yaml
mcp:
  servers:
    filesystem:
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
      env:
        NODE_ENV: production
      timeout_ms: 15000
```

### 2. 接入远程 `Streamable HTTP` MCP Server（2025 有状态 / 2026 无状态）
只要填写 `url`，ForkAgent 自动按 Streamable HTTP 模式连接；`headers` 和 `env` 支持 **`${ENV_VAR}`** 环境变量展开，**切勿将真实 Token 明文写入进入 Git 的 `forkagent.yml`**（私人配置请写到被 `.gitignore` 忽略的 `forkagent.local.yml`）：

```yaml
mcp:
  servers:
    # 2025-03-26 有状态模式（默认，自动保存并回传 Mcp-Session-Id）
    remote-docs:
      url: https://mcp.example.com/mcp
      headers:
        Authorization: "Bearer ${MCP_API_TOKEN}"
      timeout_ms: 20000

    # 2026-07-28 无状态模式（跳过 initialize 握手，单次 POST 直连）
    stateless-search:
      url: https://search-mcp.example.com/v1
      stateless: true
      lazy: true   # 按需懒加载：启动不连接也不占工具上下文，需用时 /mcp use stateless-search
      headers:
        X-API-Key: "${SEARCH_API_KEY}"
```

---

## 三、运行时管理与调试

- **`/mcp`**：查看所有已配置 MCP Server 的挂载状态（`[ON ]` 已挂载进当前会话 / `[OFF]` 未挂载）、传输协议（`stdio` / `http`）、导入的工具名与资源数。
- **`/mcp use <server>`**：按需连接并将指定 MCP Server（尤其是 `lazy: true` 的服务）的工具挂载进当前会话上下文。
- **`/mcp off [server]`**：从当前会话卸载指定或全部 MCP Server 并关闭连接，立即释放 Tool Schema Token（`/new`、`/clear`、`/resume` 也会自动卸载临时挂载的 `lazy` MCP）。
- **`/context [detail]`**：一屏查看当前会话上下文中实际生效的 System Prompt、已挂载 Skills、已挂载/未挂载 MCP 及各工具 Schema 的 Token 占用。
- **`/tools`**：确认外部工具已以 `mcp_<server>_<tool>` 注册（若服务端提供 MCP Resources，还会自动注册 `mcp_<server>_read_resource` 只读工具）。
- **`/plugin off mcp-client`**：运行时热卸载 MCP 插件——自动撤销全部外部工具，并**优雅关闭所有子进程 / 发送 HTTP DELETE 释放远端会话**，零僵尸进程。
- **`/plugin on mcp-client`**：重新连接并发现工具。
- **`/debug`**：开启单步调试后，可清晰看到大脑调用 `mcp_*` 工具的完整参数、返回内容（含 `structuredContent` 解析）与新增 Token 数。

---

## 四、底层通信抓包级流程（学习参考）

### 本地 `stdio` 握手与调用
```text
Client -> Server (stdin):  {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05",...}}
Server -> Client (stdout): {"jsonrpc":"2.0","id":1,"result":{"serverInfo":{...}}}
Client -> Server (stdin):  {"jsonrpc":"2.0","method":"notifications/initialized","params":{}}
Client -> Server (stdin):  {"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
Server -> Client (stdout): {"jsonrpc":"2.0","id":2,"result":{"tools":[...]}}
Client -> Server (stdin):  {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"add","arguments":{"a":1,"b":2}}}
Server -> Client (stdout): {"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"3"}]}}
```

### 远程 `Streamable HTTP` 双响应兼容
每次 `POST` 请求均携带 `Accept: application/json, text/event-stream`：
- 若服务端返回 `Content-Type: application/json` → 直接解析 JSON-RPC 响应体；
- 若服务端返回 `Content-Type: text/event-stream` → 复用 [src/llm/sse.ts](../src/llm/sse.ts) 的 `parseSSEStream()` 逐条读取 SSE `data:` 帧，直到收到匹配当前 `id` 的 JSON-RPC 响应。

---

## 五、常见问题排查

1. **某个 MCP Server 启动失败会影响整个 ForkAgent 吗？**
   - 不会。`mcp-client` 对每个 Server 独立捕获异常并记录在 `/mcp` 状态里，其他 Server 与内置工具不受影响。
2. **自定义 Header 鉴权 401？**
   - 检查环境变量名是否拼写正确（`${MY_TOKEN}` 未设置时会展开为空串），或把密钥写到不提交 Git 的 `forkagent.local.yml`。
3. **测试自己的 MCP Server？**
   - 参考 [tests/mcp.test.ts](../tests/mcp.test.ts)，内含可直接运行的本地 `stdio` 与 `Streamable HTTP` 端到端测试范例。
