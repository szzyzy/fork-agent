import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "../src/agent/context.ts";
import {
  projectToolResult,
  ToolResultProjector,
} from "../src/agent/result-projector.ts";
import type { Message } from "../src/llm/types.ts";

describe("T3 工具出参投影（ToolResultProjector）", () => {
  test("200 字段 JSON 出参经白名单与默认投影后 Token 下降 ≥80%，且原文无损落盘", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-proj-json-"));
    try {
      const wideObj: Record<string, unknown> = {
        id: "ord_12345",
        status: "paid",
        total: 199.5,
      };
      for (let i = 1; i <= 197; i++) {
        wideObj[`extra_meta_field_${i}`] = `verbose_payload_value_${i}_abcdef1234567890`;
      }
      const rawJson = JSON.stringify(wideObj, null, 2);
      const rawTokens = estimateTokens(rawJson);

      // 1. 白名单 keep 投影
      const keepRes = projectToolResult("mcp__erp__get_order", rawJson, {
        cwd: dir,
        rulesByTool: {
          "erp.get_order": { keep: ["id", "status", "total"] },
        },
      });
      expect(keepRes.projected).toBe(true);
      expect(keepRes.kind).toBe("json");
      expect(keepRes.output).toContain('"id": "ord_12345"');
      expect(keepRes.output).not.toContain("extra_meta_field_1");
      expect(keepRes.spilledPath).toBeDefined();
      expect(existsSync(keepRes.spilledPath!)).toBe(true);
      expect(readFileSync(keepRes.spilledPath!, "utf-8")).toBe(rawJson);

      const keepTokens = estimateTokens(keepRes.output);
      const reductionKeep = 1 - keepTokens / rawTokens;
      expect(reductionKeep).toBeGreaterThanOrEqual(0.8);

      // 2. 无显式规则时的默认宽对象自动投影同样下降 ≥80%
      const autoRes = projectToolResult("custom_api", rawJson, { cwd: dir });
      expect(autoRes.projected).toBe(true);
      const autoTokens = estimateTokens(autoRes.output);
      expect(1 - autoTokens / rawTokens).toBeGreaterThanOrEqual(0.8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("长数组 JSON 截断保留前 N 条并附总数提示与落盘路径", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-proj-arr-"));
    try {
      const items = Array.from({ length: 50 }, (_, i) => ({
        id: i + 1,
        name: `item-${i + 1}`,
        secret_blob: "x".repeat(200),
      }));
      const raw = JSON.stringify(items);
      const res = projectToolResult("list_items", raw, {
        cwd: dir,
        rule: { drop: ["secret_blob"], maxArrayItems: 5 },
      });
      expect(res.projected).toBe(true);
      expect(res.output).toContain("数组共 50 条，已保留前 5 条");
      expect(res.output).not.toContain("secret_blob");
      expect(res.output).toContain(".forkagent/tool-results");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("长日志/堆栈仅保留错误行与首尾各 N 行，且 projectMessagesForModel 零损原历史", () => {
    const dir = mkdtempSync(join(tmpdir(), "forkagent-proj-log-"));
    try {
      const logLines: string[] = [];
      for (let i = 1; i <= 150; i++) {
        if (i === 75) {
          logLines.push("TypeError: Cannot read properties of undefined (reading 'id')");
        } else if (i === 76) {
          logLines.push("    at handleOrder (/app/src/order.ts:42:13)");
        } else {
          logLines.push(`[INFO] processing step ${i} ... ok`);
        }
      }
      const rawLog = logLines.join("\n");
      const projector = new ToolResultProjector({ cwd: dir });

      const originalMessages: Message[] = [
        { role: "user", content: "run build" },
        { role: "tool", toolCallId: "tc1", name: "bash", content: rawLog },
      ];
      const { messages: projectedMsgs, projectedCount } =
        projector.projectMessagesForModel(originalMessages);

      expect(projectedCount).toBe(1);
      // 原历史消息未被篡改（零损落盘原则）
      expect(originalMessages[1]!.content).toBe(rawLog);
      // 送模型版本保留错误行与堆栈并落盘
      expect(projectedMsgs[1]!.content).toContain("TypeError: Cannot read properties");
      expect(projectedMsgs[1]!.content).toContain("handleOrder");
      expect(projectedMsgs[1]!.content).toContain("完整结果已落盘");
      expect(projectedMsgs[1]!.content.length).toBeLessThan(rawLog.length * 0.6);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
