import type { CommandNode } from "../../command/tree.ts";
import { formatStorageBytes, listProjects } from "../../paths.ts";
import {
  getHostCtx,
  prioritizeCurrentCandidate,
} from "./candidates.ts";

/**
 * 运维/扩展类斜杠命令规格表（命名空间约定：同一业务域只建 1 个顶层主命令 + 子命令，
 * 如 /project [list|disk|show|clean|migrate]，禁止平铺 /foo-show /foo-clean 等顶层命令；旧别名仅在 aliases/handler 中隐藏兼容）。
 */
export const GENERAL_COMMANDS_OPS: CommandNode[] = [
  {
    name: "/plan",
    usage: "/plan [on|off|list|reject|clean|/grill-me|<任务>]",
    desc: "进入只读 Plan 规划模式（支持 /plan /grill-me 先拷问需求，确认后 /proceed 一键执行）",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "/grill-me", usage: "/grill-me <需求>", desc: "先进入只读拷问访谈对齐设计决策，再生成最终 Plan", takesArgs: true },
      { name: "list", desc: "查看所有已保存的 Plan 方案及状态/剩余天数" },
      { name: "reject", desc: "拒绝当前方案并退出 Plan 模式（保留过期天数后自动清理）" },
      { name: "clean", desc: "一键清空所有历史 Plan 方案文件" },
      { name: "on", desc: "开启只读 Plan 模式" },
      { name: "off", desc: "关闭 Plan 模式，恢复 auto" },
    ],
  },
  {
    name: "/grill-me",
    usage: "/grill-me <需求或方案>",
    desc: "交互式逐题设计拷问（每轮只问 1 个关键决策，按回答动态收敛后再出最终 Plan）",
    group: "general",
    takesArgs: true,
    args: [{ name: "需求", desc: "待对齐的设计目标或方案描述", required: true }],
  },
  {
    name: "/proceed",
    usage: "/proceed [--ask] [补充范围]",
    desc: "批准当前 Plan 方案，自动解除只读并立即按计划执行（别名 /plando）",
    group: "general",
    takesArgs: true,
    aliases: ["/plando", "/go"],
    options: [
      {
        flag: "--ask",
        desc: "切换为审批模式 (ask) 按计划执行（每次写文件前询问确认）",
        suggestWithoutDash: true,
      },
    ],
    args: [
      {
        name: "方案文件",
        desc: "可选：指定某个历史 Plan 文件名或补充执行范围",
        complete: (ctx) =>
          (getHostCtx(ctx).getPlans?.() ?? []).map((p) => ({
            value: `${p.fileName} `,
            label: p.fileName,
            desc: `[${p.status}] ${p.summary}`,
            submitOnEnter: false,
          })),
      },
    ],
  },
  {
    name: "/goal",
    usage: "/goal [--verify \"<cmd>\"] [--max-rounds N] <目标>",
    desc: "持久自治目标循环：自动多轮接力推进直到完工并通过验收（别名 /task）",
    group: "general",
    takesArgs: true,
    aliases: ["/task"],
    subcommands: [
      { name: "list", desc: "查看所有自治目标记录及状态" },
      {
        name: "show",
        usage: "show [文件名前缀]",
        desc: "查看最近或指定 Goal 记录详情",
        takesArgs: true,
        args: [{ name: "文件名前缀", desc: "Goal 记录文件前缀" }],
      },
      { name: "clean", desc: "一键清空所有历史目标记录" },
    ],
    options: [
      { flag: "--spec", valueHint: "<文件>", desc: "加载 Spec-First 契约文件（含 verify / done_criteria / forbidden_paths）" },
      { flag: "--verify", valueHint: '"<命令>"', desc: "带硬性验收门禁的自治循环（验收不通过自动驳回继续修）" },
      { flag: "--max-rounds", valueHint: "<N>", desc: "指定最大自动接力轮次（默认 8 轮）" },
    ],
  },
  {
    name: "/eval",
    usage: '/eval [list | capture [--type task|routing] [--verify "<cmd>"] [--save-repo] [说明] | harvest | optimize]',
    desc: "Bad-Case 沉淀、Trace 自动挖掘与 Harness 帕累托寻优闭环",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "list", desc: "查看所有已沉淀的 Bad-Case 回归样本" },
      { name: "harvest", desc: "从线上 Trace 自动挖掘异常熔断/高重试损耗 Bad-Case 候选" },
      { name: "optimize", desc: "在黄金路由基准集上运行多组 Harness 策略帕累托对比寻优" },
      {
        name: "capture",
        usage: 'capture [--type task|routing] [--tier simple|complex] [--readonly] [--verify "<cmd>"] [--save-repo] [说明]',
        desc: "将当前会话脱敏导出为 Task 或 Routing 回归用例",
        takesArgs: true,
        options: [
          { flag: "--type", valueHint: "<task|routing>", desc: "导出类型：task（默认，沙箱编码用例）或 routing（路由回归样本）" },
          { flag: "--tier", valueHint: "<simple|complex>", desc: "路由样本预期难度级别（仅 routing 生效）" },
          { flag: "--readonly", desc: "标记路由样本为只读查询（仅 routing 生效）" },
          { flag: "--verify", valueHint: '"<命令>"', desc: "为 task 回归用例指定硬验收命令（默认 bun test）" },
          { flag: "--save-repo", desc: "直接写入仓库 eval/ 目录（默认落盘 ~/.forkagent/projects/<id>/eval-captured/）" },
        ],
      },
    ],
  },
  {
    name: "/pattern",
    usage: "/pattern [react|plan-execute|reflexion|workflow] [任务或工作流名]",
    desc: "查看/切换 Agent 执行范式，或单次以指定范式运行任务（支持插件扩展）",
    group: "general",
    takesArgs: true,
    aliases: ["/arch"],
    complete: (ctx) => {
      const host = getHostCtx(ctx);
      return prioritizeCurrentCandidate(
        (host.getPatterns?.() ?? [])
          .filter((p) => p.name !== "workflow")
          .map((p) => ({
            value: p.name,
            label: `${p.icon} ${p.name}`,
            desc: p.description,
            submitOnEnter: true,
          })),
        host.getCurrentPattern?.(),
      );
    },
    subcommands: [
      {
        name: "workflow",
        usage: "workflow <工作流名>",
        desc: "运行 Graph 状态机 / 确定性 YAML 工作流（支持检查点续跑与分叉）",
        takesArgs: true,
        args: [
          {
            name: "工作流名",
            desc: "已发现的 YAML 工作流名称",
            required: true,
            complete: (ctx) =>
              (getHostCtx(ctx).getWorkflows?.() ?? []).map((w) => ({
                value: `${w.name} `,
                label: w.name,
                desc: `[${w.source}] ${w.description}`,
                submitOnEnter: false,
              })),
          },
        ],
      },
      { name: "list", desc: "列出全部已注册执行范式与确定性工作流" },
    ],
  },
  {
    name: "/undo",
    usage: "/undo [步数]",
    desc: "一键撤销最近 N 步 AI 文件改动（后悔药，可再用 /restore 救回）",
    group: "general",
    takesArgs: true,
    args: [{ name: "步数", desc: "回滚步数（默认 1）" }],
  },
  {
    name: "/diff",
    usage: "/diff [fromId] [toId]",
    desc: "查看最近一次改动或任意两个工作区快照之间的彩色 unified diff",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "fromId",
        desc: "起始快照 ID",
        complete: (ctx) =>
          [...(getHostCtx(ctx).getSnapshots?.() ?? [])].reverse().map((s) => ({
            value: s.id,
            label: s.id,
            desc: `[${s.trigger.tool}] ${s.trigger.label ?? ""} (+${s.stats.added} ~${s.stats.modified} -${s.stats.deleted})`,
            submitOnEnter: false,
          })),
      },
      {
        name: "toId",
        desc: "目标快照 ID",
        complete: (ctx) =>
          [...(getHostCtx(ctx).getSnapshots?.() ?? [])].reverse().map((s) => ({
            value: s.id,
            label: s.id,
            desc: `[${s.trigger.tool}] ${s.trigger.label ?? ""}`,
            submitOnEnter: true,
          })),
      },
    ],
  },
  {
    name: "/snapshots",
    usage: "/snapshots [clean]",
    desc: "列出所有工作区文件快照（git 隐藏 ref / 文件副本），或 clean 清空",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "clean", desc: "清空全部工作区快照与存储" },
    ],
  },
  {
    name: "/restore",
    usage: "/restore <快照ID>",
    desc: "将工作区精准还原到任意历史快照点（支持 /undo 后的前进重做）",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "快照ID",
        desc: "目标快照 ID",
        required: true,
        complete: (ctx) =>
          [...(getHostCtx(ctx).getSnapshots?.() ?? [])].reverse().map((s) => ({
            value: s.id,
            label: s.id,
            desc: `[${s.trigger.tool}] ${s.trigger.label ?? ""} (+${s.stats.added} ~${s.stats.modified} -${s.stats.deleted})`,
            submitOnEnter: true,
          })),
      },
    ],
  },
  {
    name: "/upgrade",
    usage: "/upgrade [check|apply|rollback]",
    desc: "检查更新、一键升级 ForkAgent 或回退到上一版本（别名 /update）",
    group: "general",
    takesArgs: true,
    aliases: ["/update"],
    subcommands: [
      { name: "check", desc: "检查远端是否有新版本或新提交" },
      {
        name: "apply",
        usage: "apply [--stash]",
        desc: "执行安全快进升级（自动记录回滚点）",
        options: [
          { flag: "--stash", desc: "自动暂存本地未提交改动后升级并恢复" },
        ],
      },
      { name: "rollback", desc: "一键回退到上一次升级前的版本" },
    ],
  },
  {
    name: "/copy",
    usage: "/copy [编号]",
    desc: "复制最近或指定编号的代码块/表格到系统剪贴板",
    group: "general",
    takesArgs: true,
    args: [
      {
        name: "编号",
        desc: "代码块或表格编号",
        complete: (ctx) =>
          [...(getHostCtx(ctx).getCopyableBlocks?.() ?? [])].reverse().map((b) => {
            const icon = b.kind === "code" ? "📋" : "📊";
            const tag = b.kind === "code" ? `Code(${b.lang ?? "text"})` : "Table";
            return {
              value: String(b.id),
              label: `#${b.id} ${icon} ${tag}`,
              desc: b.preview,
              submitOnEnter: true,
            };
          }),
      },
    ],
  },
  {
    name: "/preview",
    usage: "/preview [编号|open]",
    desc: "在终端内联预览最近/指定图片（Kitty/iTerm2），或用 open 弹窗看原图",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "open", desc: "使用系统默认看图程序弹窗打开最近图片" },
    ],
  },
  {
    name: "/project",
    usage: "/project [list|disk|show <id>|clean <id|--orphans>|migrate]",
    desc: "管理 ~/.forkagent/projects/ 收纳项目、全局磁盘占用、僵尸清理与旧目录迁移",
    group: "general",
    takesArgs: true,
    aliases: ["/projects"],
    subcommands: [
      { name: "list", desc: "列出所有已收纳项目、占用空间与工作区路径（默认动作）" },
      { name: "disk", desc: "汇总 ~/.forkagent/ 全局磁盘占用（projects/logs/runtime-assets 等）与僵尸项目" },
      {
        name: "show",
        usage: "show <项目id>",
        desc: "查看指定项目的存储路径与各子目录占用明细",
        takesArgs: true,
        args: [
          {
            name: "项目id",
            desc: "项目 ID 或前缀（先执行 /project 查看）",
            required: true,
            complete: (ctx) =>
              listProjects(getHostCtx(ctx).getCwd?.()).map((p) => ({
                value: p.id,
                label: p.isCurrent ? `${p.id} (当前)` : p.id,
                desc: `${formatStorageBytes(p.totalBytes)} · ${p.sessionCount} 会话${p.cwd ? ` · ${p.cwd}` : ""}`,
                submitOnEnter: true,
              })),
          },
        ],
      },
      {
        name: "clean",
        usage: "clean <项目id | --orphans [--dry-run]>",
        desc: "清理指定项目运行态数据，或加 --orphans 一键清理僵尸项目",
        takesArgs: true,
        options: [
          { flag: "--orphans", desc: "一键清理所有原工作区目录已不存在的僵尸项目", suggestWithoutDash: true },
          { flag: "--dry-run", desc: "仅预演展示将释放的空间，不实际删除" },
        ],
        args: [
          {
            name: "项目id",
            desc: "待清理的项目 ID 或前缀",
            required: true,
            complete: (ctx) =>
              listProjects(getHostCtx(ctx).getCwd?.()).map((p) => ({
                value: p.id,
                label: p.isCurrent ? `${p.id} (当前)` : p.id,
                desc: `${formatStorageBytes(p.totalBytes)} · ${p.sessionCount} 会话${p.cwd ? ` · ${p.cwd}` : ""}`,
                submitOnEnter: false,
              })),
          },
        ],
      },
      {
        name: "migrate",
        usage: "migrate [--dry-run] [--remove-old]",
        desc: "将当前项目遗留的 .forkagent/ 运行态数据无损迁入 ~/.forkagent/projects/<id>/",
        takesArgs: true,
        options: [
          { flag: "--dry-run", desc: "仅预览将迁移与保留的目录，不写入磁盘", suggestWithoutDash: true },
          { flag: "--remove-old", desc: "迁移完成后清理旧 .forkagent/ 运行态子项（保留仓库扩展目录）" },
        ],
      },
    ],
  },
  {
    name: "/logs",
    usage: "/logs [today|errors|agent|sub|list|<文件名前缀>] [条数]",
    desc: "在终端快速查看今日结构化运行日志（支持报错筛选、子代理独立日志与文件列表）",
    group: "general",
    takesArgs: true,
    subcommands: [
      { name: "today", desc: "查看今日统一时间线 forkagent.jsonl 最近日志" },
      { name: "errors", desc: "仅筛选今日 warn / error 级别日志" },
      { name: "agent", desc: "仅查看主 Agent / CLI 日志 (agent.jsonl)" },
      { name: "sub", desc: "仅查看全部 Subagent 汇总日志 (subagent.jsonl)" },
      { name: "list", desc: "列出可用日期目录与今日全部日志文件（含 sub_<agent>-<runId>.jsonl）" },
    ],
  },
  {
    name: "/clear",
    usage: "/clear",
    desc: "将 HEAD 切回 root 开启干净分支（不删历史）",
    group: "general",
  },
  {
    name: "/help",
    usage: "/help",
    desc: "显示全部内置命令与说明（任意命令后加 --help 可查看该层子帮助）",
    group: "general",
  },
  {
    name: "/exit",
    usage: "/exit",
    desc: "保存会话并退出 ForkAgent（简写 /quit）",
    group: "general",
    aliases: ["/quit"],
  },
];
