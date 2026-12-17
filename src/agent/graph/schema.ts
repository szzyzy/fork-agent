/**
 * 零依赖轻量 JSON Schema 校验器：
 * 支持 object / array / string / number / integer / boolean / null、
 * required / properties / additionalProperties / items / enum / minLength / maxLength / minItems / maxItems / minimum / maximum。
 */
export type JsonSchemaType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

export interface JsonSchemaLite {
  type?: JsonSchemaType | JsonSchemaType[];
  required?: string[];
  properties?: Record<string, JsonSchemaLite>;
  additionalProperties?: boolean | JsonSchemaLite;
  items?: JsonSchemaLite;
  enum?: unknown[];
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  description?: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: string[];
}

export type ExtractedJsonResult =
  | { ok: true; value: unknown; rawJson: string }
  | { ok: false; error: string };

const TYPE_CHECKERS: Record<JsonSchemaType, (v: unknown) => boolean> = {
  object: (v) => typeof v === "object" && v !== null && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  integer: (v) => typeof v === "number" && Number.isInteger(v),
  boolean: (v) => typeof v === "boolean",
  null: (v) => v === null,
};

function matchesSchemaType(value: unknown, expected: JsonSchemaType | JsonSchemaType[]): boolean {
  const list = Array.isArray(expected) ? expected : [expected];
  return list.some((t) => TYPE_CHECKERS[t]?.(value) ?? false);
}

function validateStringConstraints(value: string, schema: JsonSchemaLite, path: string, errors: string[]): void {
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    errors.push(`${path}: 字符串长度 ${value.length} 小于 minLength(${schema.minLength})`);
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push(`${path}: 字符串长度 ${value.length} 大于 maxLength(${schema.maxLength})`);
  }
}

function validateNumberConstraints(value: number, schema: JsonSchemaLite, path: string, errors: string[]): void {
  if (schema.minimum !== undefined && value < schema.minimum) {
    errors.push(`${path}: 数值 ${value} 小于 minimum(${schema.minimum})`);
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    errors.push(`${path}: 数值 ${value} 大于 maximum(${schema.maximum})`);
  }
}

function validateArrayConstraints(value: unknown[], schema: JsonSchemaLite, path: string, errors: string[]): void {
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push(`${path}: 数组长度 ${value.length} 小于 minItems(${schema.minItems})`);
  }
  if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push(`${path}: 数组长度 ${value.length} 大于 maxItems(${schema.maxItems})`);
  }
  if (!schema.items) return;
  for (let i = 0; i < value.length; i++) {
    validateNode(value[i], schema.items, `${path}[${i}]`, errors);
  }
}

function validateObjectConstraints(
  value: Record<string, unknown>,
  schema: JsonSchemaLite,
  path: string,
  errors: string[],
): void {
  for (const req of schema.required ?? []) {
    if (!(req in value) || value[req] === undefined) {
      errors.push(`${path}.${req}: 缺少必填字段`);
    }
  }
  const props = schema.properties ?? {};
  for (const [key, propSchema] of Object.entries(props)) {
    if (key in value && value[key] !== undefined) {
      validateNode(value[key], propSchema, `${path}.${key}`, errors);
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!(key in props)) {
        errors.push(`${path}.${key}: 不允许的额外字段`);
      }
    }
    return;
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    for (const [key, val] of Object.entries(value)) {
      if (!(key in props)) {
        validateNode(val, schema.additionalProperties, `${path}.${key}`, errors);
      }
    }
  }
}

function validateNode(
  value: unknown,
  schema: JsonSchemaLite,
  path: string,
  errors: string[],
): void {
  if (schema.type !== undefined && !matchesSchemaType(value, schema.type)) {
    const expected = Array.isArray(schema.type) ? schema.type.join("|") : schema.type;
    const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    errors.push(`${path}: 期望类型 ${expected}，实际为 ${actual}`);
    return;
  }

  if (schema.enum !== undefined && !schema.enum.some((item) => Object.is(item, value))) {
    errors.push(`${path}: 值不在允许枚举集合 [${schema.enum.map((x) => JSON.stringify(x)).join(", ")}] 内`);
  }

  if (typeof value === "string") {
    validateStringConstraints(value, schema, path, errors);
    return;
  }
  if (typeof value === "number") {
    validateNumberConstraints(value, schema, path, errors);
    return;
  }
  if (Array.isArray(value)) {
    validateArrayConstraints(value, schema, path, errors);
    return;
  }
  if (typeof value === "object" && value !== null) {
    validateObjectConstraints(value as Record<string, unknown>, schema, path, errors);
  }
}

export function validateJsonSchema(
  value: unknown,
  schema: JsonSchemaLite,
  rootPath = "$",
): SchemaValidationResult {
  const errors: string[] = [];
  validateNode(value, schema, rootPath, errors);
  return { valid: errors.length === 0, errors };
}

/**
 * 从模型输出文本中提取 JSON（优先 ```json 代码块，回退裸对象/数组切片）
 */
export function extractJsonFromText(raw: string): ExtractedJsonResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "输出为空，未找到 JSON" };
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)```/i);
  const candidates: string[] = [];
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  candidates.push(trimmed);

  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  if (firstObj !== -1 && lastObj > firstObj) {
    candidates.push(trimmed.slice(firstObj, lastObj + 1));
  }
  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstArr !== -1 && lastArr > firstArr) {
    candidates.push(trimmed.slice(firstArr, lastArr + 1));
  }

  for (const cand of candidates) {
    try {
      const value = JSON.parse(cand);
      return { ok: true, value, rawJson: cand };
    } catch {
      // 尝试下一个候选片段
    }
  }
  return { ok: false, error: "未能从输出中解析合法 JSON" };
}
