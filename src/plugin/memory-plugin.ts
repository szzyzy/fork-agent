import type { CerebellumHub } from "../agent/cerebellum/index.ts";
import { completeText } from "../llm/complete.ts";
import {
  collectRecentSessionSnippets,
  distillProfileWithFastModel,
  hasProfileSignal,
} from "../agent/profile-distiller.ts";
import type { LLMClient } from "../llm/types.ts";
import { McpMemoryProvider } from "../memory/mcp-provider.ts";
import { UserProfileStore } from "../memory/profile-store.ts";
import { SqliteMemoryProvider } from "../memory/sqlite-provider.ts";
import type {
  MemoryCategory,
  MemoryConfig,
  MemoryProvider,
  MemoryScope,
} from "../memory/types.ts";
import { definePlugin, type ForkPlugin } from "./kernel.ts";
import type { McpService } from "./mcp-plugin.ts";

export interface MemoryService {
  readonly provider: MemoryProvider;
  readonly profileStore: UserProfileStore;
  /** 运行期同步最新 LLM 客户端、小脑模型与用户称呼（/fast-model /name /resume /热重载即时生效） */
  updateRuntime: (patch: {
    client?: LLMClient;
    fastModel?: string;
    userName?: string;
  }) => void;
  /** 订阅 USER.md 画像变更（/profile add|distill|clear 与后台自动蒸馏触发后即时刷新当前会话 System Prompt） */
  onProfileChange: (listener: () => void) => () => void;
}

export interface CreateMemoryPluginOptions {
  projectDbPath?: string;
  globalDbPath?: string;
  memoryConfig?: Partial<MemoryConfig>;
  client?: LLMClient;
  fastModel?: string;
  userName?: string;
  sessionsDir?: string;
}

/**
 * 可替换记忆与用户画像组件插件（memory-store）：
 * 1. 支持通过 forkagent.yml 的 memory.provider 自由切换 sqlite（内置零依赖）或 mcp（如 shared-memory）；
 * 2. 管理全局用户画像 ~/.forkagent/USER.md，提供 /profile [show|add|distill|clear] 命令；
 * 3. 注册 beforeModel 首步记忆注入 + afterTurn 小脑后台异步画像蒸馏（0ms 阻塞主对话）。
 */
export function createMemoryPlugin(
  options?: CreateMemoryPluginOptions,
): ForkPlugin {
  return definePlugin({
    name: "memory-store",
    version: "0.6.0",
    description:
      "可插拔长期记忆（SQLite / MCP 自由切换）与跨项目用户画像（~/.forkagent/USER.md + /profile + 自动蒸馏）",
    source: "builtin",

    setup(ctx) {
      const cfg = options?.memoryConfig;
      const maxInject =
        typeof cfg?.maxInject === "number"
          ? cfg.maxInject
          : typeof ctx.config.max_inject === "number"
            ? ctx.config.max_inject
            : 10;
      const autoDistill = cfg?.autoDistill ?? true;

      const sqliteProvider = new SqliteMemoryProvider({
        cwd: ctx.cwd,
        projectDbPath: options?.projectDbPath,
        globalDbPath: options?.globalDbPath,
      });

      const resolveProvider = (): MemoryProvider => {
        if (cfg?.provider === "mcp") {
          const mcpSvc = ctx.getService<McpService>("mcp");
          const serverName = cfg.mcpServer || "shared-memory";
          const hasServer = mcpSvc
            ?.listServers()
            .some((s) => s.name === serverName);
          if (mcpSvc && hasServer) {
            return new McpMemoryProvider({
              serverName,
              cwd: ctx.cwd,
              invoker: mcpSvc,
            });
          }
        }
        return sqliteProvider;
      };

      const provider = resolveProvider();
      const profileStore = new UserProfileStore(cfg?.profilePath);
      let runtimeClient = options?.client;
      let runtimeFastModel = options?.fastModel;
      let runtimeUserName = options?.userName;
      const profileListeners = new Set<() => void>();
      const notifyProfileChanged = () => {
        for (const fn of profileListeners) {
          try {
            fn();
          } catch {
            // 隔离订阅方异常
          }
        }
      };

      // 1. 注册统一 memory 服务（附带向后兼容 MemoryStore 快捷方法供已有插件/测试使用）
      const memoryService: MemoryService = {
        provider,
        profileStore,
        updateRuntime(patch) {
          if (patch.client) runtimeClient = patch.client;
          if (patch.fastModel) runtimeFastModel = patch.fastModel;
          if (patch.userName) runtimeUserName = patch.userName;
        },
        onProfileChange(listener) {
          profileListeners.add(listener);
          return () => {
            profileListeners.delete(listener);
          };
        },
      };
      ctx.provide("memory", memoryService);

      // 2. 注册 3 个大模型记忆工具（全部走抽象 MemoryProvider）
      ctx.registerTool({
        definition: {
          name: "memory_write",
          description:
            "保存一条跨会话长期记忆（适合记录稳定事实、用户偏好、关键架构决策或踩坑经验；不要存临时报错或明文密钥）。",
          parameters: {
            type: "object",
            properties: {
              content: {
                type: "string",
                description: "简明声明式记忆内容（建议 <=120 字）",
              },
              scope: {
                type: "string",
                enum: ["project", "global"],
                description:
                  "project=当前项目库（默认），global=跨项目全局库（如本机硬件、个人偏好）",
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
          if (!content) {
            return { output: "Error: content 不能为空", isError: true };
          }
          const scope = (
            args.scope === "global" ? "global" : "project"
          ) as MemoryScope;
          const category = (
            ["fact", "preference", "decision", "pitfall"].includes(
              String(args.category),
            )
              ? String(args.category)
              : "fact"
          ) as MemoryCategory;
          const { entry, deduped } = await provider.remember({
            content,
            scope,
            category,
            pinned: Boolean(args.pinned),
          });
          return {
            output: `${deduped ? "已更新既有记忆" : "已记住"} [${provider.name} · ${entry.scope}/${entry.category}#${entry.id}]: ${entry.content}`,
          };
        },
      });

      ctx.registerTool({
        readOnly: true,
        definition: {
          name: "memory_search",
          description: "按关键词检索跨会话长期记忆（支持项目库与全局库）。",
          parameters: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "检索关键词（留空返回最新与置顶记忆）",
              },
              scope: {
                type: "string",
                enum: ["all", "project", "global"],
                description: "检索范围（默认 all）",
              },
              limit: {
                type: "integer",
                description: "最多返回条数（默认 10）",
              },
            },
          },
        },
        async execute(args) {
          const query = String(args.query ?? "");
          const scope = (
            args.scope === "project" || args.scope === "global"
              ? args.scope
              : "all"
          ) as MemoryScope | "all";
          const limit = Number(args.limit) || 10;
          const items = await provider.recall({ query, scope, limit });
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
              id: { type: "string", description: "记忆编号 ID" },
              scope: {
                type: "string",
                enum: ["project", "global"],
                description: "所在库（project 或 global）",
              },
            },
            required: ["id"],
          },
        },
        async execute(args) {
          const id = String(args.id ?? "").trim();
          const scope: MemoryScope =
            args.scope === "global" ? "global" : "project";
          if (!id) {
            return { output: "Error: id 不能为空", isError: true };
          }
          const ok = await provider.forget(id, scope);
          return {
            output: ok
              ? `已删除长期记忆 [${scope}#${id}]`
              : `未找到记忆 [${scope}#${id}]`,
            isError: !ok,
          };
        },
      });

      // 3. beforeModel Hook（异步）：首步把长期记忆注入当前 user 消息前（保 System Prompt Cache）
      ctx.registerHook({
        name: "memory-injector",
        description:
          "在每轮首步自动将长期记忆注入当前上下文尾部（支持 SQLite / MCP 后端，保 Prompt Cache）",
        source: "builtin",
        async beforeModel({ step, messages }) {
          if (step !== 1 || maxInject <= 0) return;
          const alreadyInjected = messages.some(
            (m) =>
              m.role === "user" && m.content.includes("<long_term_memory"),
          );
          if (alreadyInjected) return;

          const block = await provider
            .formatContextBlock({ limit: maxInject })
            .catch(() => undefined);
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

      // 4. afterTurn Hook：后台异步小脑画像蒸馏（优先接入 CerebellumHub P3 持久化队列，429/退出不丢单）
      const cerebellumHub = ctx.getService<CerebellumHub>("cerebellum");
      if (autoDistill && cerebellumHub && runtimeClient) {
        const disposeProfileTask = cerebellumHub.registerTask<
          { conversationText: string; userName?: string },
          boolean
        >({
          id: "profile.distill",
          priority: "P3",
          durable: true,
          degradePolicy: "skip",
          description: "后台增量蒸馏 ~/.forkagent/USER.md 用户画像（支持 429 背压排队与重启续跑）",
          cacheKey: (input) => input.conversationText.slice(0, 120),
          async execute(input, execCtx) {
            const updated = await distillProfileWithFastModel({
              client: execCtx.client,
              fastModel: execCtx.model,
              existingProfile: profileStore.readRaw(),
              conversationText: input.conversationText,
              userName: input.userName ?? runtimeUserName,
            });
            if (updated) {
              profileStore.writeRaw(updated);
              notifyProfileChanged();
              return { value: true, summary: "已增量更新 USER.md 画像" };
            }
            return { value: false, summary: "画像无新增变化" };
          },
        });
        ctx.onDispose(disposeProfileTask);
      }

      // 4b. 注册 memory.consolidate（P3 durable：闲时小脑去重整理长期记忆库）
      if (cerebellumHub && runtimeClient) {
        const disposeConsolidateTask = cerebellumHub.registerTask<
          { limit?: number; minEntries?: number },
          { removed: number; summary: string }
        >({
          id: "memory.consolidate",
          priority: "P3",
          durable: true,
          degradePolicy: "skip",
          timeoutMs: 18_000,
          description: "闲时异步去重合并重复/过时的长期记忆条目（支持 429 背压排队与重启续跑）",
          async execute(input, execCtx) {
            const entries = await provider.recall({
              limit: input.limit ?? 30,
              scope: "all",
            });
            const minEntries = input.minEntries ?? 6;
            if (entries.length < minEntries) {
              return {
                value: { removed: 0, summary: `条目数 ${entries.length} 未达整理阈值` },
                summary: `仅 ${entries.length} 条，无需整理`,
              };
            }
            const listText = entries
              .map(
                (e) =>
                  `- [${e.scope}#${e.id}] (${e.category}) ${e.content.replace(/\s+/g, " ").slice(0, 140)}`,
              )
              .join("\n");
            const { text } = await completeText({
              client: execCtx.client,
              model: execCtx.model,
              systemPrompt:
                '你是长期记忆整理助手。找出语义高度重复或已被新条目完全覆盖的旧条目 ID，仅输出 JSON：{"drop":[{"id":"...","scope":"project|global"}],"reason":"简短说明"}。若无重复返回 {"drop":[],"reason":"无重复"}。宁缺毋滥，不确定就保留。',
              prompt: `当前记忆列表：\n${listText}`,
              temperature: 0,
              maxTokens: 240,
              signal: execCtx.signal,
            });
            const m = text.match(/\{[\s\S]*\}/);
            if (!m) {
              return {
                value: { removed: 0, summary: "无重复条目" },
                summary: "无重复条目",
              };
            }
            const parsed = JSON.parse(m[0]) as {
              drop?: Array<{ id?: string; scope?: string }>;
              reason?: string;
            };
            const validIdSet = new Map(entries.map((e) => [e.id, e.scope]));
            let removed = 0;
            for (const item of parsed.drop ?? []) {
              if (!item.id || !validIdSet.has(item.id)) continue;
              const targetScope: MemoryScope =
                item.scope === "global" || item.scope === "project"
                  ? item.scope
                  : (validIdSet.get(item.id) ?? "project");
              const ok = await provider.forget(item.id, targetScope);
              if (ok) removed += 1;
            }
            const summary =
              removed > 0
                ? `去重清理 ${removed} 条重复记忆`
                : parsed.reason?.trim().slice(0, 40) || "无重复记忆";
            return {
              value: { removed, summary },
              estimatedSavedTokens: removed * 45,
              summary,
            };
          },
        });
        ctx.onDispose(disposeConsolidateTask);
      }

      if (autoDistill) {
        ctx.registerHook({
          name: "profile-auto-distiller",
          description:
            "检测到个人偏好/身份/纠错信号时，后台异步用小脑增量更新 ~/.forkagent/USER.md 画像",
          source: "builtin",
          afterTurn({ newMessages }) {
            if (!runtimeClient || !runtimeFastModel) return;
            const userMsgs = newMessages
              .filter((m) => m.role === "user" && m.content.trim().length > 0)
              .map((m) => m.content.trim());
            const combined = userMsgs.join("\n");
            if (!hasProfileSignal(combined)) return;

            if (cerebellumHub?.hasTask("profile.distill")) {
              void cerebellumHub
                .run("profile.distill", {
                  conversationText: combined,
                  userName: runtimeUserName,
                })
                .catch(() => {});
              return;
            }

            void distillProfileWithFastModel({
              client: runtimeClient,
              fastModel: runtimeFastModel,
              existingProfile: profileStore.readRaw(),
              conversationText: combined,
              userName: runtimeUserName,
            })
              .then((updated) => {
                if (updated) {
                  profileStore.writeRaw(updated);
                  notifyProfileChanged();
                }
              })
              .catch(() => {});
          },
        });
      }

      // 5. 注册 /memory 斜杠命令
      ctx.registerCommand({
        name: "/memory",
        usage:
          "/memory [list | add [-g] [-p] <内容> | search <词> | del <id> [global] | consolidate]",
        desc: `查看、新增、搜索、删除或整理长期记忆（当前后端: ${provider.name}）`,
        takesArgs: true,
        subcommands: [
          { name: "list", desc: "列出最近 20 条长期记忆" },
          { name: "consolidate", desc: "由小脑 P3 去重清理重复/过时的长期记忆条目" },
          {
            name: "add",
            usage: "add [-g] [-p] <内容>",
            desc: "新增一条长期记忆",
            takesArgs: true,
            args: [
              { name: "内容", desc: "要记住的事实、偏好或决策", required: true },
            ],
            options: [
              {
                flag: "-g",
                aliases: ["--global"],
                desc: "写入全局记忆库（跨所有项目生效）",
              },
              {
                flag: "-p",
                aliases: ["--pin"],
                desc: "置顶该条记忆，每次对话优先注入",
              },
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
                  {
                    value: "global",
                    label: "global",
                    desc: "从全局记忆库删除",
                    submitOnEnter: true,
                  },
                ],
              },
            ],
          },
        ],
        async execute(rawArgs) {
          const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
          const sub = tokens[0]?.toLowerCase();

          if (!sub || sub === "list") {
            const items = await provider.recall({ scope: "all", limit: 20 });
            if (items.length === 0) {
              console.log(
                `暂无长期记忆（后端: ${provider.name}）。用法: /memory add [-g] <内容>\n`,
              );
              return;
            }
            console.log(`长期记忆 (${items.length} 条 · 后端: ${provider.name}):`);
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
            const { entry } = await provider.remember({
              scope: isGlobal ? "global" : "project",
              content,
              pinned: isPin,
            });
            console.log(
              `已记住 [${provider.name} · ${entry.scope}/${entry.category}#${entry.id}]: ${entry.content}\n`,
            );
            return;
          }

          if (sub === "search") {
            const q = tokens.slice(1).join(" ").trim();
            const items = await provider.recall({
              query: q,
              scope: "all",
              limit: 15,
            });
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

          if (sub === "del" || sub === "rm" || sub === "delete") {
            const id = tokens[1] ?? "";
            const scope: MemoryScope =
              tokens[2] === "global" || tokens[2] === "-g"
                ? "global"
                : "project";
            if (!id) {
              console.log("用法: /memory del <id> [global|project]\n");
              return;
            }
            const ok = await provider.forget(id, scope);
            console.log(
              ok
                ? `已删除记忆 [${scope}#${id}]。\n`
                : `未找到记忆 [${scope}#${id}]。\n`,
            );
            return;
          }

          if (sub === "consolidate") {
            if (cerebellumHub?.hasTask("memory.consolidate")) {
              const res = await cerebellumHub.run<
                { limit?: number; minEntries?: number },
                { removed: number; summary: string }
              >("memory.consolidate", { limit: 30, minEntries: 2 });
              if (res.source === "queued") {
                console.log("当前处于小脑背压期，记忆整理任务已持久化入队待续跑。\n");
              } else if (res.ok && res.value) {
                console.log(`记忆整理完成：${res.value.summary}\n`);
              } else {
                console.log(`记忆整理已降级跳过（${res.error ?? res.source}）。\n`);
              }
              return;
            }
            if (provider.consolidate) {
              const rep = await provider.consolidate();
              console.log(`记忆整理完成：${rep.summary}\n`);
              return;
            }
            console.log("当前记忆后端未启用小脑整理服务。\n");
            return;
          }

          console.log(
            "用法: /memory [list | add [-g] [-p] <内容> | search <关键词> | del <id> [global] | consolidate]\n",
          );
        },
      });

      // 6. 注册 /profile 用户画像斜杠命令
      ctx.registerCommand({
        name: "/profile",
        usage: "/profile [show | add <偏好/事实> | distill | clear]",
        desc: "查看、补充或让小脑从近期会话自动蒸馏你的个人画像（~/.forkagent/USER.md）",
        takesArgs: true,
        subcommands: [
          { name: "show", desc: "查看当前用户画像（~/.forkagent/USER.md）" },
          {
            name: "add",
            usage: "add <偏好或个人事实>",
            desc: "手动补充一条画像信息（如所在城市、沟通偏好、工程红线）",
            takesArgs: true,
            args: [{ name: "内容", desc: "画像条目内容", required: true }],
          },
          {
            name: "distill",
            desc: "让小脑扫描最近 5 个历史会话自动提炼/刷新你的用户画像",
          },
          { name: "clear", desc: "清空 ~/.forkagent/USER.md 画像文件" },
        ],
        async execute(rawArgs) {
          const tokens = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
          const sub = tokens[0]?.toLowerCase() || "show";

          if (sub === "show") {
            const raw = profileStore.readRaw();
            if (!raw) {
              console.log(
                `尚未建立用户画像（${profileStore.filePath}）。\n` +
                  `  快速开始: /profile distill（小脑从近期会话自动画像）或 /profile add 我在深圳，偏好结论先行与表格输出\n`,
              );
              return;
            }
            console.log(
              `当前用户画像 (${profileStore.filePath} · 记忆后端: ${provider.name}):\n\n${raw}\n`,
            );
            return;
          }

          if (sub === "add") {
            const note = tokens.slice(1).join(" ").trim();
            if (!note) {
              console.log("用法: /profile add <你的城市、偏好、角色或工程习惯>\n");
              return;
            }
            profileStore.appendNote(note);
            notifyProfileChanged();
            console.log(
              `✓ 已写入用户画像 (${profileStore.filePath})，下一轮起自动注入上下文。\n`,
            );
            return;
          }

          if (sub === "distill") {
            if (!runtimeClient || !runtimeFastModel) {
              console.log("当前环境未绑定小脑模型，无法自动蒸馏画像。\n");
              return;
            }
            const dir = options?.sessionsDir;
            const sessionSnippet = dir ? collectRecentSessionSnippets(dir, 5) : "";
            const memoryBlock = await provider
              .formatContextBlock({ limit: 20 })
              .catch(() => undefined);
            const combined = [
              memoryBlock ? `跨端共享长期记忆：\n${memoryBlock}` : "",
              sessionSnippet ? `近期会话用户发言：\n${sessionSnippet}` : "",
            ]
              .filter(Boolean)
              .join("\n\n");
            if (!combined) {
              console.log("近期暂无足够的历史会话或长期记忆样本可供蒸馏，可先用 /profile add 手动补充。\n");
              return;
            }
            console.log(`🧠 正在由小脑结合 ${provider.name} 与近期会话提炼你的个人画像...`);
            const updated = await distillProfileWithFastModel({
              client: runtimeClient,
              fastModel: runtimeFastModel,
              existingProfile: profileStore.readRaw(),
              conversationText: combined.slice(0, 3500),
              userName: runtimeUserName,
              timeoutMs: 30_000,
            });
            if (!updated) {
              console.log("近期对话中未发现需要新增或更新的长期画像信息。\n");
              return;
            }
            profileStore.writeRaw(updated);
            notifyProfileChanged();
            console.log(`✓ 画像已更新并保存至 ${profileStore.filePath}：\n\n${updated}\n`);
            return;
          }

          if (sub === "clear") {
            const removed = profileStore.clear();
            if (removed) notifyProfileChanged();
            console.log(
              removed
                ? `✓ 已清空用户画像 (${profileStore.filePath})。\n`
                : "当前本就无用户画像文件。\n",
            );
            return;
          }

          console.log(
            "用法: /profile [show | add <偏好/事实> | distill | clear]\n",
          );
        },
      });

      // 7. 可逆清理
      ctx.onDispose(() => {
        provider.close?.();
        sqliteProvider.close();
      });
    },
  });
}
