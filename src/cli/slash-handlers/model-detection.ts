import { stdin as input, stdout as output } from "node:process";
import { resolveModelTuning } from "../../agent/model-adapter.ts";
import {
  deleteModelProfile,
  getDefaultModelProfilesPath,
  getModelProfile,
  listModelProfiles,
  mergeModelProfileL2,
  saveModelProfile,
} from "../../config/model-profiles.ts";
import {
  normalizeModelProfileKey,
  runModelProbe,
  type ModelProfile,
  type ProbeRunMode,
} from "../../llm/model-probe.ts";
import { promptInteractiveChoice } from "../choice-picker.ts";
import { ANSI } from "../turn-runner.ts";
import type { ParsedSlashInput, SlashCommandContext } from "./types.ts";

export type DuplicateProbeAction = "cancel" | "overwrite" | "supplement-l2";

export interface ModelDetectionDeps {
  profilesPath?: string;
  confirmDuplicate?: (opts: {
    existing: ModelProfile;
    wantDeep: boolean;
  }) => Promise<DuplicateProbeAction>;
  probeRunner?: typeof runModelProbe;
}

function formatDateShort(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatBoolTag(val: boolean, okText = "支持", noText = "不支持"): string {
  return val ? `${ANSI.green}${okText}${ANSI.reset}` : `${ANSI.yellow}${noText}${ANSI.reset}`;
}

function formatToolTag(cap: ModelProfile["l1"]["toolCalling"]): string {
  const map: Record<ModelProfile["l1"]["toolCalling"], string> = {
    native: `${ANSI.green}native (原生严谨)${ANSI.reset}`,
    loose: `${ANSI.yellow}loose (参数偏松)${ANSI.reset}`,
    none: `${ANSI.red}none (不支持)${ANSI.reset}`,
  };
  return map[cap];
}

export function formatProfileReport(
  profile: ModelProfile,
  probeNotes?: Record<string, string>,
): string {
  const tuning = resolveModelTuning(profile);
  const { l0, l1, l2, telemetry } = profile;
  const lines: string[] = [
    `${ANSI.cyan}🔬 模型能力档案 [${profile.key}]${ANSI.reset} ${ANSI.dim}(深度: ${profile.depth.toUpperCase()} · 探测时间: ${formatDateShort(profile.probedAt)} · 最近调用 ID: ${profile.lastModelId})${ANSI.reset}`,
    `  上下文窗口: ${l0.contextWindow ? `${Math.round(l0.contextWindow / 1000)}k` : `${ANSI.dim}未声明${ANSI.reset}`}` +
      `${telemetry?.ttftMs !== undefined ? `  ${ANSI.dim}· 当次参考 TTFT: ${telemetry.ttftMs}ms (仅参考)${ANSI.reset}` : ""}` +
      `${telemetry?.probeTokens ? `  ${ANSI.dim}· 探测消耗: ~${telemetry.probeTokens} tok${ANSI.reset}` : ""}`,
    `  工具调用:   ${formatToolTag(l1.toolCalling)}${probeNotes?.toolCalling ? ` ${ANSI.dim}(${probeNotes.toolCalling})${ANSI.reset}` : ""}`,
    `  并行工具:   ${formatBoolTag(l1.parallelTools)}${probeNotes?.parallelTools ? ` ${ANSI.dim}(${probeNotes.parallelTools})${ANSI.reset}` : ""}`,
    `  思考能力:   ${formatBoolTag(l1.supportsReasoning)}` +
      `${l1.supportsReasoning ? ` · 可用 none 关闭: ${formatBoolTag(l1.canDisableReasoning, "是", "否")}` : ""}` +
      `${l1.reasoningParamRejected ? ` ${ANSI.yellow}[网关拒收 reasoning_effort]${ANSI.reset}` : ""}`,
    `  严格 JSON:  ${formatBoolTag(l1.strictJson, "稳定 (适合小脑)", "偏弱 (不建议小脑)")}`,
    `  视觉输入:   ${formatBoolTag(l1.supportsVision)}`,
    `  计费/缓存:  usage=${l1.returnsUsage ? "标准返回" : "缺失"} · prompt_cache=${l1.supportsPromptCache ? "已命中" : "未观测"}`,
  ];

  if (l2) {
    lines.push(
      `  ${ANSI.dim}── L2 Agent 实战行为 ──${ANSI.reset}`,
      `  抗工具惯性: ${formatBoolTag(l2.chatNoToolDiscipline, "克制", "易多余调工具")}`,
      `  报错自纠:   ${formatBoolTag(l2.errorRecovery, "通过", "偏弱")}`,
      `  局部精准改: ${formatBoolTag(l2.editPrecision, "精准", "易整段重写/编造")}`,
    );
  }

  if (tuning.appliedReasons.length > 0) {
    lines.push(`  ${ANSI.cyan}⚙ 已生效自动调优 (${tuning.appliedReasons.length} 项):${ANSI.reset}`);
    for (const reason of tuning.appliedReasons) {
      lines.push(`    • ${reason}`);
    }
  } else {
    lines.push(`  ${ANSI.green}⚙ 自动调优: 能力全面，保持标准最优运行策略${ANSI.reset}`);
  }
  return `${lines.join("\n")}\n`;
}

async function defaultConfirmDuplicate(opts: {
  existing: ModelProfile;
  wantDeep: boolean;
}): Promise<DuplicateProbeAction> {
  if (!input.isTTY || !output.isTTY) {
    return "cancel";
  }
  const dateStr = formatDateShort(opts.existing.probedAt);
  if (opts.wantDeep && opts.existing.depth === "fast") {
    const pick = await promptInteractiveChoice({
      question: `已存在 [${opts.existing.key}] 的 L1 能力档案（${dateStr}），如何继续？`,
      allowCustom: false,
      options: [
        { label: "仅补充运行 L2 实战行为探针（推荐）", description: "保留已有 L1 结果，节省 Token" },
        { label: "全量重新探测并覆盖（L0 + L1 + L2）", description: "重跑所有探针" },
        { label: "取消，沿用现有档案", description: "不发起任何模型请求" },
      ],
    });
    if (pick.cancelled || pick.selectedIndex === 2) return "cancel";
    return pick.selectedIndex === 1 ? "overwrite" : "supplement-l2";
  }

  const pick = await promptInteractiveChoice({
    question: `已存在 [${opts.existing.key}] 的 ${opts.existing.depth.toUpperCase()} 能力档案（${dateStr}），是否重新探测并覆盖？`,
    allowCustom: false,
    options: [
      { label: "取消，沿用现有档案（默认）", description: "不重复消耗 Token" },
      { label: "重新探测并覆盖现有档案", description: "重新执行探针并更新本地档案" },
    ],
  });
  if (pick.cancelled || pick.selectedIndex !== 1) return "cancel";
  return "overwrite";
}

function parseDetectionArgs(rest: string[]): {
  sub: "probe" | "show" | "list" | "reset";
  modelArg: string;
  deep: boolean;
  force: boolean;
} {
  let deep = false;
  let force = false;
  const positional: string[] = [];
  for (const tok of rest) {
    const lower = tok.toLowerCase();
    if (lower === "--deep" || lower === "-d") {
      deep = true;
    } else if (lower === "--force" || lower === "-f") {
      force = true;
    } else if (tok.trim()) {
      positional.push(tok.trim());
    }
  }
  const head = (positional[0] ?? "").toLowerCase();
  const subMap: Record<string, "show" | "list" | "reset"> = {
    show: "show",
    info: "show",
    list: "list",
    ls: "list",
    reset: "reset",
    rm: "reset",
    delete: "reset",
  };
  const matchedSub = subMap[head];
  if (matchedSub) {
    return {
      sub: matchedSub,
      modelArg: positional.slice(1).join(" ").trim(),
      deep,
      force,
    };
  }
  return {
    sub: "probe",
    modelArg: positional.join(" ").trim(),
    deep,
    force,
  };
}

/**
 * `/model-detection` 斜杠命令处理器：
 * - 按纯模型名探测并持久化能力档案，跨提供商复用；
 * - 重复探测时展示旧档案摘要并弹出确认（`--force` 可跳过）；
 * - 支持 `show` / `list` / `reset` 与 `--deep`。
 */
export async function handleModelDetectionCommand(
  parsed: ParsedSlashInput,
  ctx: SlashCommandContext,
  deps: ModelDetectionDeps = {},
): Promise<boolean | null> {
  if (parsed.cmd !== "/model-detection") return null;

  const profilesPath = deps.profilesPath ?? getDefaultModelProfilesPath();
  const confirmDuplicate = deps.confirmDuplicate ?? defaultConfirmDuplicate;
  const probeRunner = deps.probeRunner ?? runModelProbe;
  const { sub, modelArg, deep, force } = parseDetectionArgs(parsed.rest);
  const targetModel = modelArg || ctx.getModel();
  const key = normalizeModelProfileKey(targetModel);

  const subHandlers: Record<"show" | "list" | "reset", () => boolean> = {
    list: () => {
      const profiles = listModelProfiles(profilesPath);
      if (profiles.length === 0) {
        console.log(
          `${ANSI.dim}暂无已探测的模型能力档案。运行 /model-detection 即可探测当前模型 (${ctx.getModel()})。${ANSI.reset}\n`,
        );
        return false;
      }
      console.log(
        `${ANSI.cyan}🔬 已保存模型能力档案 (${profiles.length} · ${profilesPath}):${ANSI.reset}`,
      );
      for (const p of profiles) {
        const tuningCount = resolveModelTuning(p).appliedReasons.length;
        console.log(
          `  ${ANSI.cyan}${p.key.padEnd(28)}${ANSI.reset} ` +
            `[${p.depth}] tools=${p.l1.toolCalling} · parallel=${p.l1.parallelTools ? "Y" : "N"} · ` +
            `think=${p.l1.supportsReasoning ? "Y" : "N"} · json=${p.l1.strictJson ? "Y" : "N"} · ` +
            `vision=${p.l1.supportsVision ? "Y" : "N"} · 调优=${tuningCount}项 ${ANSI.dim}(${formatDateShort(p.probedAt)})${ANSI.reset}`,
        );
      }
      console.log(
        `${ANSI.dim}  查看详情: /model-detection show <模型名> · 清除: /model-detection reset <模型名>${ANSI.reset}\n`,
      );
      return false;
    },
    show: () => {
      const existing = getModelProfile(targetModel, profilesPath);
      if (!existing) {
        console.log(
          `${ANSI.yellow}模型 [${key || targetModel}] 尚无能力档案。运行 /model-detection ${modelArg ? targetModel : ""} 开始探测。${ANSI.reset}\n`,
        );
        return false;
      }
      console.log(formatProfileReport(existing));
      return false;
    },
    reset: () => {
      const removed = deleteModelProfile(targetModel, profilesPath);
      console.log(
        removed
          ? `${ANSI.green}✓ 已清除模型 [${key}] 的能力档案，恢复默认策略。${ANSI.reset}\n`
          : `${ANSI.yellow}未找到模型 [${key || targetModel}] 的能力档案。${ANSI.reset}\n`,
      );
      return false;
    },
  };

  if (sub !== "probe") {
    return subHandlers[sub]();
  }

  const existing = getModelProfile(targetModel, profilesPath);
  let runMode: ProbeRunMode = deep ? "deep" : "fast";

  if (existing && !force) {
    console.log(formatProfileReport(existing));
    const action = await confirmDuplicate({ existing, wantDeep: deep });
    if (action === "cancel") {
      const hint =
        !input.isTTY || !output.isTTY
          ? "（非交互终端默认跳过重复探测，如需强制覆盖请加 --force）"
          : "已保留现有档案，未重新探测。";
      console.log(`${ANSI.dim}${hint}${ANSI.reset}\n`);
      return false;
    }
    if (action === "supplement-l2") {
      runMode = "deep-only";
    }
  }

  console.log(
    `${ANSI.cyan}🔬 开始探测模型能力: ${targetModel}${ANSI.reset} ${ANSI.dim}(档案主键: ${key} · 模式: ${runMode})${ANSI.reset}`,
  );

  let result;
  try {
    result = await probeRunner({
      client: ctx.getClient(),
      model: targetModel,
      mode: runMode,
      knownModels: ctx.getCachedModels(),
      onProgress: (ev) => {
        if (ev.status === "start") {
          console.log(`  ${ANSI.dim}⋯ [${ev.layer}] ${ev.label}...${ANSI.reset}`);
        } else {
          const icon = ev.status === "pass" ? `${ANSI.green}✓${ANSI.reset}` : `${ANSI.yellow}⚠${ANSI.reset}`;
          console.log(
            `  ${icon} [${ev.layer}] ${ev.label}${ev.detail ? ` ${ANSI.dim}(${ev.detail})${ANSI.reset}` : ""}`,
          );
        }
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${ANSI.red}[探测失败] ${msg}${ANSI.reset}\n`);
    return false;
  }

  const finalProfile =
    runMode === "deep-only" && existing
      ? mergeModelProfileL2(existing, result.profile)
      : result.profile;

  saveModelProfile(finalProfile, profilesPath);
  console.log("");
  console.log(formatProfileReport(finalProfile, result.probeNotes));
  console.log(
    `${ANSI.green}✓ 已保存至 ${profilesPath}（以后切到该模型自动复用并生效，无需重复探测）${ANSI.reset}\n`,
  );
  return false;
}
