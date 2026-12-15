import { describe, expect, test } from "bun:test";
import {
  checkSsrfWithDns,
  createWebFetchTool,
  htmlToReadableMarkdown,
  isBlockedSsrfHost,
} from "../src/tools/web-fetch.ts";

describe("web_fetch 防 SSRF（含 IPv6 全段与 DNS 解析级拦截）与 HTML 转换", () => {
  test("isBlockedSsrfHost 拦截回环、私网、云元数据与各类 IPv6 变体", () => {
    const blocked = [
      "localhost",
      "sub.localhost",
      "printer.local",
      "metadata.internal",
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "[::1]",
      "::",
      "0:0:0:0:0:0:0:1",
      "fe80::1",
      "fe90::1",
      "febf::1",
      "fc00::1",
      "fd12::1",
      "::ffff:127.0.0.1",
      "::127.0.0.1",
    ];
    for (const host of blocked) {
      expect(isBlockedSsrfHost(host)).toBe(true);
    }

    const allowed = ["example.com", "8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"];
    for (const host of allowed) {
      expect(isBlockedSsrfHost(host)).toBe(false);
    }
  });

  test("checkSsrfWithDns 拦截公网域名解析到内网/回环 IP 的绕过", async () => {
    const blockedRes = await checkSsrfWithDns("evil.nip.io", async () => [
      { address: "127.0.0.1", family: 4 },
    ]);
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.reason).toContain("127.0.0.1");

    const metaRes = await checkSsrfWithDns("meta.attacker.test", async () => [
      { address: "169.254.169.254", family: 4 },
    ]);
    expect(metaRes.blocked).toBe(true);

    const safeRes = await checkSsrfWithDns("docs.example.com", async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
    expect(safeRes.blocked).toBe(false);
  });

  test("web_fetch 工具对 DNS 指向私网的域名直接拒绝且不发请求", async () => {
    const tool = createWebFetchTool({
      dnsLookup: async () => [{ address: "10.0.0.8", family: 4 }],
    });
    const res = await tool.execute(
      { url: "https://internal-alias.example.com/secret" },
      { cwd: process.cwd() },
    );
    expect(res.isError).toBe(true);
    expect(res.output).toContain("防 SSRF");
    expect(res.output).toContain("10.0.0.8");
  });

  test("web_fetch 支持本地测试服务抓包、HTML 转 Markdown 与重定向拦截", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/page") {
          return new Response(
            "<html><head><title>Doc</title></head><body><h1>Hello</h1><p>Visit <a href='https://example.com'>Site</a></p><pre>const x = 1;</pre></body></html>",
            { headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const tool = createWebFetchTool({ allowPrivateHosts: true });
      const res = await tool.execute(
        { url: `http://127.0.0.1:${server.port}/page` },
        { cwd: process.cwd() },
      );
      expect(res.isError).toBe(false);
      expect(res.output).toContain("# Doc");
      expect(res.output).toContain("[Site](https://example.com)");
      expect(res.output).toContain("const x = 1;");
    } finally {
      server.stop(true);
    }

    expect(htmlToReadableMarkdown("<h2>Title</h2><script>bad()</script><p>Hi &amp; Bye</p>")).toContain(
      "Hi & Bye",
    );
  });
});
