import { describe, expect, test } from "bun:test";
import {
  classifyIntentClarity,
  elevateTier,
  hasHighRiskSignals,
  isClearlyAnchoredQuery,
  isTrivialInput,
} from "../src/agent/intent-gate.ts";
import type { LLMClient, StreamChatOptions, StreamEvent } from "../src/llm/types.ts";

class MockGateLLM implements LLMClient {
  constructor(private readonly reply: string) {}

  async *streamChat(_options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    yield { type: "text_delta", text: this.reply };
    yield { type: "done", finishReason: "stop" };
  }
}

class ThrowingLLM implements LLMClient {
  async *streamChat(_options: StreamChatOptions): AsyncGenerator<StreamEvent> {
    throw new Error("network down");
    yield { type: "done", finishReason: "stop" };
  }
}

describe("Intent Gate（意图清晰度门禁）", () => {
  test("isTrivialInput 放行短输入与命令式短句", () => {
    expect(isTrivialInput("跑一下测试")).toBe(true);
    expect(isTrivialInput("继续")).toBe(true);
    expect(isTrivialInput("run tests")).toBe(true);
    expect(isTrivialInput("修一下 src/index.ts 里的 typo")).toBe(false);
    expect(isTrivialInput("帮我看看用什么技能来做")).toBe(false);
    expect(isTrivialInput("用skill来做")).toBe(false);
  });

  test("hasHighRiskSignals 识别高风险动作信号", () => {
    expect(hasHighRiskSignals("把数据库表全部删除")).toBe(true);
    expect(hasHighRiskSignals("git push -f 到 main")).toBe(true);
    expect(hasHighRiskSignals("优化一下日志输出")).toBe(false);
  });

  test("elevateTier: off 一律 clear；strict 提升 clear 为 ambiguous；高风险升 vague-risky", () => {
    expect(elevateTier("ambiguous", "off", "做个功能")).toBe("clear");
    expect(elevateTier("clear", "strict", "帮我写个组件")).toBe("ambiguous");
    expect(elevateTier("clear", "auto", "删除所有用户数据")).toBe("vague-risky");
    expect(elevateTier("clear", "auto", "修复登录 bug")).toBe("clear");
    expect(elevateTier("vague-risky", "auto", "重构整个项目")).toBe("vague-risky");
  });

  test("classifyIntentClarity: 小脑返回三档 JSON 正常解析", async () => {
    const ambiguous = await classifyIntentClarity({
      client: new MockGateLLM(
        JSON.stringify({
          tier: "ambiguous",
          restatedIntent: "你想优化这个模块，但未说明优化性能还是可读性。",
          clarifyQuestion: "优化的首要目标是什么？",
          options: ["性能 (推荐)", "可读性", "两者都要"],
        }),
      ),
      fastModel: "fast-mock",
      userQuery: "优化一下这个模块",
    });
    expect(ambiguous.tier).toBe("ambiguous");
    expect(ambiguous.restatedIntent).toContain("优化");
    expect(ambiguous.options.length).toBe(3);
    expect(ambiguous.usedFastModel).toBe(true);

    const clear = await classifyIntentClarity({
      client: new MockGateLLM(
        JSON.stringify({
          tier: "clear",
          restatedIntent: "",
          clarifyQuestion: "",
          options: [],
        }),
      ),
      fastModel: "fast-mock",
      userQuery: "修复 src/a.ts 第 10 行的空指针",
    });
    expect(clear.tier).toBe("clear");
  });

  test("classifyIntentClarity: 脏输出/非 JSON 兜底降级为 clear（宁漏勿扰）", async () => {
    const res = await classifyIntentClarity({
      client: new MockGateLLM("我觉得这个需求有点宽泛，建议先问问用户"),
      fastModel: "fast-mock",
      userQuery: "优化一下这个模块",
    });
    expect(res.tier).toBe("clear");
    expect(res.usedFastModel).toBe(true);
  });

  test("classifyIntentClarity: 调用异常兜底降级为 clear", async () => {
    const res = await classifyIntentClarity({
      client: new ThrowingLLM(),
      fastModel: "fast-mock",
      userQuery: "优化一下这个模块",
    });
    expect(res.tier).toBe("clear");
  });

  test("classifyIntentClarity: off 模式零调用直接放行", async () => {
    let called = false;
    class CountingLLM implements LLMClient {
      async *streamChat(
        _options: StreamChatOptions,
      ): AsyncGenerator<StreamEvent> {
        called = true;
        yield { type: "done", finishReason: "stop" };
      }
    }
    const res = await classifyIntentClarity({
      client: new CountingLLM(),
      fastModel: "fast-mock",
      userQuery: "优化一下这个模块",
      mode: "off",
    });
    expect(res.tier).toBe("clear");
    expect(called).toBe(false);
    expect(res.usedFastModel).toBe(false);
  });

  test("classifyIntentClarity: strict 模式下 clear 被提升为 ambiguous", async () => {
    const res = await classifyIntentClarity({
      client: new MockGateLLM(
        JSON.stringify({
          tier: "clear",
          restatedIntent: "目标明确。",
          clarifyQuestion: "确认继续？",
          options: ["直接执行 (推荐)"],
        }),
      ),
      fastModel: "fast-mock",
      userQuery: "帮我写个组件",
      mode: "strict",
    });
    expect(res.tier).toBe("ambiguous");
  });

  test("0ms 本地快路径：明确只读文件/直接问答不调小脑，高风险与宽泛重构仍走小脑", async () => {
    expect(isClearlyAnchoredQuery("加载一下index.ts文件看看代码块的颜色")).toBe(true);
    expect(isClearlyAnchoredQuery("/clear 是啥用的？")).toBe(true);
    expect(isClearlyAnchoredQuery("删除 src/index.ts 文件")).toBe(false);
    expect(isClearlyAnchoredQuery("帮我重构一下 src/index.ts 架构")).toBe(false);

    let called = false;
    const spyClient: LLMClient = {
      async *streamChat() {
        called = true;
        yield { type: "done", finishReason: "stop" };
      },
    };
    const fastRes = await classifyIntentClarity({
      client: spyClient,
      fastModel: "fast-mock",
      userQuery: "加载一下index.ts文件看看代码块的颜色",
      mode: "auto",
    });
    expect(fastRes.tier).toBe("clear");
    expect(fastRes.usedFastModel).toBe(false);
    expect(called).toBe(false);
  });
});
