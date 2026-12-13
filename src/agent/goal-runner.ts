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

export type GoalStatus = "running" | "done" | "stopped" | "failed";

export const DEFAULT_GOAL_MAX_ROUNDS = 8;
export const DEFAULT_GOAL_DONE_RETENTION_HOURS = 12;
export const DEFAULT_GOAL_RETENTION_DAYS = 3;

export interface ParsedGoalArgs {
  subcommand?: "list" | "clean";
  goal: string;
  verifyCmd?: string;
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

  let verifyCmd: string | undefined;
  let maxRounds = DEFAULT_GOAL_MAX_ROUNDS;
  let rest = trimmed;

  // 循环提取前缀选项（支持任意顺序的 --verify "..." 与 --max-rounds N）
  while (true) {
    const verifyQuoted = rest.match(/^--verify\s+(?:"([^"]+)"|'([^']+)')\s*/);
    if (verifyQuoted) {
      verifyCmd = (verifyQuoted[1] ?? verifyQuoted[2] ?? "").trim() || undefined;
      rest = rest.slice(verifyQuoted[0].length);
      continue;
    }
    const verifySimple = rest.match(/^--verify\s+(\S+)\s*/);
    if (verifySimple) {
      verifyCmd = verifySimple[1]!.trim();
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
    verifyCmd,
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
 * 构造首轮持久自治目标指令
 */
export function buildGoalInitialPrompt(
  goal: string,
  verifyCmd?: string,
  maxRounds: number = DEFAULT_GOAL_MAX_ROUNDS,
): string {
  const verifyRule = verifyCmd
    ? `- **硬性验收门禁**：你宣称完工后，系统会自动执行 \`${verifyCmd}\`，只有退出码为 0 才算真正完成；失败会自动退回给你继续修复。\n`
    : "";
  return (
    `[Goal 持久自治模式 · 最多 ${maxRounds} 轮接力]\n` +
    `请全力、彻底地完成以下目标，不要半途交差或只写骨架让用户自己补齐：\n` +
    `- 每轮尽量用并行只读工具高效定位，然后扎实写完代码并自我验证；\n` +
    verifyRule +
    `- **完成协议**：只有在全部需求彻底落地且验证通过后，才在回复末尾单独输出 \`<GOAL_DONE>\`；如果本轮只完成了部分阶段，直接汇报已完成项与下一步，系统会自动接力下一轮。\n\n` +
    `总目标：${goal}`
  );
}

/**
 * 构造下一轮自动接力续跑指令（或验收集失败驳回指令）
 */
export function buildGoalContinuePrompt(params: {
  round: number;
  maxRounds: number;
  goal: string;
  verifyFailure?: string;
}): string {
  if (params.verifyFailure) {
    return (
      `[Goal 第 ${params.round}/${params.maxRounds} 轮 · 验收未通过，驳回完工]\n` +
      `系统执行验收命令失败，输出如下：\n\`\`\`\n${params.verifyFailure}\n\`\`\`\n` +
      `请定位根因并彻底修复，全部通过后再次在回复末尾输出 \`<GOAL_DONE>\`。`
    );
  }
  return (
    `[Goal 第 ${params.round}/${params.maxRounds} 轮 · 自动接力续跑]\n` +
    `总目标尚未标记完成：${params.goal}\n` +
    `请基于当前进度继续推进剩余工作并验证，全部彻底完成后在回复末尾输出 \`<GOAL_DONE>\`。`
  );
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
  const proc = Bun.spawn(["bash", "-lc", command], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // 忽略
    }
  }, timeoutMs);

  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      // 忽略
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
    const clipped =
      combined.length > 2400
        ? `...（前略）\n${combined.slice(-2400)}`
        : combined || "(无输出)";
    return {
      ok: !timedOut && exitCode === 0,
      exitCode: timedOut ? -1 : exitCode,
      output: timedOut ? `[验收超时 ${timeoutMs}ms]\n${clipped}` : clipped,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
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
