import type { Tool } from "./types.ts";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_RESULTS = 6;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

/**
 * 纯函数：解析 Bing 搜索结果页（<li class="b_algo">）
 */
export function parseBingSearchHtml(
  html: string,
  maxResults = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blocks = html.split(/<li\s+class="b_algo"/i).slice(1);

  for (const block of blocks) {
    if (results.length >= maxResults) break;
    const endIdx = block.indexOf("</li>");
    const chunk = endIdx >= 0 ? block.slice(0, endIdx) : block.slice(0, 4000);

    const linkMatch = chunk.match(
      /<h2[^>]*>[\s\S]*?<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!linkMatch) continue;

    const url = decodeEntities(linkMatch[1]!.trim());
    const title = stripTags(linkMatch[2]!);
    if (!title || !url) continue;

    const snippetMatch =
      chunk.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i) ??
      chunk.match(/<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i) ??
      chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]!).slice(0, 260) : "";

    results.push({ title, url, snippet });
  }

  return results;
}

/**
 * 纯函数：解析 DuckDuckGo HTML 兜底结果页
 */
export function parseDuckDuckGoHtml(
  html: string,
  maxResults = DEFAULT_MAX_RESULTS,
): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const linkRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(stripTags(sm[1]!).slice(0, 260));
  }

  let lm: RegExpExecArray | null;
  let idx = 0;
  while ((lm = linkRe.exec(html)) !== null && results.length < maxResults) {
    const rawHref = decodeEntities(lm[1]!.trim());
    const uddg = rawHref.match(/[?&]uddg=([^&]+)/);
    const url = uddg ? decodeURIComponent(uddg[1]!) : rawHref;
    const title = stripTags(lm[2]!);
    if (title && /^https?:\/\//i.test(url)) {
      results.push({ title, url, snippet: snippets[idx] ?? "" });
    }
    idx++;
  }
  return results;
}

async function fetchWithTimeout(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function searchViaCustomEndpoint(
  template: string,
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const encoded = encodeURIComponent(query);
  const url = template.includes("{query}")
    ? template.replace("{query}", encoded)
    : `${template}${template.includes("?") ? "&" : "?"}q=${encoded}&format=json`;
  const raw = await fetchWithTimeout(url, signal);
  const data = JSON.parse(raw) as {
    results?: Array<{ title?: string; url?: string; content?: string; snippet?: string }>;
  };
  return (data.results ?? [])
    .slice(0, maxResults)
    .filter((r) => r.title && r.url)
    .map((r) => ({
      title: String(r.title).trim(),
      url: String(r.url).trim(),
      snippet: String(r.content ?? r.snippet ?? "").trim().slice(0, 260),
    }));
}

/**
 * 零依赖内置联网搜索工具（web_search）：
 * - 若配置了 FORKAGENT_SEARCH_URL（如自建 SearXNG JSON 接口），优先使用；
 * - 否则依次尝试 Bing / DuckDuckGo 公开搜索页解析，返回精简标题、URL 与摘要。
 */
export function createWebSearchTool(): Tool {
  return {
    readOnly: true,
    definition: {
      name: "web_search",
      description:
        "实时联网搜索公开网页、文档、报错方案与实时资讯（返回标题、URL 与摘要；如需精读某条链接可接着调用 web_fetch）。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "搜索关键词（支持中英文）",
          },
          maxResults: {
            type: "number",
            description: "返回结果条数（默认 6，最多 10）",
          },
        },
        required: ["query"],
      },
    },
    async execute(args, ctx) {
      const query = String(args.query ?? "").trim();
      if (!query) {
        return { output: "Error: query 不能为空", isError: true };
      }
      const maxResults = Math.min(
        10,
        Math.max(1, Number(args.maxResults ?? DEFAULT_MAX_RESULTS)),
      );

      const customUrl = process.env.FORKAGENT_SEARCH_URL?.trim();
      const providers: Array<{
        name: string;
        run: () => Promise<WebSearchResult[]>;
      }> = [];

      if (customUrl) {
        providers.push({
          name: "custom",
          run: () =>
            searchViaCustomEndpoint(customUrl, query, maxResults, ctx.signal),
        });
      }
      providers.push(
        {
          name: "bing",
          run: async () => {
            const html = await fetchWithTimeout(
              `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-Hans`,
              ctx.signal,
            );
            return parseBingSearchHtml(html, maxResults);
          },
        },
        {
          name: "duckduckgo",
          run: async () => {
            const html = await fetchWithTimeout(
              `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
              ctx.signal,
            );
            return parseDuckDuckGoHtml(html, maxResults);
          },
        },
      );

      const errors: string[] = [];
      for (const provider of providers) {
        try {
          const hits = await provider.run();
          if (hits.length > 0) {
            const formatted = hits
              .map(
                (h, idx) =>
                  `${idx + 1}. **${h.title}**\n   ${h.url}${h.snippet ? `\n   ${h.snippet}` : ""}`,
              )
              .join("\n\n");
            return {
              output: `[web_search:${provider.name}] "${query}" (${hits.length} 条结果)\n\n${formatted}`,
            };
          }
        } catch (err) {
          errors.push(
            `${provider.name}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      return {
        output: `未检索到 "${query}" 的公开搜索结果${errors.length ? `（${errors.join("；")}）` : ""}。可尝试换关键词，或直接用 web_fetch 访问已知 URL。`,
      };
    },
  };
}
