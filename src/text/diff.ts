/**
 * 零依赖 Myers Shortest Edit Script 行级 Diff 算法（O((N+M)D)）
 *
 * 位于无环底层 text/，供 cli/diff-render.ts 与 snapshot/fs-store.ts 共用：
 * - 相比 O(N*M) LCS（>400 行即退化全删全增），大文件局部修改（如 5000 行改 30 行）仅需毫秒级且精确对齐；
 * - 仅在极端全文件重写（编辑距离 D > maxEditDistance）时才安全退化，杜绝内存与 CPU 尖峰。
 */

export interface DiffOp {
  kind: "same" | "del" | "add";
  line: string;
}

const DEFAULT_MAX_EDIT_DISTANCE = 2000;

function myersCore(a: string[], b: string[], maxD: number): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const limit = Math.min(n + m, maxD);
  const offset = limit;
  const vSize = 2 * limit + 1;
  const v = new Int32Array(vSize);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= limit; d++) {
    // 仅保存当前轮所需的 [-d, d] 切片（大幅节省内存分配）
    const snap = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      const idx = k + offset;
      let x: number;
      if (k === -d || (k !== d && v[idx - 1]! < v[idx + 1]!)) {
        x = v[idx + 1]!;
      } else {
        x = v[idx - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[idx] = x;
      snap[k + d] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    trace.push(snap);
    if (foundD !== -1) break;
  }

  if (foundD === -1) return null;

  const reversed: DiffOp[] = [];
  let x = n;
  let y = m;

  for (let d = foundD; d > 0; d--) {
    const prev = trace[d - 1]!;
    const prevD = d - 1;
    const k = x - y;

    const getPrev = (diag: number): number => prev[diag + prevD] ?? 0;

    let prevK: number;
    if (k === -d || (k !== d && getPrev(k - 1) < getPrev(k + 1))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = getPrev(prevK);
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      reversed.push({ kind: "same", line: a[x - 1]! });
      x--;
      y--;
    }

    if (x === prevX) {
      reversed.push({ kind: "add", line: b[y - 1]! });
      y--;
    } else {
      reversed.push({ kind: "del", line: a[x - 1]! });
      x--;
    }
  }

  while (x > 0 && y > 0) {
    reversed.push({ kind: "same", line: a[x - 1]! });
    x--;
    y--;
  }

  reversed.reverse();
  return reversed;
}

/**
 * 计算两段文本的行级最小编辑序列（公共前后缀 O(N) 裁剪 + Myers O((N+M)D)）
 */
export function computeMyersLineDiff(
  beforeText: string,
  afterText: string,
  maxEditDistance = DEFAULT_MAX_EDIT_DISTANCE,
): DiffOp[] {
  const a = beforeText === "" ? [] : beforeText.split("\n");
  const b = afterText === "" ? [] : afterText.split("\n");

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "same", line: a[i]! });

  if (midA.length === 0) {
    for (const line of midB) ops.push({ kind: "add", line });
  } else if (midB.length === 0) {
    for (const line of midA) ops.push({ kind: "del", line });
  } else {
    const midOps = myersCore(midA, midB, maxEditDistance);
    if (midOps) {
      ops.push(...midOps);
    } else {
      for (const line of midA) ops.push({ kind: "del", line });
      for (const line of midB) ops.push({ kind: "add", line });
    }
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    ops.push({ kind: "same", line: a[i]! });
  }
  return ops;
}

/**
 * 基于 Myers Diff 生成标准 hunk 级 Unified Patch（供非 Git 快照后端精确展示变更）
 */
export function formatUnifiedPatch(
  relPath: string,
  oldText: string | null,
  newText: string | null,
  contextLines = 3,
): string {
  const oldLabel = oldText === null ? "/dev/null" : `a/${relPath}`;
  const newLabel = newText === null ? "/dev/null" : `b/${relPath}`;

  if (oldText === null || newText === null) {
    const oldLines = oldText === null ? [] : oldText.split("\n");
    const newLines = newText === null ? [] : newText.split("\n");
    return [
      `--- ${oldLabel}`,
      `+++ ${newLabel}`,
      `@@ -${oldText === null ? 0 : 1},${oldLines.length} +${newText === null ? 0 : 1},${newLines.length} @@`,
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`),
    ].join("\n");
  }

  const ops = computeMyersLineDiff(oldText, newText);
  const changedIndices: number[] = [];
  const linePos: Array<{ oldNo: number; newNo: number }> = [];
  let oldCur = 1;
  let newCur = 1;

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    linePos.push({ oldNo: oldCur, newNo: newCur });
    if (op.kind === "same") {
      oldCur++;
      newCur++;
    } else if (op.kind === "del") {
      changedIndices.push(i);
      oldCur++;
    } else {
      changedIndices.push(i);
      newCur++;
    }
  }

  if (changedIndices.length === 0) return "";

  // 合并重叠或相邻的 hunk 区间
  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const lo = Math.max(0, idx - contextLines);
    const hi = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && lo <= prev.end + 1) {
      prev.end = Math.max(prev.end, hi);
    } else {
      ranges.push({ start: lo, end: hi });
    }
  }

  const lines: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const r of ranges) {
    const startPos = linePos[r.start]!;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = r.start; i <= r.end; i++) {
      const op = ops[i]!;
      if (op.kind === "same") {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    lines.push(
      `@@ -${startPos.oldNo},${oldCount} +${startPos.newNo},${newCount} @@`,
    );
    lines.push(...body);
  }
  return lines.join("\n");
}
