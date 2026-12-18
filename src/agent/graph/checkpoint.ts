import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { getProjectDataDir } from "../../paths.ts";
import type { SnapshotManager } from "../../snapshot/manager.ts";
import type { GraphCheckpointHook } from "./engine.ts";
import type { GraphCheckpointRecord, GraphRunStatus } from "./types.ts";

export interface GraphRunListItem {
  runId: string;
  graphName: string;
  status: "running" | GraphRunStatus;
  checkpointCount: number;
  lastCheckpointId: string;
  nextReadyNodes: string[];
  updatedAt: string;
  hasWorkspaceSnapshot: boolean;
}

/**
 * 追加式树形 JSONL Checkpoint 存储（`.forkagent/graphs/<runId>.jsonl`）：
 * - 每节点/波次完成后追加落盘，支持失败续跑（resume）、HITL 恢复与任意检查点分叉（fork）
 * - 可选联动 SnapshotManager 记录工作区快照 ID，实现“状态 + 磁盘”原子回溯
 */
export class GraphCheckpointStore {
  constructor(readonly dir: string) {}

  getRunFilePath(runId: string): string {
    const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(this.dir, `${safeId}.jsonl`);
  }

  save(record: GraphCheckpointRecord): void {
    if (!existsSync(this.dir)) {
      mkdirSync(this.dir, { recursive: true });
    }
    const filePath = this.getRunFilePath(record.runId);
    appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf-8");
  }

  loadRun(runId: string): GraphCheckpointRecord[] {
    const filePath = this.getRunFilePath(runId);
    if (!existsSync(filePath)) return [];
    const lines = readFileSync(filePath, "utf-8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const records: GraphCheckpointRecord[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as GraphCheckpointRecord;
        if (parsed && parsed.type === "checkpoint" && parsed.checkpointId) {
          records.push(parsed);
        }
      } catch {
        // 忽略损坏尾行
      }
    }
    return records;
  }

  getLatestCheckpoint(runId: string): GraphCheckpointRecord | undefined {
    const records = this.loadRun(runId);
    return records.length > 0 ? records[records.length - 1] : undefined;
  }

  getCheckpoint(
    runId: string,
    checkpointId: string,
  ): GraphCheckpointRecord | undefined {
    const records = this.loadRun(runId);
    return records.find(
      (r) =>
        r.checkpointId === checkpointId ||
        r.checkpointId.startsWith(checkpointId),
    );
  }

  listRuns(limit = 20): GraphRunListItem[] {
    if (!existsSync(this.dir)) return [];
    const files = readdirSync(this.dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({
        file: f,
        mtime: statSync(join(this.dir, f)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit);

    const items: GraphRunListItem[] = [];
    for (const { file } of files) {
      const runId = file.replace(/\.jsonl$/i, "");
      const records = this.loadRun(runId);
      if (records.length === 0) continue;
      const latest = records[records.length - 1]!;
      items.push({
        runId: latest.runId,
        graphName: latest.graphName,
        status: latest.status,
        checkpointCount: records.length,
        lastCheckpointId: latest.checkpointId,
        nextReadyNodes: latest.nextReadyNodes,
        updatedAt: latest.createdAt,
        hasWorkspaceSnapshot: records.some((r) => Boolean(r.workspaceSnapshotId)),
      });
    }
    return items;
  }

  /**
   * 轻量查找最近 1 条处于 paused_for_human 的挂起运行（用于跨轮自动唤醒 AI 续跑；目录不存在时 O(1) 返回）
   */
  findLatestPausedRun(): GraphCheckpointRecord | undefined {
    const runs = this.listRuns(10);
    const paused = runs.find((r) => r.status === "paused_for_human");
    if (!paused) return undefined;
    return this.getLatestCheckpoint(paused.runId);
  }

  createEngineHook(snapshotManager?: SnapshotManager | null): GraphCheckpointHook {
    return {
      save: (record) => this.save(record),
      captureWorkspaceSnapshot: snapshotManager
        ? async (label) => {
            const snap = await snapshotManager.captureIfChanged({
              tool: "graph",
              step: 0,
              label,
            });
            return snap?.id;
          }
        : undefined,
    };
  }
}

export function getDefaultGraphsDir(cwd: string): string {
  return getProjectDataDir(cwd, "graphs");
}
