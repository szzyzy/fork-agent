import { stdin as input, stdout as output } from "node:process";
import { promptInteractiveChoice } from "./choice-picker.ts";
import { getActiveTheme } from "./theme.ts";

/**
 * 统一交互式选择器引擎（SelectorEngine）
 *
 * 将所有「列清单 + 选一项切换」类命令（/model、/fast-model、/prompt、/theme、/mode、/pattern、
 * /provider use、/resume 以及第三方插件命令）收口到同一套引擎，彻底消除重复手写代码：
 * 1. 有参数时：自动支持 1-based 序号、精确 ID、唯一/最优子串模糊匹配与自定义透传
 * 2. 无参数 + TTY：弹出支持 ↑/↓、鼠标滚轮/点击、实时打字筛选与当前项高亮的滚动选择卡片
 * 3. 无参数 + 非 TTY：自动降级为整洁的编号静态清单，不阻塞管道/CI 脚本
 */

export interface SelectorItem<T = string> {
  /** 唯一标识（用于参数匹配、当前项比对与默认展示） */
  id: string;
  /** 可选显示标题（默认取 id，可带色块/图标） */
  label?: string;
  /** 可选右侧说明 */
  description?: string;
  /** 附带业务对象 */
  value?: T;
  /** 是否为当前激活项（自动高亮并作为默认光标位置） */
  isCurrent?: boolean;
}

export interface CommandSelectorSpec<T = string> {
  /** 交互卡片标题与静态列表表头 */
  title: string;
  /** 候选项列表 */
  items: SelectorItem<T>[];
  /** 用户传入的命令行参数（为空时弹出交互选择卡片或静态清单） */
  arg?: string;
  /** 非 TTY 模式下打印的用法提示（如 "/theme <名称|序号>"） */
  usageHint?: string;
  /** 列表为空时的提示文案 */
  emptyMessage?: string;
  /** 是否允许自定义输入或透传未在列表中的 ID（默认 false） */
  allowCustom?: boolean;
  /** 是否允许在交互卡片中直接打字实时过滤（默认 items.length > 6 时自动开启） */
  searchable?: boolean;
  /** 可视区最多展示行数（默认 12） */
  maxVisible?: number;
  /** 选中某项或自定义输入后的回调 */
  onSelect: (selection: {
    id: string;
    item?: SelectorItem<T>;
    isCustom: boolean;
  }) => Promise<void> | void;
}

export interface SelectorResolution<T = string> {
  matched: boolean;
  id?: string;
  item?: SelectorItem<T>;
  isCustom: boolean;
}

/**
 * 纯函数：将用户命令行参数解析为目标项（序号 -> 精确 ID -> 子串模糊匹配 -> 自定义透传）
 */
export function resolveSelectorArg<T = string>(
  rawArg: string,
  items: SelectorItem<T>[],
  allowCustom = false,
): SelectorResolution<T> {
  const arg = rawArg.trim();
  if (!arg) return { matched: false, isCustom: false };

  // 1. 纯数字序号（1-based）
  if (/^\d+$/.test(arg)) {
    const idx = Number(arg) - 1;
    if (idx >= 0 && idx < items.length) {
      const hit = items[idx]!;
      return { matched: true, id: hit.id, item: hit, isCustom: false };
    }
  }

  const lower = arg.toLowerCase();

  // 2. 精确 ID 匹配（忽略大小写）
  const exact = items.find((it) => it.id.toLowerCase() === lower);
  if (exact) {
    return { matched: true, id: exact.id, item: exact, isCustom: false };
  }

  // 3. 前缀唯一匹配或子串唯一匹配（如 `/theme drac` -> `dracula`, `/model glm-5.4` -> `auto/glm-5.4`）
  const prefixHits = items.filter((it) => it.id.toLowerCase().startsWith(lower));
  if (prefixHits.length === 1) {
    const hit = prefixHits[0]!;
    return { matched: true, id: hit.id, item: hit, isCustom: false };
  }
  const subHits = items.filter((it) => it.id.toLowerCase().includes(lower));
  if (subHits.length === 1) {
    const hit = subHits[0]!;
    return { matched: true, id: hit.id, item: hit, isCustom: false };
  }

  // 4. 允许自定义透传（如网关未列出但有效的新模型 ID）
  if (allowCustom) {
    return { matched: true, id: arg, isCustom: true };
  }

  return { matched: false, isCustom: false };
}

export async function runCommandSelector<T = string>(
  spec: CommandSelectorSpec<T>,
): Promise<"selected" | "cancelled" | "listed" | "empty" | "not_found"> {
  const c = getActiveTheme().colors;
  const trimmedArg = (spec.arg ?? "").trim();

  // A. 带参数直接解析
  if (trimmedArg) {
    const resolved = resolveSelectorArg(trimmedArg, spec.items, spec.allowCustom);
    if (!resolved.matched || !resolved.id) {
      console.log(
        `${c.warning}未找到匹配项 "${trimmedArg}"${spec.usageHint ? `（用法: ${spec.usageHint}）` : ""}。${c.reset}\n`,
      );
      return "not_found";
    }
    await spec.onSelect({
      id: resolved.id,
      item: resolved.item,
      isCustom: resolved.isCustom,
    });
    return "selected";
  }

  // B. 空列表兜底
  if (spec.items.length === 0) {
    console.log(
      `${c.warning}${spec.emptyMessage ?? "暂无可选项。"}${c.reset}\n`,
    );
    return "empty";
  }

  // C. TTY 环境：弹出统一交互选择卡片（↑/↓、滚轮/点击、长列表滚动与实时筛选）
  if (input.isTTY && output.isTTY) {
    const curIdx = Math.max(
      0,
      spec.items.findIndex((it) => it.isCurrent),
    );
    const pick = await promptInteractiveChoice({
      question: spec.title,
      options: spec.items.map((it) => ({
        label: it.label ?? it.id,
        description: [it.isCurrent ? "✓ 当前" : "", it.description ?? ""]
          .filter(Boolean)
          .join(" · ") || undefined,
      })),
      initialIndex: curIdx,
      maxVisible: spec.maxVisible ?? 12,
      allowCustom: Boolean(spec.allowCustom),
      searchable: spec.searchable ?? spec.items.length > 6,
    });

    if (pick.cancelled) return "cancelled";

    if (pick.isCustom) {
      const customId = pick.answer.trim();
      if (!customId) return "cancelled";
      await spec.onSelect({ id: customId, isCustom: true });
      return "selected";
    }

    const chosen =
      pick.selectedIndex !== undefined ? spec.items[pick.selectedIndex] : undefined;
    if (!chosen) return "cancelled";
    await spec.onSelect({ id: chosen.id, item: chosen, isCustom: false });
    return "selected";
  }

  // D. 非 TTY / 管道模式：输出统一编号静态列表
  const hint = spec.usageHint ? `，用法: ${spec.usageHint}` : "";
  console.log(`${c.muted}${spec.title} (${spec.items.length}${hint}):${c.reset}`);
  for (const [i, it] of spec.items.entries()) {
    const mark = it.isCurrent ? `${c.success}*${c.reset}` : " ";
    const desc = it.description ? `${c.muted} — ${it.description}${c.reset}` : "";
    console.log(` ${mark} [${i + 1}] ${c.primary}${it.label ?? it.id}${c.reset}${desc}`);
  }
  console.log();
  return "listed";
}
