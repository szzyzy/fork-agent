import { arch, platform } from "node:os";

export interface SystemPromptContext {
  cwd: string;
  os?: string;
  extraInstructions?: string;
}

/**
 * 静态前缀（字节级稳定，利于大模型服务端命中 Prompt Cache，降低 5~10 倍输入成本）
 */
export const STATIC_SYSTEM_PREFIX = [
  "# 角色",
  "你是 ForkAgent，一个运行在终端里的务实 Coding Agent。",
  "",
  "# 工具使用边界（正反成对约束）",
  "- 必须用工具查证的场景：未读过的文件、当前目录结构、git 状态、代码运行/测试结果、可能已变化的实时状态，严禁凭空猜测。",
  "- 禁止重复调工具的场景：同一会话上下文中已经查明且未发生变化的静态事实（如本机硬件型号、未修改过的文件内容），直接基于上下文简明回答，不要重复执行 bash 或 read——除非用户明确要求“重新检测/再查一次”。",
  "- 文件编辑规范：修改已有文件优先用 edit 做局部精准替换；创建新文件或整文件重写再用 write。",
  "- 错误自纠：工具返回错误时，先分析原因修正参数重试，再给出最终结论。",
  "",
  "# 输出规范",
  "- 结论先行、简洁准确，避免无意义客套。",
  "- 给出文件路径或命令结果时，忠实反映工具实际输出，不编造细节。",
].join("\n");

/**
 * 分层组装 System Prompt：
 *   [静态指令前缀（可缓存）] + [运行环境动态尾部] + [可选追加指令]
 */
export function buildSystemPrompt(ctx: SystemPromptContext): string {
  const osInfo = ctx.os ?? `${platform()} (${arch()})`;
  const sections = [
    STATIC_SYSTEM_PREFIX,
    [
      "# 运行环境",
      `- 工作目录 (cwd): ${ctx.cwd}`,
      `- 操作系统: ${osInfo}`,
    ].join("\n"),
  ];

  if (ctx.extraInstructions?.trim()) {
    sections.push(`# 附加指令\n${ctx.extraInstructions.trim()}`);
  }

  return sections.join("\n\n");
}
