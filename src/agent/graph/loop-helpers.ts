import { ToolRegistry, type Tool } from "../../tools/types.ts";
import { isReadOnlyBashCommand } from "../permission.ts";
import { extractJsonFromText, validateJsonSchema, type JsonSchemaLite } from "./schema.ts";

export function wrapReadOnlyBash(baseBash: Tool, nodeId: string): Tool {
  return {
    readOnly: true,
    definition: baseBash.definition,
    async execute(args, ctx) {
      const command = String(args.command ?? "").trim();
      if (!isReadOnlyBashCommand(command)) {
        return {
          output: `⛔ [只读节点拦截] 节点 "${nodeId}" 处于只读模式，禁止执行非只读 bash 命令: ${command || "(empty)"}`,
          isError: true,
        };
      }
      return baseBash.execute(args, ctx);
    },
  };
}

export function buildScopedLoopTools(
  baseTools: ToolRegistry,
  nodeId: string,
  allowedTools: string[] | undefined,
  readOnly: boolean,
): ToolRegistry {
  const allowSet =
    allowedTools && allowedTools.length > 0 ? new Set(allowedTools) : null;
  const scoped = new ToolRegistry();
  for (const tool of baseTools.list()) {
    const name = tool.definition.name;
    if (name === "run_workflow" || name === "run_goal") continue;
    if (allowSet && !allowSet.has(name)) continue;
    if (readOnly) {
      if (name === "bash") {
        scoped.register(wrapReadOnlyBash(tool, nodeId));
        continue;
      }
      if (!tool.readOnly) continue;
    }
    scoped.register(tool);
  }
  return scoped;
}

export function validateNodeOutputSchema(
  text: string,
  schema: JsonSchemaLite,
): { valid: boolean; data?: Record<string, unknown>; errors: string[] } {
  const extracted = extractJsonFromText(text);
  if (!extracted.ok) {
    return { valid: false, errors: [extracted.error] };
  }
  const checked = validateJsonSchema(extracted.value, schema);
  if (!checked.valid) {
    return { valid: false, errors: checked.errors };
  }
  const data =
    typeof extracted.value === "object" &&
    extracted.value !== null &&
    !Array.isArray(extracted.value)
      ? (extracted.value as Record<string, unknown>)
      : { value: extracted.value };
  return { valid: true, data, errors: [] };
}
