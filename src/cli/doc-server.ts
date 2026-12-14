import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { getBuiltinAssetsRoot } from "../embedded-assets.ts";

export interface DocItem {
  id: string;
  title: string;
  group: string;
  relPath: string;
  absPath: string;
  kind: "markdown" | "yaml";
}

function extractMarkdownTitle(filePath: string, fallback: string): string {
  try {
    const raw = readFileSync(filePath, "utf-8");
    const heading = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith("# "));
    if (heading) return heading.replace(/^#\s+/, "").trim();
  } catch {
    // 忽略
  }
  return fallback;
}

/**
 * 自动发现仓库内所有文档（README / docs/*.md / ROADMAP / CHANGELOG / skills / workflows）
 */
export function discoverDocItems(cwd: string): DocItem[] {
  const candidateRoot = resolve(cwd);
  // 若在任意外部目录执行 `forkagent --doc`（当前目录无 ForkAgent 自身的 README/docs），自动回退展示内置解包文档
  const root =
    existsSync(join(candidateRoot, "docs", "USER_GUIDE.md")) ||
    existsSync(join(candidateRoot, "README.md"))
      ? candidateRoot
      : getBuiltinAssetsRoot();
  const items: DocItem[] = [];
  const addFile = (absPath: string, group: string, kind: "markdown" | "yaml" = "markdown") => {
    if (!existsSync(absPath)) return;
    const relPath = relative(root, absPath).replace(/\\/g, "/");
    const id = relPath;
    const fallback = basename(absPath).replace(/\.(md|ya?ml)$/i, "");
    const title =
      kind === "markdown" ? extractMarkdownTitle(absPath, fallback) : fallback;
    items.push({ id, title, group, relPath, absPath, kind });
  };

  // 1. 首页总览
  addFile(join(root, "README.md"), "总览");

  // 2. docs/*.md（USER_GUIDE 置顶）
  const docsDir = join(root, "docs");
  if (existsSync(docsDir)) {
    const files = readdirSync(docsDir)
      .filter((f) => f.toLowerCase().endsWith(".md"))
      .sort((a, b) => {
        if (a === "USER_GUIDE.md") return -1;
        if (b === "USER_GUIDE.md") return 1;
        return a.localeCompare(b);
      });
    for (const f of files) {
      addFile(join(docsDir, f), "核心指南");
    }
  }

  // 3. 项目演进与规范
  addFile(join(root, "ROADMAP.md"), "项目演进");
  addFile(join(root, "CHANGELOG.md"), "项目演进");
  addFile(join(root, "AGENTS.md"), "项目演进");

  // 4. 内置 Skills 文档
  const skillsDir = join(root, "skills");
  if (existsSync(skillsDir)) {
    for (const name of readdirSync(skillsDir).sort()) {
      const sf = join(skillsDir, name, "SKILL.md");
      if (existsSync(sf)) addFile(sf, "内置 Skills");
    }
  }

  // 5. 确定性 YAML 工作流
  const wfDirs = [join(root, "workflows"), join(root, ".forkagent", "workflows")];
  for (const dir of wfDirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) {
      if (/\.ya?ml$/i.test(f)) {
        addFile(join(dir, f), "确定性工作流", "yaml");
      }
    }
  }

  return items;
}

function renderDocsHtmlShell(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>ForkAgent Docs</title>
<style>
  :root {
    --bg: #0d1117; --surface: #161b22; --surface-2: #1f2630;
    --border: #2a313c; --text: #e6edf3; --muted: #8b949e;
    --accent: #7aa2f7; --accent-soft: rgba(122,162,247,0.14);
    --green: #9ece6a; --code-bg: #11161e;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg); color: var(--text); display: flex; height: 100vh; overflow: hidden;
  }
  aside {
    width: 280px; min-width: 240px; background: var(--surface); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; padding: 16px 12px; overflow-y: auto;
  }
  .brand {
    display: flex; align-items: center; gap: 8px; padding: 4px 8px 14px;
    border-bottom: 1px solid var(--border); margin-bottom: 12px;
  }
  .brand-title { font-size: 17px; font-weight: 700; color: var(--accent); letter-spacing: 0.2px; }
  .brand-badge { font-size: 11px; color: var(--muted); background: var(--surface-2); padding: 2px 6px; border-radius: 999px; }
  #search {
    width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border);
    background: var(--bg); color: var(--text); font-size: 13px; margin-bottom: 12px; outline: none;
  }
  #search:focus { border-color: var(--accent); }
  .group-title {
    font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em;
    color: var(--muted); padding: 10px 8px 4px; font-weight: 600;
  }
  .nav-item {
    display: block; width: 100%; text-align: left; background: none; border: none;
    color: var(--text); padding: 7px 10px; border-radius: 6px; cursor: pointer;
    font-size: 13.5px; line-height: 1.35; margin-bottom: 2px; transition: background 0.12s;
  }
  .nav-item:hover { background: var(--surface-2); }
  .nav-item.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
  .nav-path { display: block; font-size: 11px; color: var(--muted); font-weight: 400; margin-top: 1px; }
  main { flex: 1; overflow-y: auto; padding: 32px 48px 80px; scroll-behavior: smooth; }
  .doc-container { max-width: 880px; margin: 0 auto; }
  .doc-meta {
    display: flex; justify-content: space-between; align-items: center;
    font-size: 12px; color: var(--muted); padding-bottom: 14px; margin-bottom: 22px;
    border-bottom: 1px solid var(--border);
  }
  .md h1 { font-size: 30px; margin: 0 0 18px; line-height: 1.25; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
  .md h2 { font-size: 21px; margin: 32px 0 12px; color: #c0caf5; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
  .md h3 { font-size: 16.5px; margin: 22px 0 8px; color: var(--accent); }
  .md p { line-height: 1.75; margin: 10px 0; color: #d5dce4; }
  .md a { color: var(--accent); text-decoration: none; }
  .md a:hover { text-decoration: underline; }
  .md ul, .md ol { padding-left: 22px; line-height: 1.75; color: #d5dce4; }
  .md li { margin: 4px 0; }
  .md blockquote {
    margin: 14px 0; padding: 10px 16px; border-left: 3px solid var(--accent);
    background: var(--surface); border-radius: 0 8px 8px 0; color: #c9d1d9;
  }
  .md code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 13px; background: var(--surface-2); padding: 2px 6px; border-radius: 5px; color: #a9b1d6;
  }
  .code-wrap { position: relative; margin: 14px 0; }
  .md pre {
    background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px;
    padding: 14px 16px; overflow-x: auto; margin: 0; line-height: 1.55;
  }
  .md pre code { background: none; padding: 0; color: #c0caf5; font-size: 13px; }
  .copy-btn {
    position: absolute; top: 8px; right: 8px; font-size: 11px; padding: 3px 8px;
    border-radius: 5px; border: 1px solid var(--border); background: var(--surface-2);
    color: var(--muted); cursor: pointer;
  }
  .copy-btn:hover { color: var(--text); border-color: var(--accent); }
  .md table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13.5px; }
  .md th, .md td { border: 1px solid var(--border); padding: 8px 12px; text-align: left; }
  .md th { background: var(--surface); color: #c0caf5; font-weight: 600; }
  .md tr:nth-child(even) td { background: rgba(255,255,255,0.015); }
  .md hr { border: none; border-top: 1px solid var(--border); margin: 24px 0; }
  @media (max-width: 820px) {
    body { flex-direction: column; }
    aside { width: 100%; height: 210px; border-right: none; border-bottom: 1px solid var(--border); }
    main { padding: 20px 18px 60px; }
  }
</style>
</head>
<body>
  <aside>
    <div class="brand">
      <span class="brand-title">✦ ForkAgent</span>
      <span class="brand-badge">Docs</span>
    </div>
    <input id="search" type="text" placeholder="搜索文档标题或路径..." />
    <nav id="nav"></nav>
  </aside>
  <main>
    <div class="doc-container">
      <div class="doc-meta">
        <span id="cur-path">加载中...</span>
        <span id="cur-hint">实时直读本地磁盘 · 修改保存后刷新即生效</span>
      </div>
      <article id="content" class="md"></article>
    </div>
  </main>

<script>
let allDocs = [];
let currentId = "";

function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderInline(text) {
  const codeSpans = [];
  let s = esc(text).replace(/\`([^\`]+)\`/g, (_, c) => {
    const idx = codeSpans.push("<code>" + c + "</code>") - 1;
    return "\\x00CODE" + idx + "\\x00";
  });
  s = s.replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>");
  s = s.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, (_, label, href) => {
    const cleanHref = href.trim();
    if (/^(javascript|vbscript|data):/i.test(cleanHref)) {
      return label;
    }
    if (cleanHref.endsWith(".md") || cleanHref.includes(".md#")) {
      return '<a href="#" data-md-link="' + cleanHref + '">' + label + "</a>";
    }
    return '<a href="' + cleanHref + '" target="_blank" rel="noopener">' + label + "</a>";
  });
  return s.replace(/\\x00CODE(\\d+)\\x00/g, (_, i) => codeSpans[Number(i)]);
}

function renderMarkdown(md) {
  const lines = md.replace(/\\r\\n/g, "\\n").split("\\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith("\`\`\`")) {
      const lang = line.trim().slice(3).trim();
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("\`\`\`")) {
        buf.push(lines[i]);
        i++;
      }
      i++;
      const codeHtml = esc(buf.join("\\n"));
      out.push('<div class="code-wrap"><button class="copy-btn" onclick="copyCode(this)">复制</button><pre><code data-lang="' + esc(lang) + '">' + codeHtml + "</code></pre></div>");
      continue;
    }

    if (/^#{1,3}\\s+/.test(line)) {
      const m = line.match(/^(#{1,3})\\s+(.*)$/);
      const lvl = m[1].length;
      out.push("<h" + lvl + ">" + renderInline(m[2]) + "</h" + lvl + ">");
      i++;
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      out.push("<hr />");
      i++;
      continue;
    }

    if (line.trim().startsWith("> ")) {
      const q = [];
      while (i < lines.length && lines[i].trim().startsWith("> ")) {
        q.push(renderInline(lines[i].trim().slice(2)));
        i++;
      }
      out.push("<blockquote>" + q.join("<br />") + "</blockquote>");
      continue;
    }

    // Markdown Table
    if (line.includes("|") && i + 1 < lines.length && /^\\s*\\|?[\\s:-]+\\|[\\s|:-]+$/.test(lines[i + 1])) {
      const parseRow = (r) => {
        let s = r.trim();
        if (s.startsWith("|")) s = s.slice(1);
        if (s.endsWith("|") && !s.endsWith("\\\\|")) s = s.slice(0, -1);
        const cells = [];
        let cur = "";
        let inCode = false;
        for (let k = 0; k < s.length; k++) {
          if (s[k] === "\\\\" && s[k + 1] === "|") { cur += "|"; k++; continue; }
          if (s[k] === "\`") { inCode = !inCode; cur += "\`"; continue; }
          if (s[k] === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue; }
          cur += s[k];
        }
        cells.push(cur.trim());
        return cells;
      };
      const headers = parseRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        rows.push(parseRow(lines[i]));
        i++;
      }
      let html = "<table><thead><tr>" + headers.map((h) => "<th>" + renderInline(h) + "</th>").join("") + "</tr></thead><tbody>";
      for (const r of rows) {
        html += "<tr>" + r.map((c) => "<td>" + renderInline(c) + "</td>").join("") + "</tr>";
      }
      html += "</tbody></table>";
      out.push(html);
      continue;
    }

    if (/^\\s*[-*]\\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\\s*[-*]\\s+/.test(lines[i])) {
        items.push("<li>" + renderInline(lines[i].replace(/^\\s*[-*]\\s+/, "")) + "</li>");
        i++;
      }
      out.push("<ul>" + items.join("") + "</ul>");
      continue;
    }

    if (/^\\s*\\d+\\.\\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
        items.push("<li>" + renderInline(lines[i].replace(/^\\s*\\d+\\.\\s+/, "")) + "</li>");
        i++;
      }
      out.push("<ol>" + items.join("") + "</ol>");
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,3}\\s|\`\`\`|>\\s|---+$|\\s*[-*]\\s|\\s*\\d+\\.\\s)/.test(lines[i])
    ) {
      para.push(renderInline(lines[i]));
      i++;
    }
    out.push("<p>" + para.join("<br />") + "</p>");
  }
  return out.join("\\n");
}

window.copyCode = function(btn) {
  const code = btn.parentElement.querySelector("code").innerText;
  navigator.clipboard.writeText(code).then(() => {
    btn.textContent = "已复制";
    setTimeout(() => { btn.textContent = "复制"; }, 1200);
  });
};

function renderNav(filter = "") {
  const nav = document.getElementById("nav");
  const q = filter.trim().toLowerCase();
  const groups = new Map();
  for (const d of allDocs) {
    if (q && !d.title.toLowerCase().includes(q) && !d.relPath.toLowerCase().includes(q)) continue;
    if (!groups.has(d.group)) groups.set(d.group, []);
    groups.get(d.group).push(d);
  }
  nav.innerHTML = "";
  for (const [g, list] of groups.entries()) {
    const gt = document.createElement("div");
    gt.className = "group-title";
    gt.textContent = g;
    nav.appendChild(gt);
    for (const item of list) {
      const btn = document.createElement("button");
      btn.className = "nav-item" + (item.id === currentId ? " active" : "");
      btn.innerHTML = esc(item.title) + '<span class="nav-path">' + esc(item.relPath) + "</span>";
      btn.onclick = () => loadDoc(item.id);
      nav.appendChild(btn);
    }
  }
}

function resolveRelativeDoc(baseRel, href) {
  const cleanHref = href.split("#")[0].replace(/^\\.\\//, "");
  if (allDocs.some((d) => d.id === cleanHref)) return cleanHref;
  const dir = baseRel.includes("/") ? baseRel.slice(0, baseRel.lastIndexOf("/") + 1) : "";
  const joined = dir + cleanHref;
  if (allDocs.some((d) => d.id === joined)) return joined;
  const byName = allDocs.find((d) => d.relPath.endsWith("/" + cleanHref) || d.relPath === cleanHref);
  return byName ? byName.id : null;
}

async function loadDoc(id) {
  currentId = id;
  history.replaceState(null, "", "#" + encodeURIComponent(id));
  renderNav(document.getElementById("search").value);
  const res = await fetch("/api/doc?id=" + encodeURIComponent(id));
  if (!res.ok) return;
  const data = await res.json();
  document.getElementById("cur-path").textContent = data.relPath;
  document.title = data.title + " · ForkAgent Docs";
  const contentEl = document.getElementById("content");
  if (data.kind === "yaml") {
    contentEl.innerHTML = "<h1>" + esc(data.title) + '</h1><div class="code-wrap"><button class="copy-btn" onclick="copyCode(this)">复制</button><pre><code>' + esc(data.content) + "</code></pre></div>";
  } else {
    contentEl.innerHTML = renderMarkdown(data.content);
  }
  contentEl.querySelectorAll("a[data-md-link]").forEach((a) => {
    a.onclick = (e) => {
      e.preventDefault();
      const target = resolveRelativeDoc(data.relPath, a.getAttribute("data-md-link"));
      if (target) loadDoc(target);
    };
  });
  document.querySelector("main").scrollTop = 0;
}

async function init() {
  const res = await fetch("/api/docs");
  allDocs = await res.json();
  document.getElementById("search").addEventListener("input", (e) => renderNav(e.target.value));
  const hashId = decodeURIComponent(location.hash.replace(/^#/, ""));
  const initial = allDocs.find((d) => d.id === hashId)?.id || allDocs[0]?.id;
  if (initial) await loadDoc(initial);
}
init();
</script>
</body>
</html>`;
}

export function openUrlInBrowser(url: string): void {
  try {
    const cmd =
      process.platform === "darwin"
        ? ["open", url]
        : process.platform === "win32"
          ? ["cmd", "/c", "start", "", url]
          : ["xdg-open", url];
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // 忽略无图形界面环境打开失败
  }
}

export interface DocServerHandle {
  url: string;
  port: number;
  stop: () => void;
}

/**
 * 启动零依赖本地文档浏览器服务（默认 127.0.0.1:4322）
 */
export function startDocsServer(options: {
  cwd: string;
  port?: number;
  host?: string;
  autoOpen?: boolean;
}): DocServerHandle {
  const cwd = resolve(options.cwd);
  const host = options.host ?? "127.0.0.1";
  const html = renderDocsHtmlShell();

  const server = Bun.serve({
    hostname: host,
    port: options.port ?? 4322,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(html, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.pathname === "/api/docs") {
        const docs = discoverDocItems(cwd).map(({ absPath: _abs, ...pub }) => pub);
        return Response.json(docs);
      }
      if (url.pathname === "/api/doc") {
        const id = url.searchParams.get("id") ?? "";
        const found = discoverDocItems(cwd).find((d) => d.id === id);
        if (!found) {
          return new Response("Not Found", { status: 404 });
        }
        const content = readFileSync(found.absPath, "utf-8");
        return Response.json({
          id: found.id,
          title: found.title,
          relPath: found.relPath,
          kind: found.kind,
          content,
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const serverUrl = `http://${host}:${server.port}`;
  if (options.autoOpen) {
    openUrlInBrowser(serverUrl);
  }
  return {
    url: serverUrl,
    port: server.port ?? options.port ?? 4322,
    stop: () => server.stop(true),
  };
}
