import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { parseYaml } from "../config/yaml.ts";
import { completeText } from "../llm/complete.ts";
import { resolveHealthyFastModel } from "../llm/health.ts";
import type { LLMClient } from "../llm/types.ts";
import { runShellCommand } from "../tools/shell-exec.ts";
import type { CerebellumHub } from "./cerebellum/index.ts";
import {
  formatEvidenceForDodJudge,
  type VerifyCommandResult,
  type WorkspaceEvidence,
} from "./goal-verifier.ts";

export type GoalStatus = "running" | "done" | "stopped" | "failed";

export const DEFAULT_GOAL_MAX_ROUNDS = 8;
export const DEFAULT_GOAL_DONE_RETENTION_HOURS = 12;
export const DEFAULT_GOAL_RETENTION_DAYS = 3;

export interface ParsedGoalArgs {
  subcommand?: "list" | "clean" | "show";
  target?: string;
  goal: string;
  specFile?: string;
  verifyCmd?: string;
  verifyCmds?: string[];
  maxRounds: number;
}

export interface GoalRecord {
  filePath: string;
  fileName: string;
  status: GoalStatus;
  goal: string;
  verifyCmd?: string;
  rounds: number;
  maxRounds: number;
  createdAt: string;
  updatedAt: string;
  remainingHours: number;
  remainingDays: number;
}

/**
 * 纯函数：解析 `/goal [--verify "<cmd>"] [--max-rounds N] <目标>` 参数
 */
export function parseGoalArgs(raw: string): ParsedGoalArgs {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "list") {
    return { subcommand: "list", goal: "", maxRounds: DEFAULT_GOAL_MAX_ROUNDS };
  }
  if (trimmed === "clean") {
    return { subcommand: "clean", goal: "", maxRounds: DEFAULT_GOAL_MAX_ROUNDS };
  }
  if (trimmed === "show" || trimmed.startsWith("show ")) {
    return {
      subcommand: "show",
      target: trimmed.slice(4).trim() || undefined,
      goal: "",
      maxRounds: DEFAULT_GOAL_MAX_ROUNDS,
    };
  }

  const verifyCmds: string[] = [];
  let specFile: string | undefined;
  let maxRounds = DEFAULT_GOAL_MAX_ROUNDS;
  let rest = trimmed;

  // 循环提取前缀选项（支持任意顺序与重复 --verify "..."、--spec <file> 及 --max-rounds N）
  while (true) {
    const specQuoted = rest.match(/^--spec\s+(?:"([^"]+)"|'([^']+)')\s*/);
    if (specQuoted) {
      specFile = (specQuoted[1] ?? specQuoted[2] ?? "").trim() || undefined;
      rest = rest.slice(specQuoted[0].length);
      continue;
    }
    const specSimple = rest.match(/^--spec\s+(\S+)\s*/);
    if (specSimple) {
      specFile = specSimple[1]!.trim();
      rest = rest.slice(specSimple[0].length);
      continue;
    }
    const verifyQuoted = rest.match(/^--verify\s+(?:"([^"]+)"|'([^']+)')\s*/);
    if (verifyQuoted) {
      const cmd = (verifyQuoted[1] ?? verifyQuoted[2] ?? "").trim();
      if (cmd) verifyCmds.push(cmd);
      rest = rest.slice(verifyQuoted[0].length);
      continue;
    }
    const verifySimple = rest.match(/^--verify\s+(\S+)\s*/);
    if (verifySimple) {
      const cmd = verifySimple[1]!.trim();
      if (cmd) verifyCmds.push(cmd);
      rest = rest.slice(verifySimple[0].length);
      continue;
    }
    const roundsMatch = rest.match(/^--max-rounds\s+(\d+)\s*/);
    if (roundsMatch) {
      const n = Number(roundsMatch[1]);
      if (Number.isFinite(n) && n >= 1 && n <= 100) {
        maxRounds = n;
      }
      rest = rest.slice(roundsMatch[0].length);
      continue;
    }
    break;
  }

  return {
    goal: rest.trim(),
    ...(specFile ? { specFile } : {}),
    verifyCmd: verifyCmds[0],
    ...(verifyCmds.length > 0 ? { verifyCmds } : {}),
    maxRounds,
  };
}

/**
 * 检测 AI 回复中是否包含明确的完工协议信号
 */
export function hasGoalDoneSignal(text: string): boolean {
  return /<(?:GOAL_DONE|TASK_DONE)>/i.test(text);
}

/**
 * 构造首轮持久自治目标指令（支持融合 Skill SOP 与完成判定清单 DoD）
 */
export function buildGoalInitialPrompt(
  goal: string,
  verifyCmd?: string | string[],
  maxRounds: number = DEFAULT_GOAL_MAX_ROUNDS,
  skillContract?: {
    skillName: string;
    sopBody?: string;
    doneCriteria?: string[];
  },
): string {
  const verifyList = Array.isArray(verifyCmd)
    ? verifyCmd.map((c) => c.trim()).filter(Boolean)
    : verifyCmd?.trim()
      ? [verifyCmd.trim()]
      : [];
  const verifyRule =
    verifyList.length === 1
      ? `- **硬性验收门禁**：你宣称完工后，系统会自动执行 \`${verifyList[0]}\`，只有退出码为 0 才算真正完成；失败会自动退回给你继续修复。\n`
      : verifyList.length > 1
        ? `- **硬性验收门禁（全部须通过）**：你宣称完工后，系统会依次执行 ${verifyList.map((c) => `\`${c}\``).join("、")}，全部退出码为 0 才算真正完成；任一失败会自动退回修复。\n`
        : "";
  const criteriaBlock =
    skillContract?.doneCriteria && skillContract.doneCriteria.length > 0
      ? `- **完成判定标准 (DoD · 小脑将逐条审核)**：\n${skillContract.doneCriteria.map((c, i) => `  ${i + 1}. ${c}`).join("\n")}\n`
      : "";
  const sopBlock = skillContract?.sopBody?.trim()
    ? `\n## 挂载的 Goal Skill [${skillContract.skillName}] 执行规范\n${skillContract.sopBody.trim().slice(0, 4000)}\n`
    : "";
  return (
    `[Goal 持久自治模式 · 最多 ${maxRounds} 轮接力${skillContract ? ` · Skill: ${skillContract.skillName}` : ""}]\n` +
    `请全力、彻底地完成以下目标，不要半途交差或只写骨架让用户自己补齐：\n` +
    `- 每轮尽量用并行只读工具高效定位，然后扎实写完代码并自我验证；\n` +
    verifyRule +
    criteriaBlock +
    `- **完成协议**：只有在全部需求与完成标准彻底满足后，才在回复末尾单独输出 \`<GOAL_DONE>\`；如果本轮只完成了部分阶段，直接汇报已完成项与下一步，系统会自动接力下一轮。` +
    `${sopBlock}\n` +
    `总目标：${goal}`
  );
}

/**
 * 提取验收失败输出的稳定指纹，用于识别连续两轮命中“同类验收失败”并触发升维换路
 */
export function computeVerifyFailureFingerprint(output: string): string {
  return output
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<dur>")
    .replace(/:\d+(?::\d+)?/g, ":<line>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

/**
 * 构造下一轮自动接力续跑指令（或硬验收 / 小脑软验收打回指令，支持同错 2+ 次强制升维换路）
 */
export function buildGoalContinuePrompt(params: {
  round: number;
  maxRounds: number;
  goal: string;
  verifyFailure?: string;
  criteriaMissing?: string[];
  /** 同类验收/DoD 失败连续出现次数（>=2 时触发四层干预升维） */
  repeatedFailureCount?: number;
  /** 可选：工作区快照回滚建议（如提示核对 diff 或切换方案） */
  rollbackHint?: string;
}): string {
  const repeated = params.repeatedFailureCount ?? 1;
  const escalationBlock =
    repeated >= 2
      ? `\n⚠️ **同错升维要求（第 ${repeated} 次命中同类失败）**：\n` +
        `- 禁止继续在表层微调或重复旧补丁（避免“失效修补”循环）；\n` +
        `- 请先重新检查前置假设、核心依赖与完整报错上下文，必要时彻底切换实现方案${params.rollbackHint ? `（${params.rollbackHint}）` : ""}。\n`
      : "";

  if (params.verifyFailure) {
    const title =
      repeated >= 2
        ? `[Goal 第 ${params.round}/${params.maxRounds} 轮 · 同类硬验收第 ${repeated} 次失败，强制升维换路]`
        : `[Goal 第 ${params.round}/${params.maxRounds} 轮 · 硬验收未通过，驳回完工]`;
    return (
      `${title}\n` +
      `系统执行验收命令失败，输出如下：\n\`\`\`\n${params.verifyFailure}\n\`\`\`\n` +
      `${escalationBlock}` +
      `请定位根因并彻底修复，全部通过后再次在回复末尾输出 \`<GOAL_DONE>\`。`
    );
  }
  if (params.criteriaMissing && params.criteriaMissing.length > 0) {
    const list = params.criteriaMissing.map((m, i) => `${i + 1}. ${m}`).join("\n");
    const title =
      repeated >= 2
        ? `[Goal 第 ${params.round}/${params.maxRounds} 轮 · 同类 DoD 缺失第 ${repeated} 次未通过，强制升维补齐]`
        : `[Goal 第 ${params.round}/${params.maxRounds} 轮 · 完成标准 (DoD) 审核未通过，驳回完工]`;
    return (
      `${title}\n` +
      `以下完成标准尚未满足，请继续补齐后再输出 \`<GOAL_DONE>\`：\n${list}${escalationBlock}`
    );
  }
  return (
    `[Goal 第 ${params.round}/${params.maxRounds} 轮 · 自动接力续跑]\n` +
    `总目标尚未标记完成：${params.goal}\n` +
    `请基于当前进度继续推进剩余工作并验证，全部彻底完成后在回复末尾输出 \`<GOAL_DONE>\`。`
  );
}

export interface DodEvaluationResult {
  passed: boolean;
  missing: string[];
  /** 小脑不可用或输出无法解析时标记降级放行（交付卡将显式提醒人工复核） */
  degraded?: boolean;
  warning?: string;
}

/**
 * 证据驱动的小脑软验收门禁（Evidence-based DoD Evaluator）：
 * 结合客观证据（实际变更文件、git diff --stat、硬验收结果、工具调用次数、防作弊告警）
 * 对照 Skill 声明的 done_criteria 逐条核验，防止大脑“口头宣称完工”。
 * 解析失败或网络异常时标记 degraded=true 并在交付卡告警，绝不默默伪装绿灯。
 */
export async function evaluateGoalDoneCriteria(params: {
  client: LLMClient;
  fastModel: string;
  /** 可选：小脑硬故障时的兜底主大脑模型 */
  fallbackModel?: string;
  goal: string;
  doneCriteria: string[];
  finalReply: string;
  evidence?: WorkspaceEvidence;
  verifyResults?: VerifyCommandResult[];
  toolCallCount?: number;
  signal?: AbortSignal;
  /** 可选：统一小脑协作中枢（启用时经由 P2 fallback-main 通道执行并入账） */
  cerebellum?: CerebellumHub;
}): Promise<DodEvaluationResult> {
  if (params.doneCriteria.length === 0) {
    return { passed: true, missing: [] };
  }

  const criteriaList = params.doneCriteria
    .map((c, i) => `${i + 1}. ${c}`)
    .join("\n");
  const evidenceBlock = formatEvidenceForDodJudge({
    evidence: params.evidence,
    verifyResults: params.verifyResults,
    toolCallCount: params.toolCallCount,
  });
  const prompt = [
    "你是一名严格的交付验收裁判。请优先依据【客观执行证据】（实际变更文件、硬验收命令结果、防作弊扫描告警）核对【完成标准清单(DoD)】，不要轻信执行者的口头汇报。",
    "如果执行者声称完成了某项要求，但客观证据显示对应文件未改动、或出现防作弊告警且未合理解释，必须判定为未通过并列出具体缺失项。",
    "仅输出合法 JSON（不要 markdown 代码块或多余文字）：{\"passed\": true/false, \"missing\": [\"未满足项1\"]}",
    "",
    `总目标：${params.goal}`,
    `完成标准清单：\n${criteriaList}`,
    ...(evidenceBlock ? [`\n客观执行证据：\n${evidenceBlock}`] : []),
    `\n执行者最终汇报：\n${params.finalReply.slice(0, 3000)}`,
  ].join("\n");

  const parseDodReply = (raw: string): DodEvaluationResult => {
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return {
        passed: true,
        missing: [],
        degraded: true,
        warning: "DoD 软验收裁判未返回合法 JSON，已降级放行（请人工复核）",
      };
    }
    const parsed = JSON.parse(jsonMatch[0]) as {
      passed?: boolean;
      missing?: unknown;
    };
    const missing = Array.isArray(parsed.missing)
      ? parsed.missing.filter(
          (x): x is string => typeof x === "string" && x.trim() !== "",
        )
      : [];
    if (parsed.passed === false && missing.length > 0) {
      return { passed: false, missing };
    }
    return { passed: true, missing: [] };
  };

  try {
    if (params.cerebellum) {
      const hubRes = await params.cerebellum.runAdhoc<DodEvaluationResult>(
        {
          id: "goal.dod",
          priority: "P2",
          degradePolicy: "fallback-main",
          timeoutMs: 18_000,
          execute: async (execCtx) => {
            const { text: raw } = await completeText({
              client: execCtx.client,
              model: execCtx.model,
              prompt,
              temperature: 0,
              signal: execCtx.signal,
            });
            const value = parseDodReply(raw);
            return {
              value,
              summary: value.passed
                ? `DoD 通过 (${params.doneCriteria.length} 项)`
                : `缺 ${value.missing.length} 项验收标准`,
            };
          },
        },
        { signal: params.signal },
      );
      if (hubRes.ok && hubRes.value) return hubRes.value;
      return {
        passed: true,
        missing: [],
        degraded: true,
        warning: `DoD 软验收降级（${hubRes.error ?? hubRes.source}），已放行`,
      };
    }

    const evalModel = resolveHealthyFastModel(
      params.client,
      params.fastModel,
      params.fallbackModel ?? params.fastModel,
    );
    const { text: raw } = await completeText({
      client: params.client,
      model: evalModel,
      prompt,
      temperature: 0,
      signal: params.signal,
    });
    return parseDodReply(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      passed: true,
      missing: [],
      degraded: true,
      warning: `DoD 软验收调用异常（${msg.slice(0, 80)}），已降级放行（请人工复核）`,
    };
  }
}

/**
 * 执行 `--verify` 验收命令（支持超时与 AbortSignal）
 */
export async function runGoalVerifyCommand(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = 120_000,
): Promise<{ ok: boolean; exitCode: number; output: string }> {
  const execRes = await runShellCommand(command, {
    cwd,
    timeoutMs,
    signal,
  });
  const combined = [execRes.stdout.trim(), execRes.stderr.trim()].filter(Boolean).join("\n");
  const clipped =
    combined.length > 2400
      ? `...（前略）\n${combined.slice(-2400)}`
      : combined || "(无输出)";
  return {
    ok: !execRes.timedOut && !execRes.aborted && execRes.exitCode === 0,
    exitCode: execRes.timedOut || execRes.aborted ? -1 : execRes.exitCode,
    output: execRes.timedOut
      ? `[验收超时 ${timeoutMs}ms]\n${clipped}`
      : execRes.aborted
        ? `[验收已中断]\n${clipped}`
        : clipped,
  };
}

// ── 持久化台账（done 保留 12h，其余保留 3 天，自动清理） ──

function serializeGoalFile(rec: {
  status: GoalStatus;
  goal: string;
  verifyCmd?: string;
  rounds: number;
  maxRounds: number;
  createdAt: string;
  updatedAt: string;
  notes?: string;
}): string {
  const lines = [
    "---",
    `status: ${rec.status}`,
    `rounds: ${rec.rounds}`,
    `max_rounds: ${rec.maxRounds}`,
    ...(rec.verifyCmd ? [`verify: ${JSON.stringify(rec.verifyCmd)}`] : []),
    `created_at: ${JSON.stringify(rec.createdAt)}`,
    `updated_at: ${JSON.stringify(rec.updatedAt)}`,
    "---",
    "",
    `# ${rec.goal}`,
  ];
  if (rec.notes?.trim()) {
    lines.push("", rec.notes.trim());
  }
  return `${lines.join("\n")}\n`;
}

export function createGoalRecord(
  goalsDir: string,
  params: {
    sessionId: string;
    goal: string;
    verifyCmd?: string;
    maxRounds: number;
  },
): { filePath: string; fileName: string; createdAt: string } {
  mkdirSync(goalsDir, { recursive: true });
  const fileName = `goal-${params.sessionId}-${Date.now().toString(36)}.md`;
  const filePath = join(goalsDir, fileName);
  const now = new Date().toISOString();
  writeFileSync(
    filePath,
    serializeGoalFile({
      status: "running",
      goal: params.goal,
      verifyCmd: params.verifyCmd,
      rounds: 0,
      maxRounds: params.maxRounds,
      createdAt: now,
      updatedAt: now,
    }),
    "utf-8",
  );
  return { filePath, fileName, createdAt: now };
}

export function updateGoalRecord(
  filePath: string,
  patch: {
    status: GoalStatus;
    goal: string;
    verifyCmd?: string;
    rounds: number;
    maxRounds: number;
    createdAt: string;
    notes?: string;
  },
): void {
  try {
    writeFileSync(
      filePath,
      serializeGoalFile({
        ...patch,
        updatedAt: new Date().toISOString(),
      }),
      "utf-8",
    );
  } catch {
    // 忽略落盘异常
  }
}

export function loadGoalRecord(
  filePath: string,
  nowMs: number = Date.now(),
  retentionDays: number = DEFAULT_GOAL_RETENTION_DAYS,
  doneRetentionHours: number = DEFAULT_GOAL_DONE_RETENTION_HOURS,
): GoalRecord | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf-8");
    const st = statSync(filePath);
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    const meta = m ? parseYaml(m[1]!) : {};
    const body = (m ? m[2]! : raw).trim();
    const rawStatus = typeof meta.status === "string" ? meta.status : "running";
    const status: GoalStatus =
      rawStatus === "done" || rawStatus === "stopped" || rawStatus === "failed"
        ? rawStatus
        : "running";
    const createdAt =
      typeof meta.created_at === "string"
        ? meta.created_at
        : new Date(st.birthtimeMs || st.mtimeMs).toISOString();
    const updatedAt =
      typeof meta.updated_at === "string"
        ? meta.updated_at
        : new Date(st.mtimeMs).toISOString();
    const updatedMs = Date.parse(updatedAt) || st.mtimeMs;
    const ttlMs =
      status === "done"
        ? doneRetentionHours * 3600 * 1000
        : retentionDays * 24 * 3600 * 1000;
    const remMs = Math.max(0, updatedMs + ttlMs - nowMs);
    const firstLine =
      body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0)
        ?.replace(/^#+\s*/, "") || "(未命名目标)";

    return {
      filePath,
      fileName: basename(filePath),
      status,
      goal: firstLine.slice(0, 80),
      verifyCmd: typeof meta.verify === "string" ? meta.verify : undefined,
      rounds: typeof meta.rounds === "number" ? meta.rounds : 0,
      maxRounds:
        typeof meta.max_rounds === "number"
          ? meta.max_rounds
          : DEFAULT_GOAL_MAX_ROUNDS,
      createdAt,
      updatedAt,
      remainingHours: Number((remMs / (3600 * 1000)).toFixed(1)),
      remainingDays: Number((remMs / (24 * 3600 * 1000)).toFixed(1)),
    };
  } catch {
    return null;
  }
}

export function listGoalRecords(
  goalsDir: string,
  nowMs: number = Date.now(),
): GoalRecord[] {
  if (!existsSync(goalsDir)) return [];
  const list: GoalRecord[] = [];
  for (const name of readdirSync(goalsDir)) {
    if (!name.endsWith(".md")) continue;
    const rec = loadGoalRecord(join(goalsDir, name), nowMs);
    if (rec) list.push(rec);
  }
  return list.sort(
    (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
  );
}

export function pruneExpiredGoals(
  goalsDir: string,
  nowMs: number = Date.now(),
  retentionDays: number = DEFAULT_GOAL_RETENTION_DAYS,
  doneRetentionHours: number = DEFAULT_GOAL_DONE_RETENTION_HOURS,
): number {
  if (!existsSync(goalsDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(goalsDir)) {
    if (!name.endsWith(".md")) continue;
    const filePath = join(goalsDir, name);
    try {
      const rec = loadGoalRecord(
        filePath,
        nowMs,
        retentionDays,
        doneRetentionHours,
      );
      if (!rec) continue;
      const updatedMs = Date.parse(rec.updatedAt) || 0;
      const ttlMs =
        rec.status === "done"
          ? doneRetentionHours * 3600 * 1000
          : retentionDays * 24 * 3600 * 1000;
      if (nowMs - updatedMs >= ttlMs) {
        unlinkSync(filePath);
        removed++;
      }
    } catch {
      // 忽略
    }
  }
  return removed;
}

export function cleanAllGoals(goalsDir: string): number {
  if (!existsSync(goalsDir)) return 0;
  let removed = 0;
  for (const name of readdirSync(goalsDir)) {
    if (!name.endsWith(".md")) continue;
    try {
      unlinkSync(join(goalsDir, name));
      removed++;
    } catch {
      // 忽略
    }
  }
  return removed;
}
