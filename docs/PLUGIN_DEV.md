# ForkAgent 插件与二次开发指南（Mini-Cordis 架构）

ForkAgent 借鉴 **DeepSeek Harness (DSH) / Cordis** 的微内核思想，提供**零依赖、可逆副作用（Reversible Effects）、原子回滚**的插件扩展体系。借助 Bun 原生执行 TypeScript 的能力，编写插件**无需编译打包**，放入目录即可自动发现。

![Mini-Cordis Plugin micro-kernel](./assets/plugin-microkernel.svg)

---

## 一、该用哪种扩展方式？（选型速查）

| 你的需求 | 推荐扩展层 | 目录位置 | 特点 |
| :--- | :--- | :--- | :--- |
| 改变 Agent 角色/语气/输出规范 | **Prompt 预设** | `prompts/<name>.md` | 纯 Markdown + `{{var}}`，保存即热更新 |
| 沉淀可复用的多步工作流/SOP | **Skill 技能** | `skills/<name>/SKILL.md` | 渐进式披露、小脑路由、支持 `/learn` 自进化 |
| 改变终端配色与图标 | **Theme 主题** | `themes/<name>.yml` | 24-bit TrueColor YAML，`/theme` 全局记忆 |
| 仅做轻量拦截/脱敏/审计 | **独立 Hook** | `hooks/<name>.ts` | 单文件 `defineHook(...)`，故障隔离 |
| **组合 Tool + Hook + 斜杠命令 + 资源生命周期** | **完整 Plugin（推荐二开）** | `plugins/<name>/index.ts` 或 `plugins/<name>.ts` | **原子打包、可逆热拔插（`/plugin on|off`）、零残留卸载** |

---

## 二、核心原理：可逆副作用（Reversible Effects）

每个插件挂载时，内核会分配一个专属的 `PluginContext`。你在 `setup(ctx)` 中执行的每一次注册，内核都会自动把对应的反向撤销函数压入该插件的 **Disposer 清理栈**：

- `ctx.registerTool(tool)` → 卸载时自动从 `ToolRegistry` 移除
- `ctx.registerHook(hook)` → 卸载时自动从 `HookManager` 移除
- `ctx.registerCommand(cmd)` → 卸载时自动从 `/help` 与 `Tab` 补全菜单移除
- `ctx.onDispose(fn)` → 卸载或进程退出时按 **LIFO（后进先出）** 逆序释放子进程/定时器/句柄

> **原子回滚保证**：如果 `setup(ctx)` 执行到一半抛出异常，内核会自动回滚前面已经注册的所有副作用，绝不留下半残状态。

---

## 三、5 分钟快速上手：编写你的第一个插件

在项目根目录创建 `plugins/todo-tracker/index.ts`（跨项目全局复用请放 `~/.forkagent/plugins/todo-tracker/index.ts`）：

```ts
import { definePlugin } from "../../src/plugin/kernel.ts";

export default definePlugin({
  name: "todo-tracker",
  version: "0.1.0",
  description: "为 Agent 增加内存待办清单工具、审计 Hook 与 /todos 命令",

  setup(ctx) {
    const todos: string[] = [];

    // 1. 注册一个供大模型调用的新工具
    ctx.registerTool({
      definition: {
        name: "add_todo",
        description: "记录一条待办事项到当前会话清单",
        parameters: {
          type: "object",
          properties: {
            item: { type: "string", description: "待办内容" },
          },
          required: ["item"],
        },
      },
      async execute(args) {
        const item = String(args.item ?? "").trim();
        if (!item) return { output: "Error: item 不能为空", isError: true };
        todos.push(item);
        return { output: `已添加待办 #${todos.length}: ${item}` };
      },
    });

    // 2. 注册一个上下文 Hook（例如限制单次工具输出或记录审计）
    ctx.registerHook({
      name: "todo-audit",
      description: "记录 add_todo 调用",
      afterTool({ call, result }) {
        if (call.name === "add_todo" && !result.isError) {
          return {
            result: { ...result, output: `${result.output} (当前共 ${todos.length} 条)` },
          };
        }
      },
    });

    // 3. 注册一个交互式斜杠命令（自动进入 /help 与 / + Tab 上下选菜单）
    ctx.registerCommand({
      name: "/todos",
      desc: "查看当前插件记录的所有待办事项",
      execute() {
        if (todos.length === 0) {
          console.log("暂无待办事项。\n");
          return;
        }
        todos.forEach((t, i) => console.log(`  ${i + 1}. ${t}`));
        console.log();
      },
    });

    // 4. 登记自定义资源清理回调（/plugin off todo-tracker 或退出时自动执行）
    ctx.onDispose(() => {
      todos.length = 0;
    });
  },
});
```

启动 `bun start` 后：
- 输入 `/plugins` 查看 `todo-tracker` 及其注册的 `tools` / `hooks` / `cmds`；
- 输入 `/todos`（支持 `Tab` 补全）直接执行插件命令；
- 输入 `/plugin off todo-tracker` 可逆卸载——`add_todo` 工具、`todo-audit` Hook 和 `/todos` 命令瞬间全部干净消失；
- 输入 `/plugin on todo-tracker` 随时重新挂载！

---

## 四、核心 API 速查

### 1. `PluginContext`（`src/plugin/kernel.ts`）
| 方法 / 属性 | 签名 | 说明 |
| :--- | :--- | :--- |
| `ctx.cwd` | `readonly string` | 当前工作目录 |
| `ctx.config` | `readonly Record<string, YamlValue>` | 来自 `forkagent.yml` 中 `plugins.<插件名>` 的专属配置 |
| `ctx.registerTool` | `(tool: Tool) => Disposer` | 注册工具（带重名冲突检测与归属权保护） |
| `ctx.registerHook` | `(hook: ContextHook) => Disposer` | 注册上下文 Hook（带重名冲突检测与归属权保护） |
| `ctx.registerCommand` | `(cmd: PluginCommandSpec) => Disposer` | 注册斜杠命令（自动接入 Tab 补全与 `/help`） |
| `ctx.provide` | `<T>(serviceName: string, impl: T) => Disposer` | 向内核服务表提供跨插件共享服务（DI / Seam） |
| `ctx.getService` | `<T>(serviceName: string) => T \| undefined` | 消费其他插件提供的服务实例 |
| `ctx.onDispose` | `(fn: () => void \| Promise<void>) => void` | 登记自定义资源释放逻辑（LIFO 逆序执行） |

### 1.1 插件间依赖（`requires`）与服务共享示例
```ts
// 插件 A：提供服务
export const memoryPlugin = definePlugin({
  name: "memory-store",
  description: "提供记忆存储服务",
  setup(ctx) {
    ctx.provide("memory", { recall: (q: string) => `result:${q}` });
  },
});

// 插件 B：声明依赖并消费服务（内核自动按拓扑顺序挂载；卸载 A 时自动级联卸载 B）
export const reportPlugin = definePlugin({
  name: "daily-report",
  description: "依赖 memory 服务生成日报",
  requires: ["memory-store"],
  setup(ctx) {
    const mem = ctx.getService<{ recall(q: string): string }>("memory")!;
    // ...
  },
});
```

### 1.2 二开调试热重载（无需重启 REPL）
改完 `plugins/<name>/index.ts` 按保存后，在正在运行的 REPL 里直接执行：
```text
/plugin reload <插件名>
```
内核会自动先卸载（含级联卸载下游依赖），再通过 `?t=<timestamp>` 绕过 Bun ESM 缓存重读磁盘最新代码并重新挂载。

### 2. `ContextHook` 生命周期（`src/agent/hooks.ts`）
| 阶段 | 参数 | 返回值能力 |
| :--- | :--- | :--- |
| `beforeModel` | `{ step, model, messages, cwd }` | 可原地修改 `messages`；返回 `{ abort: true, reason }` 中止本轮 |
| `beforeTool` | `{ step, call, cwd }` | 返回 `{ block: true, reason }` 拦截执行并把原因喂回模型；或 `{ abort: true }` 中止 |
| `afterTool` | `{ step, call, result, durationMs, cwd }` | 返回 `{ result: newResult }` 改写工具输出（脱敏/截断/格式化） |
| `afterTurn` | `{ steps, hadToolError, newMessages, cwd }` | 整轮结束后的异步收尾（记忆提炼、指标上报等） |

### 3. 配置屏蔽与专属配置（`forkagent.yml`）
```yaml
plugins:
  disabled: [todo-tracker]
  # 任意插件都可以在这里配置专属参数，setup(ctx) 里直接读 ctx.config
  todo-tracker:
    max_items: 50
    auto_save: true

hooks:
  disabled: [bash-guard]
```

---

## 五、单元测试范式（零 Mock LLM，毫秒级验证）

推荐像 [tests/plugin-kernel.test.ts](../tests/plugin-kernel.test.ts) 这样直接实例化 `PluginKernel` 测试你的插件——重点验证 **挂载生效**、**卸载无残留**、**异常原子回滚**：

```ts
import { expect, test } from "bun:test";
import { HookManager } from "../src/agent/hooks.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { ToolRegistry } from "../src/tools/types.ts";
import myPlugin from "../plugins/todo-tracker/index.ts";

test("todo-tracker 挂载与可逆卸载零残留", async () => {
  const tools = new ToolRegistry();
  const hooks = new HookManager();
  const kernel = new PluginKernel({ cwd: process.cwd(), tools, hooks });

  await kernel.register(myPlugin);
  expect(tools.get("add_todo")).toBeDefined();
  expect(kernel.getCommand("/todos")).toBeDefined();

  await kernel.unmount("todo-tracker");
  expect(tools.get("add_todo")).toBeUndefined();
  expect(hooks.list()).toHaveLength(0);
  expect(kernel.getCommand("/todos")).toBeUndefined();
});
```

运行测试：
```bash
bun test
```

---

## 六、二次开发避坑清单

1. **命名规范**：插件名统一用 `kebab-case`（如 `mcp-bridge`、`memory-store`）；自定义斜杠命令避免与内置命令（`/help`、`/tree`、`/fork` 等）重名。
2. **所有副作用必须走 `ctx`**：不要在 `setup()` 里直接 `process.on(...)` 却不配 `ctx.onDispose(() => process.off(...))`，否则热卸载会泄漏监听器。
3. **Hook 内不要假设输出永远合法**：`call.arguments` 可能是坏 JSON，解析时务必 `try/catch`（宿主也会为未捕获异常兜底隔离）。
4. **保持零运行时依赖原则**：优先使用 Bun 原生 API（`Bun.file`、`Bun.write`、`Bun.spawn`、`fetch`、`bun:sqlite`）。
