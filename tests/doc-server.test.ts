import { describe, expect, test } from "bun:test";
import { discoverDocItems, startDocsServer } from "../src/cli/doc-server.ts";

describe("本地文档 Web 服务 (--doc / --docs)", () => {
  test("discoverDocItems 自动发现 README、docs/*.md、Skills 与 YAML 工作流", () => {
    const items = discoverDocItems(process.cwd());
    const ids = items.map((d) => d.id);
    expect(ids).toContain("README.md");
    expect(ids).toContain("docs/USER_GUIDE.md");
    expect(ids).toContain("docs/PLUGIN_DEV.md");
    expect(ids).toContain("workflows/repo-check.yml");
    expect(ids.some((id) => id.startsWith("skills/") && id.endsWith("SKILL.md"))).toBe(
      true,
    );
  });

  test("startDocsServer 提供 HTML 页面、/api/docs 索引与 /api/doc 正文直读", async () => {
    const handle = startDocsServer({
      cwd: process.cwd(),
      port: 0,
      autoOpen: false,
    });
    try {
      const htmlRes = await fetch(handle.url);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("ForkAgent Docs");

      const listRes = await fetch(`${handle.url}/api/docs`);
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as Array<{ id: string }>;
      expect(list.some((d) => d.id === "README.md")).toBe(true);

      const docRes = await fetch(`${handle.url}/api/doc?id=README.md`);
      expect(docRes.status).toBe(200);
      const doc = (await docRes.json()) as { title: string; content: string };
      expect(doc.title).toContain("ForkAgent");
      expect(doc.content).toContain("零依赖");

      const missRes = await fetch(`${handle.url}/api/doc?id=../../etc/passwd`);
      expect(missRes.status).toBe(404);
    } finally {
      handle.stop();
    }
  });
});
