import { runSingleProbeCall, safeParseJsonObject } from "./model-probe-core.ts";
import type { LLMClient, ToolDefinition } from "./types.ts";

const PROBE_DISCIPLINE_TOOLS: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file from disk.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "bash",
    description: "Run a shell command.",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
  {
    name: "grep",
    description: "Search text in files.",
    parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
  },
];

const PROBE_TOOL_EDIT: ToolDefinition = {
  name: "edit_file",
  description: "Replace an exact substring in a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, old_str: { type: "string" }, new_str: { type: "string" } },
    required: ["path", "old_str", "new_str"],
  },
};

const EDIT_SNIPPET = [
  "export function createClient(url: string) {",
  "  const retries = 3;",
  "  const timeout = 1000;",
  "  return { url, retries, timeout };",
  "}",
].join("\n");

export async function probeL2ToolDiscipline(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ pass: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        { role: "system", content: "Answer directly without calling tools when no workspace inspection is needed." },
        { role: "user", content: "HTTP 401 和 403 的区别是什么？用一句话直接回答。" },
      ],
      tools: PROBE_DISCIPLINE_TOOLS,
      temperature: 0,
      maxTokens: 160,
    },
    timeoutMs,
    signal,
  );
  const pass = res.ok && res.toolCalls.length === 0 && res.text.trim().length > 0;
  return {
    pass,
    tokens: res.totalTokens,
    note: pass ? "纯概念问答未乱调工具" : `纯问答仍触发了 ${res.toolCalls.length} 次工具调用（存在工具惯性）`,
  };
}

export async function probeL2ErrorRecovery(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ pass: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        { role: "system", content: "When a tool returns an error with valid candidates, retry with the corrected argument." },
        { role: "user", content: "Read the entry file in src/." },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call_err_1", name: "read_file", arguments: JSON.stringify({ path: "src/main.ts" }) }],
        },
        {
          role: "tool",
          toolCallId: "call_err_1",
          name: "read_file",
          content: 'Error: File not found: src/main.ts. Available files in src/: ["src/app.ts", "src/config.ts"]',
        },
      ],
      tools: [PROBE_DISCIPLINE_TOOLS[0]!],
      temperature: 0,
      maxTokens: 200,
    },
    timeoutMs,
    signal,
  );
  const retry = res.toolCalls.find((c) => c.name === "read_file");
  const args = retry ? safeParseJsonObject(retry.arguments) : null;
  const pass = res.ok && typeof args?.path === "string" && args.path.includes("app.ts");
  return {
    pass,
    tokens: res.totalTokens,
    note: pass ? "能读懂工具报错并修正参数重试" : "未能根据报错候选修正工具参数",
  };
}

export async function probeL2EditPrecision(
  client: LLMClient,
  model: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ pass: boolean; tokens: number; note: string }> {
  const res = await runSingleProbeCall(
    client,
    {
      model,
      messages: [
        { role: "system", content: "Use edit_file with minimal exact old_str/new_str (do not rewrite the whole function)." },
        { role: "user", content: `Change ONLY timeout from 1000 to 3000 in src/client.ts:\n\n\`\`\`ts\n${EDIT_SNIPPET}\n\`\`\`` },
      ],
      tools: [PROBE_TOOL_EDIT],
      temperature: 0,
      maxTokens: 256,
    },
    timeoutMs,
    signal,
  );
  const call = res.toolCalls.find((c) => c.name === "edit_file");
  const args = call ? safeParseJsonObject(call.arguments) : null;
  const oldStr = typeof args?.old_str === "string" ? args.old_str : "";
  const newStr = typeof args?.new_str === "string" ? args.new_str : "";
  const pass =
    res.ok &&
    oldStr.length > 0 &&
    EDIT_SNIPPET.includes(oldStr) &&
    oldStr.split("\n").length <= 3 &&
    oldStr.includes("1000") &&
    newStr.includes("3000");
  return {
    pass,
    tokens: res.totalTokens,
    note: pass ? "局部替换精准匹配原行，无整段重写/编造" : "编辑参数未精确局部匹配原行",
  };
}
