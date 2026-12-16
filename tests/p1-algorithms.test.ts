import { describe, expect, test } from "bun:test";
import {
  formatMessagesForCompactor,
  splitForCompaction,
} from "../src/agent/compactor.ts";
import { estimateTokens } from "../src/agent/context.ts";
import {
  canonicalizeToolArguments,
  extractOutputProgressFingerprint,
  partitionToolCallWaves,
} from "../src/agent/loop.ts";
import { prefilterSkills } from "../src/agent/skill-router.ts";
import type { SkillMeta } from "../src/agent/skills.ts";
import type { Message, ToolCall } from "../src/llm/types.ts";
import { scoreBm25Documents } from "../src/text/search-primitives.ts";
import { createBuiltinRegistry } from "../src/tools/builtin.ts";

function makeSkill(name: string, description: string): SkillMeta {
  return {
    name,
    description,
    filePath: `/tmp/${name}/SKILL.md`,
    dirPath: `/tmp/${name}`,
    resources: [],
    source: "project",
  };
}

describe("P1 算法升级回归测试", () => {
  test("estimateTokens: 密集代码与 JSON Schema 不再被系统性低估", () => {
    const prose = "a".repeat(200);
    const denseJson = JSON.stringify({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "number" }, c: { type: "boolean" } },
      required: ["a", "b"],
    }).padEnd(200, "{}");

    const proseTokens = estimateTokens(prose);
    const jsonTokens = estimateTokens(denseJson);
    expect(proseTokens).toBe(50);
    // 密集语法符号的 JSON 估算应明显高于同等字符长度的纯字母串
    expect(jsonTokens).toBeGreaterThan(proseTokens * 1.25);
  });

  test("Compactor: splitForCompaction 支持 Token 预算约束且不劈断 tool 组，转录稿按消息边界抽样", () => {
    const bigPayload = "x".repeat(6000);
    const history: Message[] = [
      { role: "user", content: "初始需求：重构认证模块" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read", arguments: '{"path":"src/auth.ts"}' }],
      },
      { role: "tool", toolCallId: "c1", name: "read", content: bigPayload },
      { role: "user", content: "第二步：补齐单测" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c2", name: "read", arguments: '{"path":"tests/auth.test.ts"}' }],
      },
      { role: "tool", toolCallId: "c2", name: "read", content: "short test output" },
    ];

    // 默认按条数 keep=6 不会压缩；加上 keepRecentTokenBudget=300 后应自动压缩掉前面超大输出，保留最近干净 user 轮
    const noBudget = splitForCompaction(history, 6);
    expect(noBudget.toCompact).toHaveLength(0);

    const withBudget = splitForCompaction(history, 6, { keepRecentTokenBudget: 300 });
    expect(withBudget.toCompact.length).toBeGreaterThan(0);
    expect(withBudget.toKeep[0]?.role).not.toBe("tool");
    expect(withBudget.toKeep.some((m) => m.content.includes("第二步：补齐单测"))).toBe(true);

    // 超长历史按完整消息边界抽样，保留首条需求、尾条进展与中段高优先级报错
    const longHistory: Message[] = [
      { role: "user", content: "HEAD_ANCHOR_GOAL: 构建零依赖索引" },
      ...Array.from({ length: 40 }, (_, i) => ({
        role: "tool" as const,
        toolCallId: `t${i}`,
        name: "read",
        content: i === 20 ? "Error: MID_CRITICAL_FAILURE at line 42" : `noise line ${i} ${"z".repeat(520)}`,
      })),
      { role: "user", content: "TAIL_ANCHOR_NEXT: 继续收尾" },
    ];
    const transcript = formatMessagesForCompactor(longHistory);
    expect(transcript).toContain("HEAD_ANCHOR_GOAL");
    expect(transcript).toContain("MID_CRITICAL_FAILURE");
    expect(transcript).toContain("TAIL_ANCHOR_NEXT");
    expect(transcript).toContain("已省略");
  });

  test("AgentLoop: canonicalizeToolArguments 防键乱序逃逸，extractOutputProgressFingerprint 抗耗时抖动", () => {
    expect(canonicalizeToolArguments('{"b":2, "a":1}')).toBe(
      canonicalizeToolArguments('{"a":1,"b":2}'),
    );
    expect(canonicalizeToolArguments('{"nested":{"y":1,"x":2}}')).toBe(
      canonicalizeToolArguments('{"nested": {"x": 2, "y": 1}}'),
    );

    const fp1 = extractOutputProgressFingerprint(
      "bash",
      "2026-12-16T20:00:01Z FAIL tests/a.test.ts [12.34ms] id=123e4567-e89b-12d3-a456-426614174000",
    );
    const fp2 = extractOutputProgressFingerprint(
      "bash",
      "2026-12-16T20:00:05Z FAIL tests/a.test.ts [19.87ms] id=999e4567-e89b-12d3-a456-426614174999",
    );
    expect(fp1).toBe(fp2);
  });

  test("AgentLoop: partitionToolCallWaves 对互不冲突的文件路径并发，对同路径或全局写设屏障", () => {
    const reg = createBuiltinRegistry();
    const disjointCalls: ToolCall[] = [
      { id: "1", name: "read", arguments: '{"path":"src/a.ts"}' },
      { id: "2", name: "edit", arguments: '{"path":"src/b.ts","old_string":"x","new_string":"y"}' },
      { id: "3", name: "read", arguments: '{"path":"src/c.ts"}' },
    ];
    const disjointWaves = partitionToolCallWaves(disjointCalls, reg);
    expect(disjointWaves).toHaveLength(1);
    expect(disjointWaves[0]?.parallelSafe).toBe(true);
    expect(disjointWaves[0]?.calls).toHaveLength(3);

    const conflictCalls: ToolCall[] = [
      { id: "1", name: "read", arguments: '{"path":"src/a.ts"}' },
      { id: "2", name: "edit", arguments: '{"path":"src/a.ts","old_string":"x","new_string":"y"}' },
      { id: "3", name: "read", arguments: '{"path":"src/a.ts"}' },
    ];
    const conflictWaves = partitionToolCallWaves(conflictCalls, reg);
    expect(conflictWaves).toHaveLength(3);

    const globalBarrierCalls: ToolCall[] = [
      { id: "1", name: "read", arguments: '{"path":"src/a.ts"}' },
      { id: "2", name: "bash", arguments: '{"command":"bun test"}' },
      { id: "3", name: "read", arguments: '{"path":"src/b.ts"}' },
    ];
    const globalWaves = partitionToolCallWaves(globalBarrierCalls, reg);
    expect(globalWaves).toHaveLength(3);
  });

  test("BM25 与 prefilterSkills: 稀缺专业词 IDF 压倒高频通用词，且短精准描述不被冗长描述反超", () => {
    const docs = [
      {
        id: "concise-target",
        fields: [
          { text: "k8s-helm", weight: 3 },
          { text: "部署 Kubernetes Helm Chart 发布排障", weight: 1 },
        ],
      },
      {
        id: "verbose-noise",
        fields: [
          { text: "generic-helper", weight: 3 },
          {
            text: "通用开发助手，支持代码编写、文件修改、项目部署、问题排查、测试运行、文档整理与发布流程管理，覆盖各种工程场景和日常任务",
            weight: 1,
          },
        ],
      },
      ...Array.from({ length: 16 }, (_, i) => ({
        id: `filler-${i}`,
        fields: [
          { text: `tool-${i}`, weight: 3 },
          { text: "通用代码开发文件修改与项目部署工具", weight: 1 },
        ],
      })),
    ];

    const scores = scoreBm25Documents(docs, "部署 Helm Chart 排障");
    expect(scores.get("concise-target")!).toBeGreaterThan(scores.get("verbose-noise")!);

    const skills: SkillMeta[] = docs.map((d) => makeSkill(d.id, d.fields[1]!.text));
    const top3 = prefilterSkills(skills, "部署 Helm Chart 排障", 3);
    expect(top3[0]?.name).toBe("concise-target");
  });
});
