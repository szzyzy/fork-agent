import type { CommandNode } from "../../command/tree.ts";
import {
  getHostCtx,
  pluginCandidates,
  prioritizeCurrentCandidate,
} from "./candidates.ts";
import {
  buildWorkspacePathCandidates,
  PATH_AWARE_TOOLS,
} from "./path-completion.ts";

// ── 领域模块 4：通用、调试、Plan/Goal/Pattern 与快照安全网 ───────────────────
export const GENERAL_COMMANDS_CORE: CommandNode[] = [
  {
    name: "/tools",
    usage: "/tools",
    desc: "查看已注册工具列表",
    group: "general",
  },
  {
    name: "/hooks",
    usage: "/hooks",
    desc: "查看已挂载的上下文 Hook 管道（安全护栏/脱敏/落盘/自定义）",
    group: "general",
  },
  {
    name: "/plugin",
    usage: "/plugin [on|off|reload <名>]",
    desc: "查看插件清单，或热启用/可逆卸载/重读磁盘热重载插件（别名 /plugins）",
    group: "general",
    takesArgs: true,
    aliases: ["/plugins"],
    subcommands: [
      {
        name: "reload",
        usage: "reload <插件名>",
        desc: "绕过 ESM 缓存重读磁盘最新代码并重新挂载（二开调试神器）",
        takesArgs: true,
        args: [{ name: "插件名", desc: "要重载的插件名称", required: true, complete: pluginCandidates }],
      },
      {
        name: "off",
        usage: "off <插件名>",
        desc: "运行时可逆卸载指定插件（含级联卸载依赖方）",
        takesArgs: true,
        args: [{ name: "插件名", desc: "要卸载的插件名称", required: true, complete: pluginCandidates }],
      },
      {
        name: "on",
        usage: "on <插件名>",
        desc: "运行时重新挂载指定插件",
        takesArgs: true,
        args: [{ name: "插件名", desc: "要启用的插件名称", required: true, complete: pluginCandidates }],
      },
    ],
  },
  {
    name: "/history",
    usage: "/history",
    desc: "查看当前活跃分支发给 LLM 的完整 messages",
    group: "general",
  },
  {
    name: "/context",
    usage: "/context [detail]",
    desc: "查看当前会话上下文 Token 预算与已挂载的 Skill / MCP / 工具清单",
    group: "general",
    takesArgs: true,
    subcommands: [
      {
        name: "detail",
        aliases: ["verbose"],
        desc: "展开每个 MCP 工具与已挂载 Skill 的 Token 及路径明细",
      },
    ],
  },
  {
    name: "/usage",
    usage: "/usage [reset]",
    desc: "查看当前会话累计 Token 消耗、步数、工具调用次数与耗时统计",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "reset", desc: "清零当前会话的累计用量计数器" },
    ],
  },
  {
    name: "/cache",
    usage: "/cache [status|ttl|keepalive|reset]",
    desc: "查看与热调多模型 Prompt Cache 热态、自校准画像与保活策略",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "status", desc: "查看当前活跃路由缓存热态与全部已学习路由画像" },
      {
        name: "ttl",
        desc: "运行时切换缓存 TTL 策略（auto / 5m / 1h / off）",
        subcommands: [
          { name: "auto", desc: "人机交互 5m 起步、首次停顿 >=5m 自动升档 1h" },
          { name: "5m", desc: "固定 5 分钟缓存档位" },
          { name: "1h", desc: "固定 1 小时缓存档位（不支持网关自动降级 5m）" },
          { name: "off", desc: "关闭显式缓存与保活" },
        ],
      },
      {
        name: "keepalive",
        desc: "开关空闲/长耗时工具执行期 5/6 TTL 轻量保活（on / off）",
        subcommands: [
          { name: "on", desc: "开启有界保活" },
          { name: "off", desc: "关闭保活" },
        ],
      },
      {
        name: "reset",
        desc: "重置指定路由或全部已学习的 TTL 校准与 400 降级画像",
        args: [{ name: "路由/模型", desc: "可选：仅重置包含该关键词的路由" }],
      },
    ],
  },
  {
    name: "/compact",
    usage: "/compact [重点]",
    desc: "由小脑无损压缩早期对话为摘要（原历史保留在 /tree）",
    group: "general",
    takesArgs: true,
    args: [{ name: "重点", desc: "可选：压缩时优先保留的关注点" }],
  },
  {
    name: "/debug",
    usage: "/debug [on|off]",
    desc: "开关单步上下文调试模式（每步暂停，按 Enter 进入下一步）",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "on", desc: "开启单步调试（每步发送 LLM 与工具调用前暂停）" },
      { name: "off", desc: "关闭单步调试，恢复自动连续执行" },
    ],
  },
  {
    name: "/dlp",
    usage: "/dlp [status|mode|pii|rules|enable|disable|allow|unallow|test|audit|vault|save]",
    desc: "查看与管理统一脱敏防外泄服务（模式切换 / PII 开关 / 规则与白名单 / 干跑测试 / 审计 / Vault）",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "status", desc: "查看当前脱敏模式、开关、工作区指纹与命中统计" },
      {
        name: "mode",
        usage: "/dlp mode <redact|block|reversible|off>",
        desc: "切换脱敏模式（redact 自动脱敏 / block 遇密钥阻断 / reversible 可逆 Vault / off 关闭）",
        args: [
          {
            name: "模式",
            desc: "DLP 运行模式",
            complete: () => [
              { value: "redact", label: "redact", desc: "默认模式：自动脱敏上下文/日志/落盘并拦截出站密钥", submitOnEnter: true },
              { value: "block", label: "block", desc: "严格模式：发往外部 LLM 检测到敏感凭据直接阻断", submitOnEnter: true },
              { value: "reversible", label: "reversible", desc: "可逆保险库模式：模型仅见 [VAULT:...]，本地非出站工具自动还原", submitOnEnter: true },
              { value: "off", label: "off", desc: "临时关闭 DLP 脱敏与拦截护栏", submitOnEnter: true },
            ],
          },
        ],
      },
      {
        name: "pii",
        usage: "/dlp pii <on|off>",
        desc: "开关个人敏感信息（手机号/身份证/邮箱/内网 IP）脱敏",
        args: [
          {
            name: "开关",
            desc: "on 或 off",
            complete: () => [
              { value: "on", label: "on", desc: "开启 PII 脱敏规则", submitOnEnter: true },
              { value: "off", label: "off", desc: "关闭 PII 脱敏规则", submitOnEnter: true },
            ],
          },
        ],
      },
      { name: "rules", desc: "列出全部内置与自定义脱敏规则及其启停状态" },
      { name: "enable", usage: "/dlp enable <ruleId>", desc: "启用指定规则 ID" },
      { name: "disable", usage: "/dlp disable <ruleId>", desc: "禁用指定规则 ID" },
      { name: "allow", usage: "/dlp allow <pattern>", desc: "添加误报白名单（子串或 /regex/flags）" },
      { name: "unallow", usage: "/dlp unallow <pattern>", desc: "移除白名单条目" },
      { name: "test", usage: "/dlp test <样本文本>", desc: "干跑测试文本脱敏效果与命中规则" },
      { name: "audit", desc: "查看最近脱敏与拦截审计日志" },
      {
        name: "vault",
        usage: "/dlp vault [list|clear]",
        desc: "查看会话可逆 Vault 掩码映射或清空 Vault",
        args: [
          {
            name: "动作",
            desc: "list 或 clear",
            complete: () => [
              { value: "list", label: "list", desc: "列出当前会话 Vault 掩码映射", submitOnEnter: true },
              { value: "clear", label: "clear", desc: "清空会话 Vault 映射", submitOnEnter: true },
            ],
          },
        ],
      },
      { name: "save", desc: "将当前运行时 DLP 配置（模式/PII/白名单/自定义规则）持久化写回 forkagent.yml" },
    ],
  },
  {
    name: "/guard",
    usage: "/guard [status|auto|ask|off]",
    desc: "查看或切换防越权写护栏（防止方案讨论阶段模型擅自修改代码）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "模式",
        desc: "防越权写护栏模式",
        complete: () => [
          { value: "auto", label: "auto", desc: "智能模式：明确讨论句硬裁剪写工具，边界讨论句写前弹窗确认", submitOnEnter: true },
          { value: "ask", label: "ask", desc: "保守模式：不藏写工具，讨论态触发写操作一律弹窗确认", submitOnEnter: true },
          { value: "off", label: "off", desc: "关闭防越权写护栏，完全按当前 /mode 权限模式执行", submitOnEnter: true },
          { value: "status", label: "status", desc: "查看当前防越权写护栏模式", submitOnEnter: true },
        ],
      },
    ],
  },
  {
    name: "/gate",
    usage: "/gate [status|auto|on|off|strict]",
    desc: "查看或切换首轮意图清晰度门禁（auto 智能分档 / off 关闭 / strict 严格对齐）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "模式",
        desc: "意图门禁模式",
        complete: (ctx) =>
          prioritizeCurrentCandidate(
            [
              { value: "auto", label: "auto", desc: "开启智能分档模式（模糊需求 1 题澄清、高模糊/高风险建议 /grill-me）", submitOnEnter: true },
              { value: "off", label: "off", desc: "关闭意图门禁（直接放行所有需求）", submitOnEnter: true },
              { value: "strict", label: "strict", desc: "严格对齐模式（非琐碎首轮输入至少 1 题澄清，高风险升 /grill-me）", submitOnEnter: true },
              { value: "status", label: "status", desc: "查看当前意图门禁模式与说明", submitOnEnter: true },
            ],
            getHostCtx(ctx).getCurrentGate?.(),
          ),
      },
    ],
  },
  {
    name: "/think",
    usage: "/think [-s] [auto|none|low|medium|high]",
    desc: "指定模型思考级别层次：auto（按车道自动）/ none（关闭）/ low / medium / high（别名 /reasoning）",
    aliases: ["/reasoning"],
    group: "general",
    takesArgs: true,
    options: [
      { flag: "--session", aliases: ["-s"], desc: "仅当前会话生效，写入会话记录不改全局" },
    ],
    args: [
      {
        name: "级别",
        desc: "思考深度档位",
        complete: (ctx) => {
          const host = getHostCtx(ctx);
          const levelDescs: Record<string, string> = {
            none: "关闭深度思考（thinking=off，极速低成本）",
            minimal: "极简思考（最小推理预算）",
            low: "轻度思考（轻量推理预算，兼顾速度）",
            medium: "中度思考（均衡推理与延迟）",
            high: "深度思考（高推理预算，适合复杂任务）",
            xhigh: "超深度思考（极高推理预算，适合难题攻坚）",
            max: "极限思考（最高推理预算上限）",
          };
          const supported = host.getModelReasoningLevels
            ? host.getModelReasoningLevels()
            : ["none", "low", "medium", "high"];
          if (supported.length === 0) return [];
          const slowDefault = supported.includes("high")
            ? "high"
            : supported[supported.length - 1];
          return prioritizeCurrentCandidate(
            [
              {
                value: "auto",
                label: "auto",
                desc: `按双控路由自动选择（快车道 ${supported[0]} / 慢车道 ${slowDefault}）`,
                submitOnEnter: true,
              },
              ...supported.map((lvl) => ({
                value: lvl,
                label: lvl,
                desc: levelDescs[lvl] ?? `模型固定思考档位: ${lvl}`,
                submitOnEnter: true,
              })),
            ],
            host.getCurrentReasoning?.(),
          );
        },
      },
    ],
  },
  {
    name: "/mode",
    usage: "/mode [auto|plan|ask]",
    desc: "切换权限模式：auto（默认自动）/ plan（只读规划）/ ask（写操作弹窗审批）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "模式",
        desc: "权限模式",
        complete: (ctx) =>
          prioritizeCurrentCandidate(
            [
              { value: "auto", label: "auto", desc: "自动执行模式（默认，仍受 bash-guard 高危黑名单保护）", submitOnEnter: true },
              { value: "plan", label: "plan", desc: "只读规划模式（拦截 write/edit 与写操作 bash，仅做调研与方案设计）", submitOnEnter: true },
              { value: "ask", label: "ask", desc: "交互审批模式（每次写文件或运行写命令前询问 [y/a/n]）", submitOnEnter: true },
            ],
            getHostCtx(ctx).getCurrentMode?.(),
          ),
      },
    ],
  },
  {
    name: "/permissions",
    usage: "/permissions [list | allow | deny | remove | check | report | log | reset]",
    desc: "权限引擎管理：查看状态、增删规则、模拟 check/test、全项目路径 report 与审计 log",
    group: "general",
    takesArgs: true,
    subcommands: [
      {
        name: "list",
        usage: "/permissions list",
        desc: "查看当前权限模式、生效 allow/deny 规则与本会话临时放行",
        aliases: ["ls"],
      },
      {
        name: "allow",
        usage: "/permissions allow <规则> [--save]",
        desc: "添加免审批放行规则（ask 模式下自动放行，加 --save 持久化到 forkagent.local.yml）",
        aliases: ["add-allow"],
        options: [
          { flag: "--save", aliases: ["-s"], desc: "持久化写入工作区 forkagent.local.yml" },
        ],
        args: [
          {
            name: "规则",
            desc: "工具名或 <工具名>(<通配模式>)",
            required: true,
            complete: (ctx) => {
              const cwd = getHostCtx(ctx).getCwd?.();
              const pathRuleMatch = ctx.currentToken.match(
                /^(write|edit|read)\(([^)]*)$/i,
              );
              if (cwd && pathRuleMatch) {
                const tool = pathRuleMatch[1]!.toLowerCase();
                const partial = pathRuleMatch[2] ?? "";
                return buildWorkspacePathCandidates(cwd, partial, {
                  prefix: `${tool}(`,
                  suffix: ")",
                  dirSuffix: "*)",
                  limit: 15,
                });
              }
              return [
                { value: "bash(bun test*)", label: "bash(bun test*)", desc: "放行所有 bun test 命令" },
                { value: "bash(git status*)", label: "bash(git status*)", desc: "放行 git status" },
                { value: "bash(git commit*)", label: "bash(git commit*)", desc: "放行 git commit" },
                { value: "write(docs/*)", label: "write(docs/*)", desc: "放行写入 docs/ 目录" },
                { value: "edit(src/*)", label: "edit(src/*)", desc: "放行编辑 src/ 目录" },
                { value: "write", label: "write", desc: "放行所有 write 工具调用" },
                { value: "edit", label: "edit", desc: "放行所有 edit 工具调用" },
              ];
            },
          },
        ],
      },
      {
        name: "deny",
        usage: "/permissions deny <规则> [--save]",
        desc: "添加硬拦截规则（最高优先级，auto 模式下也拦截，加 --save 持久化）",
        aliases: ["add-deny"],
        options: [
          { flag: "--save", aliases: ["-s"], desc: "持久化写入工作区 forkagent.local.yml" },
        ],
        args: [
          {
            name: "规则",
            desc: "工具名或 <工具名>(<通配模式>)",
            required: true,
            complete: (ctx) => {
              const cwd = getHostCtx(ctx).getCwd?.();
              const pathRuleMatch = ctx.currentToken.match(
                /^(write|edit|read)\(([^)]*)$/i,
              );
              if (cwd && pathRuleMatch) {
                const tool = pathRuleMatch[1]!.toLowerCase();
                const partial = pathRuleMatch[2] ?? "";
                return buildWorkspacePathCandidates(cwd, partial, {
                  prefix: `${tool}(`,
                  suffix: ")",
                  dirSuffix: "*)",
                  limit: 15,
                });
              }
              return [
                { value: "write(.env*)", label: "write(.env*)", desc: "禁止写入任何 .env 文件" },
                { value: "edit(.env*)", label: "edit(.env*)", desc: "禁止编辑任何 .env 文件" },
                { value: "bash(rm -rf*)", label: "bash(rm -rf*)", desc: "禁止 rm -rf 命令" },
                { value: "bash(git push --force*)", label: "bash(git push --force*)", desc: "禁止强制推送" },
                { value: "bash(*curl*|*sh*)", label: "bash(*curl*|*sh*)", desc: "禁止远程脚本管道执行" },
              ];
            },
          },
        ],
      },
      {
        name: "remove",
        usage: "/permissions remove <规则> [--save]",
        desc: "移除指定的 allow / deny 规则（加 --save 同步更新 forkagent.local.yml）",
        aliases: ["rm", "del"],
        options: [
          { flag: "--save", aliases: ["-s"], desc: "同步更新工作区 forkagent.local.yml" },
        ],
        args: [
          {
            name: "规则",
            desc: "要移除的已生效规则",
            required: true,
            complete: (ctx) => {
              const rules = getHostCtx(ctx).getPermissionRules?.();
              if (!rules) return [];
              return [
                ...rules.allow.map((r) => ({
                  value: r,
                  label: r,
                  desc: "[allow] 当前放行规则",
                  submitOnEnter: true,
                })),
                ...rules.deny.map((r) => ({
                  value: r,
                  label: r,
                  desc: "[deny] 当前拦截规则",
                  submitOnEnter: true,
                })),
              ];
            },
          },
        ],
      },
      {
        name: "check",
        usage: "/permissions check <工具名> [目标参数] [--mode auto|plan|ask]",
        desc: "极速模拟判定指定工具调用会被放行（ALLOW）、拦截（REJECT）还是弹窗审批（ASK）（别名 test）",
        aliases: ["test"],
        options: [
          {
            flag: "--mode",
            aliases: ["-m"],
            valueHint: "<auto|plan|ask>",
            desc: "可选：模拟指定权限模式（默认使用当前模式）",
            choices: [
              { value: "auto", label: "auto", desc: "模拟自动模式" },
              { value: "plan", label: "plan", desc: "模拟只读规划模式" },
              { value: "ask", label: "ask", desc: "模拟交互审批模式" },
            ],
          },
        ],
        args: [
          {
            name: "工具名",
            desc: "要测试的工具名称",
            required: true,
            complete: () => [
              { value: "bash", label: "bash", desc: "测试 shell 命令（如 bash bun test）" },
              { value: "write", label: "write", desc: "测试写文件路径（如 write .env.local）" },
              { value: "edit", label: "edit", desc: "测试编辑文件路径（如 edit src/index.ts）" },
              { value: "read", label: "read", desc: "测试读取文件路径" },
              { value: "glob", label: "glob", desc: "测试只读文件查找工具" },
              { value: "grep", label: "grep", desc: "测试只读内容搜索工具" },
            ],
          },
          {
            name: "目标参数",
            desc: "命令内容或文件/目录路径（如 bun test / src/index.ts）",
            complete: (ctx) => {
              const tool = (ctx.positionalArgs[0] ?? "").toLowerCase();
              const cwd = getHostCtx(ctx).getCwd?.();
              if (!cwd) return [];
              if (!PATH_AWARE_TOOLS.has(tool)) return [];
              return buildWorkspacePathCandidates(cwd, ctx.currentToken, {
                limit: 15,
              });
            },
          },
        ],
      },
      {
        name: "report",
        usage: "/permissions report [--tool write|edit|read] [--mode auto|plan|ask]",
        desc: "扫描当前项目关联路径，统计总路径数及 REJECT / ACCEPT / ASK 分布（别名 impact / scan）",
        aliases: ["impact", "scan"],
        options: [
          {
            flag: "--tool",
            aliases: ["-t"],
            valueHint: "<write|edit|read>",
            desc: "要评估的工具类型（默认 write）",
            choices: [
              { value: "write", label: "write", desc: "评估写文件权限" },
              { value: "edit", label: "edit", desc: "评估编辑文件权限" },
              { value: "read", label: "read", desc: "评估读文件权限" },
            ],
          },
          {
            flag: "--mode",
            aliases: ["-m"],
            valueHint: "<auto|plan|ask>",
            desc: "模拟指定权限模式（默认使用当前模式）",
            choices: [
              { value: "auto", label: "auto", desc: "模拟自动模式" },
              { value: "plan", label: "plan", desc: "模拟只读规划模式" },
              { value: "ask", label: "ask", desc: "模拟交互审批模式" },
            ],
          },
        ],
      },
      {
        name: "log",
        usage: "/permissions log [N]",
        desc: "查看本会话最近 N 条权限判定审计记录（ACCEPT / REJECT / ASK，别名 audit / history）",
        aliases: ["audit", "history"],
      },
      {
        name: "reset",
        usage: "/permissions reset [--all]",
        desc: "清空本会话临时放行记录（加 --all 同步重置动态增删的规则）",
        aliases: ["clear"],
        options: [
          { flag: "--all", desc: "同步撤销本会话通过 allow/deny/remove 动态修改的规则" },
        ],
      },
    ],
  },
];
