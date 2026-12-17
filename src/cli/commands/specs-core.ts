import type { CommandNode } from "../../command/tree.ts";
import {
  buildModelCandidates,
  getHostCtx,
  prioritizeCurrentCandidate,
  PROTOCOL_CHOICES,
  providerCandidates,
  sessionCandidates,
} from "./candidates.ts";

// ── 领域模块 1：树形会话与分叉 ─────────────────────────────────────────────
export const SESSION_COMMANDS: CommandNode[] = [
  {
    name: "/tree",
    usage: "/tree",
    desc: "可视化查看当前会话树与所有分叉",
    group: "session",
  },
  {
    name: "/fork",
    usage: "/fork [id] [label]",
    desc: "定位到指定节点分叉（下一条消息长出新分支）",
    group: "session",
    takesArgs: true,
    args: [
      {
        name: "节点ID或标签",
        desc: "分叉起始节点（默认当前 HEAD）",
        complete: (ctx) =>
          (getHostCtx(ctx).getCheckoutTargets?.() ?? []).map((t) => ({
            value: t.value,
            label: t.label,
            desc: t.desc,
            submitOnEnter: false,
          })),
      },
      { name: "label", desc: "可选：为新分支节点贴书签标签" },
    ],
  },
  {
    name: "/checkout",
    usage: "/checkout <id|label|root>",
    desc: "切换到历史节点、分支标签或 root（简写 /co）",
    group: "session",
    takesArgs: true,
    aliases: ["/co"],
    args: [
      {
        name: "目标节点",
        desc: "节点 ID、书签标签或 root",
        required: true,
        complete: (ctx) => [
          ...(getHostCtx(ctx).getCheckoutTargets?.() ?? []).map((t) => ({
            value: t.value,
            label: t.label,
            desc: t.desc,
            submitOnEnter: true,
          })),
          {
            value: "root",
            label: "root",
            desc: "回到空根开启干净分支",
            submitOnEnter: true,
          },
        ],
      },
    ],
  },
  {
    name: "/rewind",
    usage: "/rewind <id|label|root> [--force]",
    desc: "对话节点 + 工作区文件快照同步回溯（检测手改防覆盖）",
    group: "session",
    takesArgs: true,
    options: [
      {
        flag: "--force",
        aliases: ["-f"],
        desc: "强制丢弃未归档的手工修改并还原快照",
      },
    ],
    args: [
      {
        name: "目标节点",
        desc: "节点 ID、书签标签或 root",
        required: true,
        complete: (ctx) => [
          ...(getHostCtx(ctx).getCheckoutTargets?.() ?? []).map((t) => ({
            value: t.value,
            label: t.label,
            desc: t.desc,
            submitOnEnter: true,
          })),
          {
            value: "root",
            label: "root",
            desc: "回到空根并尝试还原初始基线快照",
            submitOnEnter: true,
          },
        ],
      },
    ],
  },
  {
    name: "/label",
    usage: "/label <name>",
    desc: "给当前 HEAD 节点贴书签标签",
    group: "session",
    takesArgs: true,
    args: [{ name: "name", desc: "书签名称（便于 /checkout 跳转）", required: true }],
  },
  {
    name: "/sessions",
    usage: "/sessions [find <关键词> | rm <id>]",
    desc: "查看最近历史会话、跨会话全文检索（find）或删除废弃会话（rm）",
    group: "session",
    takesArgs: true,
    subcommands: [
      {
        name: "find",
        aliases: ["search", "grep"],
        usage: "find <关键词>",
        desc: "按标题与消息正文跨历史会话全文检索",
        takesArgs: true,
        args: [{ name: "keyword", desc: "要检索的关键词", required: true }],
      },
      {
        name: "rm",
        aliases: ["delete", "del"],
        usage: "rm <id前缀>",
        desc: "删除指定的历史会话文件",
        takesArgs: true,
        args: [
          {
            name: "sessionId",
            desc: "要删除的会话 ID 或前缀",
            required: true,
            complete: sessionCandidates,
          },
        ],
      },
    ],
  },
  {
    name: "/new",
    usage: "/new [标题]",
    desc: "保存当前会话并原地开启全新独立会话（生成新 sessionId）",
    group: "session",
    takesArgs: true,
    args: [{ name: "标题", desc: "可选：新会话标题" }],
  },
  {
    name: "/rename",
    usage: "/rename <新标题>",
    desc: "重命名当前会话标题（便于 /sessions 与 -s 检索）",
    group: "session",
    takesArgs: true,
    args: [{ name: "新标题", desc: "新的会话标题", required: true }],
  },
  {
    name: "/export",
    usage: "/export [文件路径.md]",
    desc: "将当前活跃分支完整对话导出为 Markdown 文档",
    group: "session",
    takesArgs: true,
    args: [{ name: "文件路径", desc: "可选：输出 .md 路径（默认自动生成）" }],
  },
  {
    name: "/resume",
    usage: "/resume [id前缀]",
    desc: "切换到指定或最近一条历史会话（别名 /s）",
    group: "session",
    takesArgs: true,
    aliases: ["/s"],
    args: [
      {
        name: "sessionId",
        desc: "历史会话 ID 或前缀",
        complete: sessionCandidates,
      },
    ],
  },
];

// ── 领域模块 2：Prompt 预设与 Skills ────────────────────────────────────────
export const SKILL_COMMANDS: CommandNode[] = [
  {
    name: "/prompt",
    usage: "/prompt [名称|序号]",
    desc: "查看或热切换 System Prompt 预设（无参列清单，别名 /prompts）",
    group: "skill",
    takesArgs: true,
    aliases: ["/prompts"],
    args: [
      {
        name: "预设名",
        desc: "Prompt 角色预设名称",
        complete: (ctx) => {
          const host = getHostCtx(ctx);
          return prioritizeCurrentCandidate(
            (host.getPromptProfiles?.() ?? []).map((p) => ({
              value: p.name,
              label: p.name,
              desc: p.summary,
              submitOnEnter: true,
            })),
            host.getCurrentPrompt?.(),
          );
        },
      },
    ],
  },
  {
    name: "/skill",
    usage: "/skill [name|off]",
    desc: "查看/激活/卸载多轮粘性技能（别名 /skills，也支持对话内 $技能名）",
    group: "skill",
    takesArgs: true,
    aliases: ["/skills"],
    complete: (ctx) =>
      (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
        value: s.name,
        label: s.name,
        desc: s.description,
        submitOnEnter: true,
      })),
    subcommands: [
      {
        name: "off",
        usage: "off [技能名]",
        desc: "卸载全部或指定粘性技能",
        args: [
          {
            name: "技能名",
            desc: "可选：仅卸载指定技能",
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
    ],
  },
  {
    name: "/learn",
    usage: "/learn [stats | pin | mute | unpin | export | import | reset | [-g] [-u <名>] [主题]]",
    desc: "由小脑提炼/更新 Skill，或管理可持久化的自适应学习账本（纠偏、导出/导入、重置）",
    group: "skill",
    takesArgs: true,
    subcommands: [
      {
        name: "stats",
        usage: "/learn stats",
        desc: "查看双层自适应学习账本（CLI 环境栈、高频技能、连胜/熔断与路由纠偏）",
        aliases: ["status"],
      },
      {
        name: "pin",
        usage: "/learn pin <技能名>",
        desc: "人工置顶推荐指定技能（纠偏）",
        args: [
          {
            name: "技能名",
            desc: "要置顶的技能名",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
      {
        name: "mute",
        usage: "/learn mute <技能名>",
        desc: "人工屏蔽指定技能，不再优先推荐（纠偏）",
        args: [
          {
            name: "技能名",
            desc: "要屏蔽的技能名",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
      {
        name: "unpin",
        usage: "/learn unpin <技能名>",
        desc: "取消指定技能的 pin/mute 人工覆盖，恢复自动学习（别名 unmute）",
        aliases: ["unmute"],
        args: [
          {
            name: "技能名",
            desc: "要恢复自动学习的技能名",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
                value: s.name,
                label: s.name,
                desc: s.description,
                submitOnEnter: true,
              })),
          },
        ],
      },
      {
        name: "export",
        usage: "/learn export [路径.json] [--project|--global]",
        desc: "导出脱敏便携学习包（不含密钥与绝对路径，可跨机/团队复制）",
        options: [
          { flag: "--project", aliases: ["-p"], desc: "仅导出当前项目层学习经验" },
          { flag: "--global", aliases: ["-g"], desc: "仅导出全局层学习经验" },
        ],
      },
      {
        name: "import",
        usage: "/learn import <路径.json> [--replace] [--global]",
        desc: "从脱敏学习包导入经验（默认无损合并 merge，--replace 覆盖）",
        options: [
          { flag: "--replace", desc: "替换当前账本而非合并" },
          { flag: "--global", aliases: ["-g"], desc: "导入到全局层（默认导入当前项目层）" },
        ],
      },
      {
        name: "reset",
        usage: "/learn reset [--project|--global]",
        desc: "清空自适应学习账本（恢复初始排序与路由偏置）",
        aliases: ["clear"],
        options: [
          { flag: "--project", aliases: ["-p"], desc: "仅清空当前项目层" },
          { flag: "--global", aliases: ["-g"], desc: "仅清空全局层" },
        ],
      },
    ],
    options: [
      {
        flag: "-u",
        aliases: ["--update"],
        valueHint: "<技能名>",
        desc: "定向增量更新指定旧 Skill",
        choices: (ctx) =>
          (getHostCtx(ctx).getSkills?.() ?? []).map((s) => ({
            value: s.name,
            label: s.name,
            desc: s.description,
            submitOnEnter: false,
          })),
      },
      {
        flag: "-g",
        aliases: ["--global"],
        desc: "写入用户全局 ~/.forkagent/skills/",
      },
    ],
    args: [{ name: "主题", desc: "可选：聚焦提炼的主题或关键词" }],
  },
];

// ── 领域模块 3：模型、提供商与个性化配置 ─────────────────────────────────────
export const MODEL_COMMANDS: CommandNode[] = [
  {
    name: "/model",
    usage: "/model [-s|-l] [id|序号]",
    desc: "查看或切换大脑模型（默认全局记住，-s 仅本会话 / -l 仅当前项目，别名 /models）",
    group: "model",
    takesArgs: true,
    aliases: ["/models"],
    options: [
      { flag: "--session", aliases: ["-s"], desc: "仅本次会话临时切换，不持久化" },
      { flag: "--local", aliases: ["-l"], desc: "仅当前项目生效（写入 forkagent.local.yml）" },
    ],
    args: [
      {
        name: "模型ID",
        desc: "支持 `<provider>/<model>` 跨厂商指定",
        complete: (ctx) => buildModelCandidates(ctx, "model"),
      },
    ],
  },
  {
    name: "/fast-model",
    usage: "/fast-model [detail | [-s|-l] [id|序号]]",
    desc: "查看/切换小脑模型或查看运行明细（detail=健康/背压/ROI/任务统计，-s 仅本会话 / -l 仅当前项目）",
    group: "model",
    takesArgs: true,
    options: [
      { flag: "--session", aliases: ["-s"], desc: "仅本次会话临时切换，不持久化" },
      { flag: "--local", aliases: ["-l"], desc: "仅当前项目生效（写入 forkagent.local.yml）" },
    ],
    args: [
      {
        name: "detail|模型ID",
        desc: "输入 detail 查看小脑健康与协作明细，或 `<provider>/<model>` 切换小脑模型",
        complete: (ctx) => [
          ...buildModelCandidates(ctx, "fast-model"),
          {
            label: "detail",
            value: "detail",
            desc: "查看小脑健康状态、规则拦截率、缓存命中、背压与各协作任务明细",
            kind: "subcommand" as const,
          },
        ],
      },
    ],
  },
  {
    name: "/model-detection",
    usage: "/model-detection [show|list|reset] [模型ID] [--deep] [--force]",
    desc: "探测模型真实能力并持久化档案（按模型跨厂商复用，自动调优运行参数，重复探测需确认）",
    group: "model",
    takesArgs: true,
    options: [
      { flag: "--deep", aliases: ["-d"], desc: "追加 L2 Agent 实战行为探针（抗工具惯性/报错自纠/局部编辑）" },
      { flag: "--force", aliases: ["-f"], desc: "已有档案时跳过确认直接重新探测覆盖" },
    ],
    subcommands: [
      {
        name: "show",
        desc: "查看当前或指定模型的完整能力档案与生效自动调优",
        args: [
          {
            name: "模型ID",
            desc: "目标模型 ID（省略则使用当前模型）",
            complete: (ctx) => buildModelCandidates(ctx, "model"),
          },
        ],
      },
      {
        name: "list",
        desc: "列出所有已探测并持久化的模型能力档案",
      },
      {
        name: "reset",
        desc: "删除指定模型的能力档案并恢复默认运行策略",
        args: [
          {
            name: "模型ID",
            desc: "目标模型 ID（省略则使用当前模型）",
            complete: (ctx) => buildModelCandidates(ctx, "model"),
          },
        ],
      },
    ],
    args: [
      {
        name: "模型ID",
        desc: "省略时探测当前大脑模型",
        complete: (ctx) => buildModelCandidates(ctx, "model"),
      },
    ],
  },
  {
    name: "/provider",
    usage: "/provider [list|add|use <名>|rm <名>|protocols]",
    desc: "管理多模型提供商与按需加载协议（独立存于 ~/.forkagent/provider.yml，别名 /providers）",
    group: "model",
    takesArgs: true,
    aliases: ["/providers"],
    subcommands: [
      {
        name: "list",
        desc: "列出所有已配置提供商与当前默认",
      },
      {
        name: "add",
        usage: "add [<名称> <BaseURL> [ApiKey]] [--api <协议>] [--model <模型>] [--fast-model <模型>]",
        desc: "无参启动交互式向导，或带参数快捷新增/更新提供商到 provider.yml",
        takesArgs: true,
        args: [
          { name: "名称", desc: "提供商短名（如 deepseek / claude / gemini / ollama）" },
          { name: "BaseURL", desc: "API 基础地址（如 https://api.anthropic.com/v1）" },
          { name: "ApiKey", desc: "API 密钥或 ${ENV_VAR} 引用（本地服务可填 local）" },
        ],
        options: [
          {
            flag: "--api",
            valueHint: "<协议>",
            desc: "指定协议适配器（默认 openai，异构协议按需懒加载）",
            choices: PROTOCOL_CHOICES,
          },
          {
            flag: "--model",
            valueHint: "<模型ID>",
            desc: "该提供商默认大脑模型",
          },
          {
            flag: "--fast-model",
            valueHint: "<模型ID>",
            desc: "该提供商默认小脑模型",
          },
        ],
      },
      {
        name: "use",
        usage: "use <名称>",
        desc: "切换默认提供商并自动热重载配置",
        takesArgs: true,
        args: [
          {
            name: "名称",
            desc: "已配置的提供商名称",
            required: true,
            complete: providerCandidates,
          },
        ],
      },
      {
        name: "rm",
        aliases: ["remove", "del"],
        usage: "rm <名称>",
        desc: "从 ~/.forkagent/provider.yml 移除指定提供商",
        takesArgs: true,
        args: [
          {
            name: "名称",
            desc: "要移除的提供商名称",
            required: true,
            complete: providerCandidates,
          },
        ],
      },
      {
        name: "protocols",
        aliases: ["proto"],
        desc: "查看各协议适配器的按需懒加载状态与自定义扩展目录",
      },
    ],
  },
  {
    name: "/config",
    usage: "/config",
    desc: "查看当前生效配置与运行态（权限模式/执行范式/模型/提供商/工作流）",
    group: "model",
  },
  {
    name: "/doctor",
    usage: "/doctor",
    desc: "一键体检当前运行环境、模型配置、Git/快照、MCP 与子代理健康度",
    group: "model",
  },
  {
    name: "/init",
    usage: "/init",
    desc: "交互式配置向导：一键配置服务商、API Key 与大小脑模型（全局或当前项目）",
    group: "model",
  },
  {
    name: "/theme",
    usage: "/theme [名称|序号]",
    desc: "查看或热切换终端配色主题（全局自动记忆，别名 /themes）",
    group: "model",
    takesArgs: true,
    aliases: ["/themes"],
    args: [
      {
        name: "主题名",
        desc: "配色主题名称",
        complete: (ctx) => {
          const host = getHostCtx(ctx);
          return prioritizeCurrentCandidate(
            (host.getThemes?.() ?? []).map((t) => ({
              value: t.name,
              label: t.name,
              desc: t.description,
              submitOnEnter: true,
            })),
            host.getCurrentTheme?.(),
          );
        },
      },
    ],
  },
  {
    name: "/name",
    usage: "/name [新称呼|reset]",
    desc: "查看或修改聊天提示符与会话记录中的用户称呼（默认 you，全局跨所有会话记忆，别名 /user）",
    group: "model",
    takesArgs: true,
    aliases: ["/user", "/whoami"],
    subcommands: [
      { name: "reset", desc: "恢复默认显示称呼 (you)" },
    ],
  },
];
