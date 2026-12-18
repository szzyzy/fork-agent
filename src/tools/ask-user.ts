import type { Tool } from "./types.ts";

export interface AskUserOption {
  label: string;
  description?: string;
}

export interface AskUserRequest {
  question: string;
  options: AskUserOption[];
  allowCustom: boolean;
  multiSelect?: boolean;
  stepBadge?: string;
  allowSkipToPlan?: boolean;
}

export type AskUserHandler = (
  req: AskUserRequest,
) => Promise<{ cancelled: boolean; answer: string; skipToPlan?: boolean }>;

/**
 * 交互式向用户提问工具（readOnly: true，在 Plan 只读模式下天然放行）：
 * - 在 TTY 终端下自动弹出支持 鼠标左键点击 + ↑/↓ 方向键 + 多选(Space) + 焦点说明区 + 自定义填写 的选择卡片
 * - 在非交互环境（管道/RPC）优雅降级为提示模型直接用纯文本提问
 */
export function createAskUserTool(handler?: AskUserHandler): Tool {
  return {
    readOnly: true,
    definition: {
      name: "ask_user",
      description:
        "向用户弹出交互式选择题卡片（支持单选/多选 Space、选项详情预览、鼠标点击与自定义填写）。适合 /grill-me 需求对齐或关键设计抉择，每次只问 1 个核心问题。",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "简明清晰的单个决策问题" },
          options: {
            type: "array",
            description: "2~5 个精简选项，支持字符串或 { label, description } 对象（推荐项排第一并标注 (推荐)）",
            items: {
              description: "选项文本或 { label: string, description?: string }",
            },
          },
          multiSelect: {
            type: "boolean",
            description: "是否允许多选（默认 false；开启后用户按 Space 多选、Enter 提交）",
          },
          step: {
            type: "integer",
            description: "当前问题序号（如 1、2，用于卡片展示进度徽章 Q1/3）",
          },
          totalSteps: {
            type: "integer",
            description: "预计总问题数（如 3、4，配合 step 展示进度徽章）",
          },
          allowCustom: {
            type: "boolean",
            description: "是否附带自定义填写选项（默认 true）",
          },
          allowSkipToPlan: {
            type: "boolean",
            description: "是否允许用户按 S 直接按当前共识生成最终方案（默认 true）",
          },
        },
        required: ["question", "options"],
      },
    },
    async execute(args) {
      const question = String(args.question ?? "").trim();
      const rawOptions = Array.isArray(args.options) ? args.options : [];
      const options: AskUserOption[] = rawOptions
        .map((item) => {
          if (typeof item === "string" && item.trim()) {
            return { label: item.trim() };
          }
          if (typeof item === "object" && item !== null) {
            const o = item as Record<string, unknown>;
            const label = typeof o.label === "string" ? o.label.trim() : "";
            const description =
              typeof o.description === "string"
                ? o.description.trim()
                : undefined;
            if (label) return { label, description };
          }
          return null;
        })
        .filter((x): x is AskUserOption => x !== null);

      if (!question || options.length === 0) {
        return {
          output: "Error: ask_user 必须提供非空的 question 和至少 1 个 options。",
          isError: true,
        };
      }

      if (!handler) {
        return {
          output:
            "当前为非交互终端环境，无法弹出选择卡片；请直接在回复文本中列出该问题和选项等待用户文字回复。",
          isError: false,
        };
      }

      const stepNum = typeof args.step === "number" && args.step > 0 ? Math.trunc(args.step) : undefined;
      const totalNum = typeof args.totalSteps === "number" && args.totalSteps > 0 ? Math.trunc(args.totalSteps) : undefined;
      const stepBadge = stepNum
        ? totalNum
          ? `Q${stepNum}/${totalNum}`
          : `Q${stepNum}`
        : undefined;

      const res = await handler({
        question,
        options,
        allowCustom: args.allowCustom !== false,
        multiSelect: args.multiSelect === true,
        stepBadge,
        allowSkipToPlan: args.allowSkipToPlan !== false,
      });

      if (res.skipToPlan) {
        return {
          output:
            "用户选择不再继续提问，请立刻基于当前已对齐的共识与合理默认假设，直接输出完整、可执行的最终 Plan。",
          isError: false,
        };
      }

      if (res.cancelled || !res.answer.trim()) {
        return {
          output: "用户跳过了本次快捷选择，请直接用纯文本简短询问或给出默认建议。",
          isError: false,
        };
      }

      return {
        output: `用户回答：${res.answer}`,
        isError: false,
      };
    },
  };
}
