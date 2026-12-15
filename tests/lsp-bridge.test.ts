import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HookManager } from "../src/agent/hooks.ts";
import { parseLspPluginConfigs } from "../src/lsp/registry.ts";
import { PluginKernel } from "../src/plugin/kernel.ts";
import { createLspPlugin, type LspService } from "../src/plugin/lsp-plugin.ts";
import { ToolRegistry } from "../src/tools/types.ts";

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "forkagent-lsp-test-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * 在临时目录中写入一个标准 LSP 3.17 stdio Mock Server（支持 Content-Length 帧、
 * 中文多字节内容、服务端反向请求 workspace/configuration、publishDiagnostics 与全部查询方法）
 */
function writeMockLspServer(dir: string): string {
  const serverPath = join(dir, "mock-lsp-server.ts");
  const source = `
const decoder = new TextDecoder("utf-8");
let buffer = new Uint8Array(0);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function indexOfDelim(buf: Uint8Array): number {
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}

function send(msg: Record<string, unknown>) {
  const body = JSON.stringify(msg);
  const len = Buffer.byteLength(body, "utf-8");
  process.stdout.write(\`Content-Length: \${len}\\r\\n\\r\\n\${body}\`);
}

let lastOpenedUri = "";

function handle(msg: any) {
  if (msg.method === "initialize") {
    // 顺便测试服务端主动发出的反向请求（验证客户端能正确回包不挂死）
    send({ jsonrpc: "2.0", id: 9001, method: "workspace/configuration", params: { items: [{ section: "ts" }] } });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { capabilities: { definitionProvider: true, referencesProvider: true, hoverProvider: true } },
    });
    return;
  }
  if (msg.method === "textDocument/didOpen") {
    lastOpenedUri = msg.params.textDocument.uri;
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri: lastOpenedUri,
        diagnostics: [
          {
            range: { start: { line: 1, character: 4 }, end: { line: 1, character: 10 } },
            severity: 1,
            code: "TS2322",
            source: "ts",
            message: "类型 string 不能赋值给 number（中文测试）",
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "textDocument/definition") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          uri: msg.params.textDocument.uri,
          range: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } },
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/references") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        { uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 24 } } },
        { uri: msg.params.textDocument.uri, range: { start: { line: 4, character: 14 }, end: { line: 4, character: 22 } } },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/hover") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        contents: { kind: "markdown", value: "\`\`\`ts\\nfunction greetUser(name: string): string\\n\`\`\`\\n中文类型说明" },
      },
    });
    return;
  }
  if (msg.method === "textDocument/documentSymbol") {
    const uri = String(msg.params?.textDocument?.uri ?? "");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: uri.endsWith("empty.ts")
        ? []
        : [
            {
              name: "greetUser",
              detail: "(name: string) => string",
              kind: 12,
              range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
              selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 25 } },
            },
          ],
    });
    return;
  }
  if (msg.method === "workspace/symbol") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "greetUser",
          kind: 12,
          location: {
            uri: lastOpenedUri,
            range: { start: { line: 0, character: 16 }, end: { line: 0, character: 25 } },
          },
        },
      ],
    });
    return;
  }
  if (msg.method === "textDocument/didChange") {
    const uri = msg.params.textDocument.uri;
    const text = String(msg.params.contentChanges?.[0]?.text ?? "");
    const hasBug = text.includes("BROKEN_TYPE");
    send({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri,
        diagnostics: hasBug
          ? [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
                severity: 1,
                code: "TS2304",
                source: "ts",
                message: "找不到名称 BROKEN_TYPE",
              },
            ]
          : [],
      },
    });
    return;
  }
  if (msg.method === "textDocument/prepareCallHierarchy") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          name: "greetUser",
          kind: 12,
          uri: msg.params.textDocument.uri,
          range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
          selectionRange: { start: { line: 0, character: 16 }, end: { line: 0, character: 25 } },
        },
      ],
    });
    return;
  }
  if (msg.method === "callHierarchy/incomingCalls") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          from: {
            name: "mainEntry",
            kind: 12,
            uri: lastOpenedUri,
            range: { start: { line: 4, character: 0 }, end: { line: 4, character: 30 } },
            selectionRange: { start: { line: 4, character: 6 }, end: { line: 4, character: 15 } },
          },
          fromRanges: [{ start: { line: 4, character: 14 }, end: { line: 4, character: 23 } }],
        },
      ],
    });
    return;
  }
  if (msg.method === "callHierarchy/outgoingCalls") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: [
        {
          to: {
            name: "formatName",
            kind: 12,
            uri: lastOpenedUri,
            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 20 } },
            selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 12 } },
          },
          fromRanges: [{ start: { line: 1, character: 2 }, end: { line: 1, character: 12 } }],
        },
      ],
    });
    return;
  }
  if (msg.method === "shutdown") {
    send({ jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "exit") {
    process.exit(0);
  }
}

for await (const chunk of Bun.stdin.stream()) {
  buffer = concat(buffer, chunk);
  while (true) {
    const idx = indexOfDelim(buffer);
    if (idx < 0) break;
    const header = decoder.decode(buffer.subarray(0, idx));
    const m = header.match(/Content-Length:\\s*(\\d+)/i);
    if (!m) { buffer = buffer.subarray(idx + 4); continue; }
    const len = Number(m[1]);
    if (buffer.length < idx + 4 + len) break;
    const body = decoder.decode(buffer.subarray(idx + 4, idx + 4 + len));
    buffer = buffer.subarray(idx + 4 + len);
    try { handle(JSON.parse(body)); } catch {}
  }
}
`;
  writeFileSync(serverPath, source, "utf-8");
  return serverPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("lsp-bridge 零依赖本地 LSP 语义增强与 AST-lite 回退", () => {
  test("本地存在 LSP 服务器时：完整走通懒启动、Definition/References/Hover/Symbols/Diagnostics 与卸载回收", async () => {
    const dir = createTempWorkspace();
    const serverScript = writeMockLspServer(dir);
    const sampleFile = join(dir, "demo.ts");
    writeFileSync(
      sampleFile,
      [
        "export function greetUser(name: string): string {",
        "  return `你好, ${name}`;",
        "}",
        "",
        "const msg = greetUser('ForkAgent');",
      ].join("\n"),
      "utf-8",
    );

    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: dir, tools, hooks });

    await kernel.register(
      createLspPlugin({
        includeDefaults: false,
        servers: [
          {
            language: "typescript",
            command: process.execPath,
            args: [serverScript],
            extensions: [".ts"],
            timeoutMs: 5000,
          },
        ],
      }),
    );

    const svc = kernel.getService<LspService>("lsp");
    expect(svc).toBeDefined();
    // 零启动成本：注册后未查询前不应启动任何 LSP 子进程
    expect(svc!.listStatuses()[0]!.running).toBe(false);

    const ctx = { cwd: dir };
    const callTool = (name: string, args: Record<string, unknown>) =>
      tools.execute(name, JSON.stringify(args), ctx);

    const defRes = await callTool("lsp_definition", {
      path: "demo.ts",
      line: 5,
      symbol: "greetUser",
    });
    expect(defRes.isError).toBeUndefined();
    expect(defRes.output).toContain("[LSP:typescript]");
    expect(defRes.output).toContain("demo.ts:1:17");
    expect(svc!.listStatuses()[0]!.running).toBe(true);

    const refRes = await callTool("lsp_references", {
      path: "demo.ts",
      line: 1,
      symbol: "greetUser",
    });
    expect(refRes.output).toContain("[LSP:typescript]");
    expect(refRes.output).toContain("共找到 2 处语义引用");

    const hoverRes = await callTool("lsp_hover", {
      path: "demo.ts",
      line: 1,
      symbol: "greetUser",
    });
    expect(hoverRes.output).toContain("function greetUser(name: string): string");
    expect(hoverRes.output).toContain("中文类型说明");

    const docSymRes = await callTool("lsp_symbols", { path: "demo.ts" });
    expect(docSymRes.output).toContain("[LSP:typescript]");
    expect(docSymRes.output).toContain("[function] greetUser");

    const wsSymRes = await callTool("lsp_symbols", { query: "greetUser" });
    expect(wsSymRes.output).toContain("[typescript:function] greetUser");

    const diagRes = await callTool("lsp_diagnostics", { path: "demo.ts" });
    expect(diagRes.output).toContain("[ERROR]");
    expect(diagRes.output).toContain("TS2322");
    expect(diagRes.output).toContain("中文测试");

    // 调用链分析（incoming & outgoing）
    const inRes = await callTool("lsp_call_hierarchy", {
      path: "demo.ts",
      line: 1,
      symbol: "greetUser",
      direction: "incoming",
    });
    expect(inRes.output).toContain("mainEntry");

    const outRes = await callTool("lsp_call_hierarchy", {
      path: "demo.ts",
      line: 1,
      symbol: "greetUser",
      direction: "outgoing",
    });
    expect(outRes.output).toContain("formatName");

    // B 层自声明感知 Hook：首步且包含 lsp_definition 时幂等注入，无工具档严格 0 Token
    const sysMsg = { role: "system" as const, content: "base prompt" };
    await hooks.runBeforeModel({
      step: 1,
      model: "test",
      messages: [sysMsg],
      cwd: dir,
      toolNames: ["read"],
    });
    expect(sysMsg.content).not.toContain("<lsp_guidance>");

    await hooks.runBeforeModel({
      step: 1,
      model: "test",
      messages: [sysMsg],
      cwd: dir,
      toolNames: ["read", "lsp_definition"],
    });
    expect(sysMsg.content).toContain("<lsp_guidance>");
    expect(sysMsg.content).toContain("typescript(.ts)");

    // 改码自纠闭环 Hook：修改已打开文件后自动触发 didChange 并回传 ERROR 级实时类型诊断
    writeFileSync(sampleFile, "const x: BROKEN_TYPE = 1;\n", "utf-8");
    const afterRes = await hooks.runAfterTool({
      step: 2,
      call: {
        id: "call_1",
        type: "function",
        function: { name: "edit", arguments: JSON.stringify({ path: "demo.ts" }) },
      },
      result: { output: "已更新 demo.ts" },
      durationMs: 5,
      cwd: dir,
    });
    expect(afterRes.result.output).toContain("[LSP:typescript 实时类型诊断]");
    expect(afterRes.result.output).toContain("TS2304");
    expect(afterRes.result.output).toContain("BROKEN_TYPE");

    // 回归：同长度快速改码（修复回等长正常内容）通过 forceSync 哈希校验仍能触发 didChange 清空诊断
    writeFileSync(sampleFile, "const x: VALID_TYPES = 1;\n", "utf-8");
    const afterFixed = await hooks.runAfterTool({
      step: 3,
      call: {
        id: "call_2",
        type: "function",
        function: { name: "edit", arguments: JSON.stringify({ path: "demo.ts" }) },
      },
      result: { output: "已修复 demo.ts" },
      durationMs: 5,
      cwd: dir,
    });
    expect(afterFixed.result.output).not.toContain("[LSP:typescript 实时类型诊断]");

    // 回归：LSP 正常返回空符号数组时，不应误报 "[AST-lite 回退] LSP 不可用"
    const emptyFile = join(dir, "empty.ts");
    writeFileSync(emptyFile, "// empty file\n", "utf-8");
    const emptySymRes = await callTool("lsp_symbols", { path: "empty.ts" });
    expect(emptySymRes.output).toContain("[LSP:typescript]");
    expect(emptySymRes.output).toContain("未检测到顶层符号");
    expect(emptySymRes.output).not.toContain("LSP 不可用");

    // 卸载插件后自动停止所有子进程并注销工具与命令
    await kernel.unmount("lsp-bridge");
    expect(tools.get("lsp_definition")).toBeUndefined();
    expect(kernel.getCommand("/lsp")).toBeUndefined();
    expect(svc!.listStatuses()[0]!.running).toBe(false);
    expect(pathToFileURL(sampleFile).href.startsWith("file://")).toBe(true);
  });

  test("本地 0 个可用 LSP 时默认不占工具上下文（0 Token 零打扰），开启 alwaysRegisterTools 时全部 6 个工具无缝回退 AST-lite", async () => {
    const dir = createTempWorkspace();
    writeFileSync(
      join(dir, "math.ts"),
      [
        "export function addNumbers(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "const total = addNumbers(1, 2);",
      ].join("\n"),
      "utf-8",
    );

    // 1. 默认模式：0 个可用 LSP 时不注册 lsp_* 工具，避免无谓消耗 Tool Schema Token
    const zeroTools = new ToolRegistry();
    const zeroHooks = new HookManager();
    const zeroKernel = new PluginKernel({ cwd: dir, tools: zeroTools, hooks: zeroHooks });
    await zeroKernel.register(createLspPlugin({ checkBinary: () => false }));
    expect(zeroTools.get("lsp_definition")).toBeUndefined();
    expect(zeroKernel.getService<LspService>("lsp")?.areToolsMounted()).toBe(false);
    expect(zeroKernel.getCommand("/lsp")).toBeDefined();
    await zeroKernel.disposeAll();

    // 2. 开启 alwaysRegisterTools 时：全部工具挂载并无缝回退 AST-lite
    const tools = new ToolRegistry();
    const hooks = new HookManager();
    const kernel = new PluginKernel({ cwd: dir, tools, hooks });

    await kernel.register(
      createLspPlugin({
        checkBinary: () => false,
        alwaysRegisterTools: true,
      }),
    );

    const ctx = { cwd: dir };
    const callTool = (name: string, args: Record<string, unknown>) =>
      tools.execute(name, JSON.stringify(args), ctx);

    const defRes = await callTool("lsp_definition", {
      path: "math.ts",
      line: 4,
      symbol: "addNumbers",
    });
    expect(defRes.output).toContain("[AST-lite 回退]");
    expect(defRes.output).toContain("addNumbers");

    const refRes = await callTool("lsp_references", {
      path: "math.ts",
      line: 1,
      symbol: "addNumbers",
    });
    expect(refRes.output).toContain("[AST-lite 回退]");
    expect(refRes.output).toContain("math.ts:4");

    const hoverRes = await callTool("lsp_hover", {
      path: "math.ts",
      line: 2,
    });
    expect(hoverRes.output).toContain("[AST-lite 回退]");
    expect(hoverRes.output).toContain("addNumbers");

    const symRes = await callTool("lsp_symbols", { path: "math.ts" });
    expect(symRes.output).toContain("[AST-lite 回退]");
    expect(symRes.output).toContain("addNumbers");

    const diagRes = await callTool("lsp_diagnostics", { path: "math.ts" });
    expect(diagRes.output).toContain("[AST-lite 回退]");
    expect(diagRes.output).toContain("轻量语法检查通过");

    // 边界回归：传入目录时 lsp_definition 优雅报错不抛 EISDIR，lsp_symbols 自动回退目录大纲
    const dirDefRes = await callTool("lsp_definition", { path: ".", line: 1 });
    expect(dirDefRes.isError).toBe(true);
    expect(dirDefRes.output).toContain("目录而非文件");

    const dirSymRes = await callTool("lsp_symbols", { path: "." });
    expect(dirSymRes.isError).toBeFalsy();
    expect(dirSymRes.output).toContain("addNumbers");

    await kernel.disposeAll();
  });

  test("parseLspPluginConfigs 支持从 forkagent.yml 覆盖预设与扩展新语言", () => {
    const parsed = parseLspPluginConfigs({
      servers: {
        python: {
          command: "pylsp",
          args: [],
        },
        ruby: {
          command: "solargraph",
          args: ["stdio"],
          extensions: ["rb"],
          timeout_ms: 8000,
        },
      },
    });
    expect(parsed.length).toBe(2);
    const py = parsed.find((p) => p.language === "python")!;
    expect(py.command).toBe("pylsp");
    expect(py.extensions).toEqual([".py"]);
    const rb = parsed.find((p) => p.language === "ruby")!;
    expect(rb.extensions).toEqual([".rb"]);
    expect(rb.timeoutMs).toBe(8000);
  });
});
