import { MemoryStore, type MemoryCategory, type MemoryScope } from "../memory/store.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";

/**
 * Stage 5 标准插件：L3 跨会话持久化长期记忆（memory-store）
 *
 * 完整示范 Mini-Cordis 插件如何同时打包：
 * 1. Service DI：ctx.provide("memory", store) 供后续子代理/插件复用
 * 2. 3 个大模型工具：memory_write / memory_search / memory_forget
 * 3. beforeModel 上下文 Hook：保 Prompt Cache，在每轮首步把长期记忆注入当前 user 消息前
 * 4. 交互命令：/memory [add|search|del]
 * 5. 可逆清理：ctx.onDispose(() => store.close())
 */
export function createMemoryPlugin(options?: {
  projectDbPath?: string;
  globalDbPath?: string;
}): ForkPlugin {
  return definePlugin({
    name: "memory-store",
    version: "0.5.0",
    description: "跨会话 SQLite 长期记忆（项目/全局双库、工具读写、首步自动注入与 /memory 命令）",
    source: "builtin",

    setup(ctx) {
      const maxInject =
        typeof ctx.config.max_inject === "number" ? ctx.config.max_inject : 10;

      const store = new MemoryStore({
        cwd: ctx.cwd,
        projectDbPath: options?.projectDbPath,
        globalDbPath: options?.globalDbPath,
      });

      // 1. 提供 memory 服务给其他插件（如未来 Stage 6 子代理）
      ctx.provide("memory", store);

      // 2. 注册 3 个记忆工具
      ctx.registerTool({
        definition: {
          name: "memory_write",
          description:
            "保存一条跨会话长期记忆（适合记录稳定事实、用户偏好、关键架构决策或踩坑经验；不要存临时报错或明文密钥）。",
          parameters: {
            type: "object",
            properties: {
              content: { type: "string", description: "简明声明式记忆内容（建议 <=120 字）" },
              scope: {
                type: "string",
                enum: ["project", "global"],
                description: "project=当前项目库（默认），global=跨项目全局库（如本机硬件、个人偏好）",
              },
              category: {
                type: "string",
                enum: ["fact", "preference", "decision", "pitfall"],
                description: "记忆分类（默认 fact）",
              },
              pinned: {
                type: "boolean",
                description: "是否置顶（置顶条目优先注入后续所有新会话）",
              },
            },
            required: ["content"],
          },
        },
        async execute(args) {
          const content = String(args.content ?? "").trim();
          if (!content) return { output: "Error: content 不能为空", isError: true };
          const scope = (args.scope === "global" ? "global" : "project") as MemoryScope;
          const category = (
            ["fact", "preference", "decision", "pitfall"].includes(String(args.category))
              ? String(args.category)
              : "fact"
          ) as MemoryCategory;
          const { item, deduped } = store.write({
            content,
            scope,
            category,
            pinned: Boolean(args.pinned),
          });
          return {
            output: `${deduped ? "已更新既有记忆" : "已记住"} [${item.scope}/${item.category}#${item.id}]: ${item.content}`,
          };
        },
      });

      ctx.registerTool({
        definition: {
          name: "memory_search",
          description: "按关键词检索跨会话长期记忆（支持项目库与全局库）。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "检索关键词（留空返回最新与置顶记忆）" },
              scope: {
                type: "string",
                enum: ["all", "project", "global"],
                description: "检索范围（默认 all）",
              },
              limit: { type: "integer", description: "最多返回条数（默认 10）" },
            },
          },
        },
        async execute(args) {
          const query = String(args.query ?? "");
          const scope = (
            args.scope === "project" || args.scope === "global" ? args.scope : "all"
          ) as MemoryScope | "all";
          const limit = Number(args.limit) || 10;
          const items = store.search(query, { scope, limit });
          if (items.length === 0) {
            return { output: "未检索到匹配的长期记忆。" };
          }
          return {
            output: items
              .map(
                (m) =>
                  `- [${m.scope}/${m.category}#${m.id}]${m.pinned ? "📌" : ""} ${m.content}`,
              )
              .join("\n"),
          };
        },
      });

      ctx.registerTool({
        definition: {
          name: "memory_forget",
          description: "删除一条过时或错误的长期记忆。",
          parameters: {
            type: "object",
            properties: {
              id: { type: "integer", description: "记忆编号 ID" },
              scope: {
                type: "string",
                enum: ["project", "global"],
                description: "所在库（project 或 global）",
              },
            },
            required: ["id", "scope"],
          },
        },
        async execute(args) {
          const id = Number(args.id);
          const scope = args.scope === "global" ? "global" : "project";
          if (!Number.isInteger(id) || id <= 0) {
            return { output: "Error: id 必须是正整数", isError: true };
          }
          const ok = store.forget(id, scope);
          return {
            output: ok
              ? `已删除长期记忆 [${scope}#${id}]`
              : `未找到记忆 [${scope}#${id}]`,
            isError: !ok,
          };
        },
      });

      // 3. 注册 beforeModel Hook：首步把长期记忆注入当前 user 消息前（不改 messages[0]，100% 保 Prompt Cache）
      ctx.registerHook({
        name: "memory-injector",
        description: "在每轮首步自动将置顶与近期长期记忆注入当前上下文尾部（保 Prompt Cache）",
        source: "builtin",
        beforeModel({ step, messages }) {
          if (step !== 1 || maxInject <= 0) return;
          // 若当前会话前面已经注入过长期记忆块，不再重复注入
          const alreadyInjected = messages.some(
            (m) => m.role === "user" && m.content.includes("<long_term_memory>"),
          );
          if (alreadyInjected) return;

          const block = store.formatContextBlock(maxInject);
          if (!block) return;

          const lastIdx = messages.length - 1;
          const last = messages[lastIdx];
          if (last && last.role === "user") {
            messages[lastIdx] = {
              role: "user",
              content: `${block}\n\n${last.content}`,
            };
          }
        },
      });

      // 4. 注册 /memory 交互斜杠命令（自包含声明多级子命令与选项）
      ctx.registerCommand({
        name: "/memory",
        usage: "/memory [list | add [-g] [-p] <内容> | search <词> | del <id> [global]]",
        desc: "查看、新增、搜索或删除跨会话长期记忆",
        takesArgs: true,
        subcommands: [
          { name: "list", desc: "列出最近 20 条项目与全局长期记忆" },
          {
            name: "add",
            usage: "add [-g] [-p] <内容>",
            desc: "新增一条长期记忆",
            takesArgs: true,
            args: [{ name: "内容", desc: "要记住的事实、偏好或决策", required: true }],
            options: [
              { flag: "-g", aliases: ["--global"], desc: "写入用户全局记忆库（跨所有项目生效）" },
              { flag: "-p", aliases: ["--pin"], desc: "置顶该条记忆，每次对话优先注入" },
            ],
          },
          {
            name: "search",
            usage: "search <关键词>",
            desc: "按关键词检索长期记忆",
            takesArgs: true,
            args: [{ name: "关键词", desc: "检索词", required: true }],
          },
          {
            name: "del",
            aliases: ["rm", "delete"],
            usage: "del <id> [global]",
            desc: "删除指定编号的长期记忆",
            takesArgs: true,
            args: [
              { name: "id", desc: "记忆编号", required: true },
              {
                name: "scope",
                desc: "可选 global 表示删除全局库记录",
                complete: () => [
                  { value: "global", label: "global", desc: "从全局记忆库删除", submitOnEnter: true },
                ],
              },
            ],
          },
        ],
        execute(rawArgs) {
          const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
          const sub = tokens[0]?.toLowerCase();

          if (!sub || sub === "list") {
            const items = store.search("", { scope: "all", limit: 20 });
            if (items.length === 0) {
              console.log(
                "暂无长期记忆。用法: /memory add [-g] <内容>（-g 写入全局库）\n",
              );
              return;
            }
            console.log(`长期记忆 (${items.length} 条):`);
            for (const m of items) {
              console.log(
                `  [${m.scope}/${m.category}#${m.id}]${m.pinned ? "📌" : ""} ${m.content}`,
              );
            }
            console.log();
            return;
          }

          if (sub === "add") {
            const rest = tokens.slice(1);
            const isGlobal = rest.includes("-g") || rest.includes("--global");
            const isPin = rest.includes("-p") || rest.includes("--pin");
            const content = rest
              .filter(
                (t) =>
                  t !== "-g" && t !== "--global" && t !== "-p" && t !== "--pin",
              )
              .join(" ")
              .trim();
            if (!content) {
              console.log("用法: /memory add [-g] [-p] <记忆内容>\n");
              return;
            }
            const { item } = store.write({
              scope: isGlobal ? "global" : "project",
              content,
              pinned: isPin,
            });
            console.log(
              `已记住 [${item.scope}/${item.category}#${item.id}]: ${item.content}\n`,
            );
            return;
          }

          if (sub === "search") {
            const q = tokens.slice(1).join(" ").trim();
            const items = store.search(q, { scope: "all", limit: 15 });
            if (items.length === 0) {
              console.log(`未找到包含 "${q}" 的长期记忆。\n`);
              return;
            }
            for (const m of items) {
              console.log(`  [${m.scope}/${m.category}#${m.id}] ${m.content}`);
            }
            console.log();
            return;
          }

          if (sub === "del" || sub === "rm") {
            const id = Number(tokens[1]);
            const scope: MemoryScope =
              tokens[2] === "global" || tokens[2] === "-g" ? "global" : "project";
            if (!Number.isInteger(id) || id <= 0) {
              console.log("用法: /memory del <id> [global|project]\n");
              return;
            }
            const ok = store.forget(id, scope);
            console.log(
              ok
                ? `已删除记忆 [${scope}#${id}]。\n`
                : `未找到记忆 [${scope}#${id}]。\n`,
            );
            return;
          }

          console.log(
            "用法: /memory [list | add [-g] [-p] <内容> | search <关键词> | del <id> [global]]\n",
          );
        },
      });

      // 5. 可逆清理：卸载或退出时释放 SQLite 句柄
      ctx.onDispose(() => {
        store.close();
      });
    },
  });
}
