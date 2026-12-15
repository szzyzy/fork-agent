import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { truncateOutput, type Tool } from "./types.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1_500_000; // 1.5 MB 上限防止内存溢出
const DEFAULT_MAX_CHARS = 12_000;
const MAX_REDIRECTS = 5;

/**
 * 纯函数：拦截本地回环、私有内网网段与云厂商元数据地址（防 SSRF）
 */
export function isBlockedSsrfHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!raw) return true;
  if (
    raw === "localhost" ||
    raw.endsWith(".localhost") ||
    raw.endsWith(".local") ||
    raw.endsWith(".internal")
  ) {
    return true;
  }

  // IPv6 回环、未指定、链路本地（fe80::/10 即 fe80-febf）、唯一本地（fc00::/7）与 IPv4 映射/兼容地址
  if (
    raw === "::1" ||
    raw === "::" ||
    /^0{1,4}(?::0{1,4}){6}:0{0,3}[01]$/.test(raw) ||
    /^fe[89ab][0-9a-f]:/.test(raw) ||
    raw.startsWith("fc") ||
    raw.startsWith("fd") ||
    raw.startsWith("::ffff:") ||
    /^::\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(raw)
  ) {
    return true;
  }

  // IPv4 匹配（含 127/8、10/8、172.16/12、192.168/16、169.254/16、100.64/10 CGNAT/云元数据、0/8）
  const ipv4 = raw.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

/**
 * 纯函数：零依赖 HTML → 干净可读的 Markdown 文本转换器
 */
export function htmlToReadableMarkdown(html: string): string {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch
    ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, " ").trim())
    : "";

  let body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  // 保护 <pre> 代码块
  const codeBlocks: string[] = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const cleaned = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    const idx = codeBlocks.push(`\n\`\`\`\n${cleaned}\n\`\`\`\n`) - 1;
    return `\x00PRE_${idx}\x00`;
  });

  // 常见语义标签转 Markdown
  body = body
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
      const hashes = "#".repeat(Number(lvl));
      const txt = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      return txt ? `\n\n${hashes} ${txt}\n` : "";
    })
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_m, href: string, inner: string) => {
        const label = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
        if (!label) return "";
        if (href.startsWith("javascript:") || href.startsWith("#")) return label;
        return `[${label}](${href.trim()})`;
      },
    )
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, "").trim();
      return txt ? `\`${txt}\`` : "";
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      return txt ? `\n- ${txt}` : "";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|blockquote|tr|table|ul|ol)>/gi, "\n\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  body = decodeHtmlEntities(body);
  body = body.replace(/\x00PRE_(\d+)\x00/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? "");

  const cleanedLines = body
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, " ").trimEnd());
  const text = cleanedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  if (pageTitle && !text.startsWith(`# ${pageTitle}`)) {
    return `# ${pageTitle}\n\n${text}`.trim();
  }
  return text;
}

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = (hostname) =>
  dnsLookup(hostname, { all: true });

/**
 * 结合静态主机名规则与真实 DNS 解析结果防 SSRF（拦阻将公网域名 A/AAAA 指向 127.0.0.1 / 169.254.169.254 / 内网的绕过）
 */
export async function checkSsrfWithDns(
  hostname: string,
  resolveHost: DnsLookupFn = defaultDnsLookup,
): Promise<{ blocked: boolean; reason?: string }> {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedSsrfHost(clean)) {
    return { blocked: true, reason: `本地或内网地址 "${hostname}"` };
  }
  // 纯 IP 已由 isBlockedSsrfHost 校验完毕，无需再走 DNS
  if (isIP(clean) !== 0) {
    return { blocked: false };
  }
  try {
    const records = await resolveHost(clean);
    for (const rec of records) {
      if (isBlockedSsrfHost(rec.address)) {
        return {
          blocked: true,
          reason: `域名 "${hostname}" 解析到受限内网地址 ${rec.address}`,
        };
      }
    }
  } catch {
    // DNS 暂时无法解析时交由后续 fetch 报错，不误判为 SSRF
  }
  return { blocked: false };
}

export interface WebFetchToolOptions {
  /** 仅用于单元测试本地服务器时显式放开私网拦截（生产默认严格 false） */
  allowPrivateHosts?: boolean;
  timeoutMs?: number;
  /** 可选自定义 DNS 解析函数（便于单测注入验证 DNS 级 SSRF 防护） */
  dnsLookup?: DnsLookupFn;
}

/**
 * 内置零依赖只读联网阅读工具 web_fetch（支持防 SSRF + 重定向跳数校验 + HTML 转 Markdown）
 */
export function createWebFetchTool(opts?: WebFetchToolOptions): Tool {
  const allowPrivate = Boolean(opts?.allowPrivateHosts);
  const defaultTimeout = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    readOnly: true,
    definition: {
      name: "web_fetch",
      description:
        "抓取指定 HTTP/HTTPS URL 的网页或接口文本内容（自动将 HTML 转为干净 Markdown，支持查阅官方文档、GitHub/报错链接；默认拦截本地与内网地址防 SSRF）。",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "完整的 http:// 或 https:// URL",
          },
          maxChars: {
            type: "number",
            description: "返回最大字符数（默认 12000，上限 40000）",
          },
        },
        required: ["url"],
      },
    },
    async execute(args, ctx) {
      const rawUrl = String(args.url ?? "").trim();
      if (!rawUrl) {
        return { output: "Error: url 参数不能为空", isError: true };
      }

      const maxChars = Math.max(
        500,
        Math.min(40_000, Number(args.maxChars) || DEFAULT_MAX_CHARS),
      );

      let currentUrl = rawUrl;
      let finalRes: Response | null = null;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), defaultTimeout);
      const onParentAbort = () => controller.abort();
      ctx.signal?.addEventListener("abort", onParentAbort, { once: true });

      try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          let parsed: URL;
          try {
            parsed = new URL(currentUrl);
          } catch {
            return { output: `Error: 非法 URL "${currentUrl}"`, isError: true };
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return {
              output: `Error: 仅支持 http/https 协议，收到 "${parsed.protocol}"`,
              isError: true,
            };
          }
          if (!allowPrivate) {
            const ssrf = await checkSsrfWithDns(parsed.hostname, opts?.dnsLookup);
            if (ssrf.blocked) {
              return {
                output: `Error: 安全策略已拦截 ${ssrf.reason ?? parsed.hostname} (防 SSRF)`,
                isError: true,
              };
            }
          }

          const res = await fetch(parsed.toString(), {
            redirect: "manual",
            signal: controller.signal,
            headers: {
              "User-Agent": "ForkAgent/0.1 (+https://github.com)",
              Accept: "text/markdown, text/html, application/json, text/plain;q=0.9, */*;q=0.5",
            },
          });

          if (res.status >= 300 && res.status < 400) {
            await res.body?.cancel().catch(() => {});
            const loc = res.headers.get("location");
            if (!loc) {
              return {
                output: `Error: HTTP ${res.status} 重定向缺少 Location 头`,
                isError: true,
              };
            }
            if (hop === MAX_REDIRECTS) {
              return {
                output: `Error: 重定向超过最大次数 (${MAX_REDIRECTS})`,
                isError: true,
              };
            }
            currentUrl = new URL(loc, parsed).toString();
            continue;
          }

          finalRes = res;
          break;
        }

        if (!finalRes) {
          return { output: "Error: 请求未返回响应", isError: true };
        }
        if (!finalRes.ok) {
          return {
            output: `Error: 请求失败 HTTP ${finalRes.status} ${finalRes.statusText} (${currentUrl})`,
            isError: true,
          };
        }

        const contentType = (finalRes.headers.get("content-type") ?? "").toLowerCase();
        if (
          /^(image|audio|video|application\/octet-stream|application\/pdf|application\/zip)\b/.test(
            contentType,
          )
        ) {
          return {
            output: `Error: 不支持直接读取二进制内容类型 (${contentType})`,
            isError: true,
          };
        }

        // 流式限长读取，超过 1.5MB 立即截断防止大文件撑爆内存
        const reader = finalRes.body?.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        let byteTruncated = false;

        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (totalBytes + value.byteLength > MAX_RESPONSE_BYTES) {
              chunks.push(value.subarray(0, MAX_RESPONSE_BYTES - totalBytes));
              totalBytes = MAX_RESPONSE_BYTES;
              byteTruncated = true;
              await reader.cancel().catch(() => {});
              break;
            }
            chunks.push(value);
            totalBytes += value.byteLength;
          }
        }

        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        const rawText = new TextDecoder("utf-8", { fatal: false }).decode(merged);

        const isHtml =
          contentType.includes("text/html") ||
          contentType.includes("application/xhtml") ||
          (!contentType && /<!doctype html|<html\b/i.test(rawText.slice(0, 500)));

        const formatted = isHtml ? htmlToReadableMarkdown(rawText) : rawText.trim();
        const header = `[URL: ${currentUrl} | Content-Type: ${contentType || "unknown"}${byteTruncated ? " | 原始体积超 1.5MB 已截断" : ""}]`;
        return {
          output: `${header}\n\n${truncateOutput(formatted, maxChars)}`,
          isError: false,
        };
      } catch (err) {
        const msg =
          controller.signal.aborted
            ? `请求超时或被中断 (${defaultTimeout}ms)`
            : err instanceof Error
              ? err.message
              : String(err);
        return { output: `Error: web_fetch 失败: ${msg}`, isError: true };
      } finally {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onParentAbort);
      }
    },
  };
}
