import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialGraphState, runGraphEngine } from "../src/agent/graph/engine.ts";
import { buildGraphRouteIndex, evaluateOutgoingRoutes } from "../src/agent/graph/router.ts";
import type { GraphCheckpointRecord, GraphDef } from "../src/agent/graph/types.ts";
import { FsSnapshotStore } from "../src/snapshot/fs-store.ts";
import { compileExcludeMatcher } from "../src/snapshot/hash.ts";
import { computeMyersLineDiff, formatUnifiedPatch } from "../src/text/diff.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function countCasObjects(snapDir: string): number {
  const objRoot = join(snapDir, "objects");
  if (!existsSync(objRoot)) return 0;
  let total = 0;
  for (const bucket of readdirSync(objRoot, { withFileTypes: true })) {
    if (!bucket.isDirectory()) continue;
    total += readdirSync(join(objRoot, bucket.name)).length;
  }
  return total;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("P2 复杂度与 SSD 写入放大优化回归测试", () => {
  test("Myers Diff: 2000 行大文件跨度 >800 行局部修改精确对齐，不再退化为全删全增", () => {
    const beforeLines = Array.from({ length: 2000 }, (_, i) => `line_${i}`);
    const afterLines = [...beforeLines];
    afterLines[200] = "line_200_modified";
    afterLines[1400] = "line_1400_modified";

    const ops = computeMyersLineDiff(beforeLines.join("\n"), afterLines.join("\n"));
    const dels = ops.filter((o) => o.kind === "del");
    const adds = ops.filter((o) => o.kind === "add");
    const sames = ops.filter((o) => o.kind === "same");
    expect(dels).toHaveLength(2);
    expect(adds).toHaveLength(2);
    expect(sames).toHaveLength(1998);

    const patch = formatUnifiedPatch("big.ts", beforeLines.join("\n"), afterLines.join("\n"), 2);
    expect(patch).toContain("-line_200");
    expect(patch).toContain("+line_200_modified");
    expect(patch).toContain("-line_1400");
    expect(patch).toContain("+line_1400_modified");
    // 不应包含远离改动点的无关行（验证 hunk 级 unified diff）
    expect(patch).not.toContain("line_800");
  });

  test("FsSnapshotStore CAS 对象池: 多次快照零全量拷贝、内容去重、hunk diff、精准还原与孤立对象 GC", async () => {
    const ws = makeTempDir("forkagent-cas-ws-");
    const snapDir = join(ws, ".forkagent", "snapshots");
    const store = new FsSnapshotStore(ws, snapDir, [".forkagent/", "*.key"]);

    // 写入 3 个未变静态文件 + 1 个可变文件
    writeFileSync(join(ws, "static1.txt"), "STATIC_CONTENT_A\n".repeat(100), "utf-8");
    writeFileSync(join(ws, "static2.txt"), "STATIC_CONTENT_B\n".repeat(100), "utf-8");
    // 与 static1 内容完全相同，验证跨文件 CAS 内容去重
    writeFileSync(join(ws, "static1-dup.txt"), "STATIC_CONTENT_A\n".repeat(100), "utf-8");
    writeFileSync(join(ws, "app.ts"), "line1\nline2\nline3\nline4\nline5\n", "utf-8");

    const s1 = (await store.capture("snap-1", null))!;
    // 验证不创建旧版 files/ 物理全量拷贝目录
    expect(existsSync(join(ws, s1.dirPath!, "files"))).toBe(false);
    // 4 个文件但 static1 与 static1-dup 内容相同 -> 对象池仅存 3 个 blob
    expect(countCasObjects(snapDir)).toBe(3);

    // 修改 app.ts 并拍第 2 次快照：仅新增 1 个 blob（总计 4 个）
    writeFileSync(join(ws, "app.ts"), "line1\nline2_v2\nline3\nline4\nline5\n", "utf-8");
    const s2 = (await store.capture("snap-2", {
      id: "snap-1",
      dirPath: s1.dirPath,
      manifestHash: s1.manifestHash,
    }))!;
    expect(countCasObjects(snapDir)).toBe(4);

    // 历史快照 diff 应输出精准 hunk（而非整文件删增）
    const d = await store.diff(
      { id: "snap-1", dirPath: s1.dirPath },
      { id: "snap-2", dirPath: s2.dirPath },
    );
    expect(d.patch).toContain("-line2");
    expect(d.patch).toContain("+line2_v2");
    expect(d.patch).not.toContain("-line1");

    // 还原到 snap-1 并验证内容精准恢复
    await store.restore({ id: "snap-1", dirPath: s1.dirPath });
    expect(readFileSync(join(ws, "app.ts"), "utf-8")).toBe(
      "line1\nline2\nline3\nline4\nline5\n",
    );

    // 删除 snap-2 后，仅 snap-2 独享的 app.ts v2 blob 被 GC 回收，snap-1 共享 blob 完好
    store.dispose({ dirPath: s2.dirPath });
    expect(countCasObjects(snapDir)).toBe(3);
  });

  test("compileExcludeMatcher 预编译排除目录、精确路径与通配符", () => {
    const isExcluded = compileExcludeMatcher([".git/", "node_modules/", "*.pem", "secret.json"]);
    expect(isExcluded(".git/config")).toBe(true);
    expect(isExcluded("sub/node_modules/pkg/index.js")).toBe(true);
    expect(isExcluded("certs/prod.pem")).toBe(true);
    expect(isExcluded("secret.json")).toBe(true);
    expect(isExcluded("src/index.ts")).toBe(false);
  });

  test("Graph 路由预索引与 Checkpoint 大输出裁剪（运行态原文保真、落盘副本抑制写放大）", async () => {
    const graph: GraphDef = {
      name: "p2-graph",
      entryNodes: ["step1"],
      nodes: [
        { id: "step1", kind: "fn" },
        { id: "step2", kind: "fn" },
      ],
      edges: [{ from: "step1", to: "step2", kind: "data" }],
    };

    const routeIndex = buildGraphRouteIndex(graph);
    const state = createInitialGraphState({ input: "test", cwd: process.cwd(), nodes: graph.nodes });
    const decision = evaluateOutgoingRoutes(graph, graph.nodes[0]!, true, state, routeIndex);
    expect(decision.activatedTargets).toEqual(["step2"]);

    const savedCheckpoints: GraphCheckpointRecord[] = [];
    const hugeOutput = "A".repeat(60_000);
    const gen = runGraphEngine({
      graph,
      initialState: state,
      checkpointHook: {
        save(record) {
          savedCheckpoints.push(record);
        },
      },
      async executeNode(node) {
        return {
          nodeId: node.id,
          update: {
            stepResult: {
              id: node.id,
              ok: true,
              output: node.id === "step1" ? hugeOutput : "done",
            },
          },
          events: [],
        };
      },
    });

    let summary;
    while (true) {
      const next = await gen.next();
      if (next.done) {
        summary = next.value;
        break;
      }
    }

    // 运行态 state 保持 60KB 完整原文不失真
    expect(summary.state.steps.step1?.output.length).toBe(60_000);
    // 落盘 Checkpoint 副本已自动裁剪抑制 SSD 写放大
    expect(savedCheckpoints.length).toBeGreaterThan(0);
    const cpOut = savedCheckpoints[0]!.state.steps.step1?.output ?? "";
    expect(cpOut.length).toBeLessThan(35_000);
    expect(cpOut).toContain("checkpoint 省略");
  });
});
