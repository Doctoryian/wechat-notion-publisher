import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import path from "node:path";
import { load } from "cheerio";
import sanitizeHtml from "sanitize-html";
import { type NextRequest, NextResponse } from "next/server";
import { assertIsolatedMockOrigin, getAssetsDir, guardedFetch } from "./env-isolation";
import type { HtmlSourceDiagnostic } from "./types";

// Ephemeral per-process CSRF token for local browser session protection
const globalForCsrf = globalThis as unknown as { __workbenchCsrfToken?: string };

export function getOrCreateCsrfToken(): string {
  if (!globalForCsrf.__workbenchCsrfToken) {
    globalForCsrf.__workbenchCsrfToken = crypto.randomBytes(32).toString("hex");
  }
  return globalForCsrf.__workbenchCsrfToken;
}

const ALLOWED_LOCAL_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
]);

export function validateLocalRequest(
  req: NextRequest,
  requireCsrf: boolean
): NextResponse | null {
  const hostHeader = req.headers.get("host") ?? "";
  const hostname = hostHeader.split(":")[0]?.toLowerCase() ?? "";
  if (hostHeader && !ALLOWED_LOCAL_HOSTS.has(hostname)) {
    return NextResponse.json(
      { error: "Forbidden host header" },
      { status: 403 }
    );
  }

  const origin = req.headers.get("origin");
  if (origin) {
    try {
      const originUrl = new URL(origin);
      if (!ALLOWED_LOCAL_HOSTS.has(originUrl.hostname.toLowerCase())) {
        return NextResponse.json(
          { error: "Forbidden cross-origin request" },
          { status: 403 }
        );
      }
    } catch {
      return NextResponse.json(
        { error: "Invalid Origin header" },
        { status: 403 }
      );
    }
  }

  if (requireCsrf) {
    const provided = req.headers.get("x-workbench-csrf") ?? "";
    const expected = getOrCreateCsrfToken();
    const providedBuf = Buffer.from(provided);
    const expectedBuf = Buffer.from(expected);
    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return NextResponse.json(
        { error: "Invalid or missing CSRF token" },
        { status: 403 }
      );
    }
  }

  return null;
}

export function maskSecret(value: string): string {
  if (!value) return "";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}****${value.slice(-4)}`;
}

export function redactSecrets(input: string): string {
  return input
    .replace(/(access_token=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(secret["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, "$1[REDACTED]")
    .replace(/(ntn_|secret_)[A-Za-z0-9_\-]+/g, "[REDACTED_NOTION_TOKEN]")
    .replace(/(sk-)[A-Za-z0-9_\-]{10,}/g, "[REDACTED_API_KEY]")
    .replace(/AIza[0-9A-Za-z_\-]{20,}/g, "[REDACTED_API_KEY]")
    .replace(/([?&](?:X-Amz-Signature|X-Amz-Credential|Signature|token)=)[^&\s"']+/gi, "$1[REDACTED]");
}

/**
 * Checks whether an IPv4 or IPv6 address is private, loopback, link-local, or reserved.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/i, "");
  if (net.isIPv4(normalized)) {
    const parts = normalized.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(normalized)) {
    const lower = normalized.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
    if (lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) return true; // link-local
    if (lower.startsWith("ff")) return true; // multicast
    return false;
  }
  return true;
}

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  customFetch?: typeof fetch;
  allowLoopbackForMock?: boolean;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string }>>;
}

export async function assertSafeRemoteUrl(
  rawUrl: string,
  opts?: Pick<SafeFetchOptions, "allowLoopbackForMock" | "dnsLookup">
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${redactSecrets(rawUrl)}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Disallowed URL scheme: ${parsed.protocol}`);
  }

  const host = parsed.hostname.toLowerCase();
  if (!opts?.allowLoopbackForMock) {
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host === "metadata.google.internal"
    ) {
      throw new Error(`Disallowed private/local host: ${host}`);
    }

    if (net.isIP(host)) {
      if (isPrivateOrReservedIp(host)) {
        throw new Error(`Disallowed private/reserved IP: ${host}`);
      }
    } else {
      const lookup =
        opts?.dnsLookup ??
        ((h: string) => dns.lookup(h, { all: true }));
      const records = await lookup(host);
      if (!records.length) {
        throw new Error(`DNS resolution returned no records for ${host}`);
      }
      for (const rec of records) {
        if (isPrivateOrReservedIp(rec.address)) {
          throw new Error(
            `Host ${host} resolved to private/reserved IP ${rec.address}`
          );
        }
      }
    }
  }

  return parsed;
}

export function detectImageMimeFromMagicBytes(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  // PNG
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return "image/png";
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export async function safeDownloadImage(
  rawUrl: string,
  opts: SafeFetchOptions = {}
): Promise<{ buffer: Buffer; mimeType: string; finalUrl: string }> {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxRedirects = opts.maxRedirects ?? 3;

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const localMock = assertIsolatedMockOrigin(currentUrl, opts.customFetch);
    const parsed = await assertSafeRemoteUrl(currentUrl, {
      dnsLookup: opts.dnsLookup,
      allowLoopbackForMock: localMock || Boolean(opts.customFetch && opts.allowLoopbackForMock),
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await guardedFetch(
        parsed.toString(),
        {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        },
        opts.customFetch
      );
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error(`Redirect without Location header (${res.status})`);
      }
      if (hop === maxRedirects) {
        throw new Error("Too many redirects while downloading image");
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }

    if (!res.ok) {
      throw new Error(`Image download failed with HTTP ${res.status}`);
    }

    const contentLength = res.headers.get("content-length");
    if (contentLength && Number(contentLength) > maxBytes) {
      throw new Error(`Image exceeds maximum allowed size (${maxBytes} bytes)`);
    }

    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length === 0) {
      throw new Error("Downloaded image is empty");
    }
    if (buffer.length > maxBytes) {
      throw new Error(`Image exceeds maximum allowed size (${maxBytes} bytes)`);
    }

    const mimeType = detectImageMimeFromMagicBytes(buffer);
    if (!mimeType) {
      throw new Error(
        "Downloaded file is not a valid PNG/JPEG/GIF/WebP image"
      );
    }

    return { buffer, mimeType, finalUrl: parsed.toString() };
  }

  throw new Error("Image download exceeded redirect limit");
}

/**
 * Ensures an asset relative path never escapes data/assets/.
 */
export function resolveSafeAssetPath(relPath: string): string {
  if (!relPath || path.isAbsolute(relPath) || relPath.includes("..")) {
    throw new Error(`Unsafe asset path rejected: ${relPath}`);
  }
  const assetsRoot = path.resolve(getAssetsDir());
  const full = path.resolve(assetsRoot, relPath);
  if (!full.startsWith(assetsRoot + path.sep)) {
    throw new Error(`Asset path escapes assets root: ${relPath}`);
  }
  return full;
}

export const WECHAT_ALLOWED_TAGS = [
  "section",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "figure",
  "figcaption",
  "span",
  "strong",
  "em",
  "del",
  "br",
  "a",
  "img",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "hr",
  "code",
];

const WECHAT_ALLOWED_FONT_FAMILIES: Record<string, string> = {
  "mp-quote": "mp-quote",
  "pingfang sc": "'PingFang SC'",
  "system-ui": "system-ui",
  "-apple-system": "-apple-system",
};

const WECHAT_BLOCKED_CSS_PROPS = new Set([
  "position",
  "float",
  "behavior",
  "-moz-binding",
]);

function splitCssDeclarations(style: string): string[] {
  const parts: string[] = [];
  let current = "";
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < style.length; i++) {
    const ch = style[i];
    if (quote) {
      current += ch;
      if (ch === quote && style[i - 1] !== "\\") {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (ch === ";" && parenDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function rgbChannelToHex(raw: string): string | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 255) return null;
  return Math.round(n).toString(16).padStart(2, "0");
}

function convertRgbFunctionsToHex(value: string): string {
  return value.replace(
    /\brgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)/gi,
    (match, r: string, g: string, b: string) => {
      const hr = rgbChannelToHex(r);
      const hg = rgbChannelToHex(g);
      const hb = rgbChannelToHex(b);
      if (!hr || !hg || !hb) return match;
      return `#${hr}${hg}${hb}`;
    }
  );
}

function filterWechatFontFamily(value: string): string | null {
  const tokens = value.split(",");
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const rawToken of tokens) {
    const cleaned = rawToken
      .replace(/\s*!important\s*$/i, "")
      .trim()
      .replace(/^["']+|["']+$/g, "")
      .trim()
      .toLowerCase();
    const canonical = WECHAT_ALLOWED_FONT_FAMILIES[cleaned];
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      kept.push(canonical);
    }
  }
  return kept.length > 0 ? kept.join(", ") : null;
}

/**
 * Sanitizes an element's inline `style` attribute for WeChat Official Account compatibility:
 * - Removes position, float, display:grid, animation/transition, url(...), expression(...), javascript:, @import/@media/@keyframes
 * - Removes unsupported color functions (color-mix, hsl/hsla, oklch/oklab/lab/lch, var(...)); converts rgb(...) to #rrggbb
 * - Normalizes unitless line-height (e.g. 1.6 -> 1.6em) and logical text-align (start/end -> left/right)
 * - Restricts font-family to the official WeChat allowlist (mp-quote, PingFang SC, system-ui, -apple-system)
 * - Ensures required inline image defaults (max-width:100%; height:auto; display:block;) when isImg=true
 */
export function sanitizeWechatInlineStyle(
  rawStyle: string | undefined,
  options: {
    isImg?: boolean;
    requiredProps?: Record<string, string>;
  } = {}
): string | undefined {
  const decls = rawStyle ? splitCssDeclarations(rawStyle) : [];
  const map = new Map<string, string>();

  for (const decl of decls) {
    const colonIdx = decl.indexOf(":");
    if (colonIdx <= 0) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    let val = decl.slice(colonIdx + 1).trim();
    if (!prop || !val || !/^-?[a-z][a-z0-9-]*$/i.test(prop)) continue;

    if (
      WECHAT_BLOCKED_CSS_PROPS.has(prop) ||
      prop === "animation" ||
      prop.startsWith("animation-") ||
      prop === "transition" ||
      prop.startsWith("transition-")
    ) {
      continue;
    }

    if (prop === "display" && /^(?:inline-)?grid\b/i.test(val)) {
      continue;
    }

    if (
      /expression\s*\(/i.test(val) ||
      /javascript\s*:/i.test(val) ||
      /@(?:import|media|keyframes)\b/i.test(val) ||
      /url\s*\(/i.test(val) ||
      /color-mix\s*\(/i.test(val) ||
      /\b(?:hsla?|oklch|oklab|lab|lch)\s*\(/i.test(val) ||
      /\bvar\s*\(/i.test(val)
    ) {
      continue;
    }

    if (prop === "line-height") {
      const unitless = val.match(/^(\d+(?:\.\d+)?)(\s*!important)?$/i);
      if (unitless) {
        val = `${unitless[1]}em${unitless[2] ?? ""}`;
      }
    } else if (prop === "text-align") {
      const logical = val.match(/^(start|end)(\s*!important)?$/i);
      if (logical) {
        val = `${logical[1].toLowerCase() === "start" ? "left" : "right"}${logical[2] ?? ""}`;
      }
    } else if (prop === "font-family") {
      const filtered = filterWechatFontFamily(val);
      if (!filtered) continue;
      val = filtered;
    } else {
      val = convertRgbFunctionsToHex(val);
    }

    map.set(prop, val);
  }

  if (options.requiredProps) {
    for (const [k, v] of Object.entries(options.requiredProps)) {
      if (!map.has(k)) {
        map.set(k, v);
      }
    }
  }

  if (options.isImg) {
    if (!map.has("max-width")) map.set("max-width", "100%");
    if (!map.has("height")) map.set("height", "auto");
    if (!map.has("display")) map.set("display", "block");
  }

  if (map.size === 0) return undefined;
  return Array.from(map.entries())
    .map(([k, v]) => `${k}:${v}`)
    .join(";") + ";";
}

const WECHAT_BLOCK_BOUNDARY_RE =
  /^(?:section|p|h[1-6]|blockquote|figure|figcaption|ul|ol|li|table|thead|tbody|tr|th|td|hr|pre)$/;
const PRESERVE_WHITESPACE_STYLE = /(?:^|;)\s*white-space\s*:\s*(?:pre(?:-wrap|-line)?|break-spaces)(?=\s|;|!|$)/i;
const WECHAT_ALLOWED_ATTRIBUTES: Record<string, string[]> = {
  "*": ["style"],
  img: ["src", "alt", "title", "width", "height"],
  a: ["href", "title"],
  td: ["colspan", "rowspan", "align"],
  th: ["colspan", "rowspan", "align"],
};
const WECHAT_LINK_SCHEMES = ["http", "https", "mailto"];

function parseHtmlSource(html: string) {
  return load(html, { xml: { xmlMode: false, withStartIndices: true, withEndIndices: true } }, false);
}

function isWechatFlowBlock(name: string, style?: string): boolean {
  const display = style?.match(/(?:^|;)\s*display\s*:\s*([\w-]+)/i)?.[1]?.toLowerCase();
  return display ? ["block", "list-item", "table"].includes(display) : WECHAT_BLOCK_BOUNDARY_RE.test(name);
}

/**
 * Work on source spans so code, entities and attributes are never reserialized.
 * Line breaks in inline flow still act as a space, not as an empty string.
 */
export function compactWechatHtmlWhitespace(html: string): string {
  const $ = parseHtmlSource(html);
  const nodes = $.root().contents().toArray();
  type HtmlNode = (typeof nodes)[number];
  const isBlock = (node: HtmlNode | null) => node?.type === "tag" && isWechatFlowBlock(node.name, node.attribs.style);
  const edits: Array<{ from: number; to: number; text: string }> = [];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node) break;
    if (node.type === "tag") {
      const preservesWhitespace = /^(?:pre|code)$/.test(node.name) ||
        PRESERVE_WHITESPACE_STYLE.test(node.attribs.style ?? "");
      if (!preservesWhitespace) nodes.push(...node.children);
    } else if (node.type === "text" && node.startIndex !== null && node.endIndex !== null) {
      const from = node.startIndex;
      const to = node.endIndex + 1;
      const raw = html.slice(from, to);
      if (!/^[ \t\r\n\f]+$/.test(raw)) continue;
      const boundary = isBlock(node.prev) || isBlock(node.next) ||
        ((node.parent?.type === "root" || isBlock(node.parent)) && (!node.prev || !node.next));
      if (boundary || /[\r\n]/.test(raw)) edits.push({ from, to, text: boundary ? "" : " " });
    }
  }
  edits.sort((a, b) => a.from - b.from);
  let cursor = 0;
  const parts: string[] = [];
  for (const edit of edits) {
    parts.push(html.slice(cursor, edit.from), edit.text);
    cursor = edit.to;
  }
  parts.push(html.slice(cursor));
  return parts.join("");
}

/** Adds breaks at block boundaries only. The exact sanitized output must stay equal. */
export function formatWechatHtmlSource(source: string): string {
  const roots = parseHtmlSource(source).root().contents().toArray();
  const queue = roots.map((node) => ({ node, depth: 0 }));
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const breaks = new Map<number, number>();
  const addBreak = (offset: number, depth: number) => {
    if (source[offset - 1] === ">" && source[offset] === "<") {
      breaks.set(offset, depth);
    }
  };
  while (queue.length) {
    const item = queue.pop();
    if (item?.node.type !== "tag") continue;
    const { node, depth } = item;
    if (node.startIndex === null || node.endIndex === null) continue;
    const isBlock = isWechatFlowBlock(node.name, node.attribs.style);
    if (isBlock) addBreak(node.startIndex, depth);
    if (/^(?:pre|code)$/.test(node.name) || PRESERVE_WHITESPACE_STYLE.test(node.attribs.style ?? "")) continue;
    if (node.children.some((child) => child.type === "tag" && isWechatFlowBlock(child.name, child.attribs.style))) {
      const close = source.lastIndexOf("</", node.endIndex);
      if (close > node.startIndex && source.slice(close, node.endIndex + 1).toLowerCase() === `</${node.name}>`) {
        addBreak(close, depth);
      }
    }
    for (const child of node.children) queue.push({ node: child, depth: depth + 1 });
  }
  if (!breaks.size) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const [offset, depth] of [...breaks].sort(([a], [b]) => a - b)) {
    parts.push(source.slice(cursor, offset), eol, "  ".repeat(Math.min(depth, 32)));
    cursor = offset;
  }
  parts.push(source.slice(cursor));
  const proposed = parts.join("");
  return sanitizeWechatHtml(proposed) === sanitizeWechatHtml(source) ? proposed : source;
}

function applySanitizedStyle(
  attribs: Record<string, string>,
  options: { isImg?: boolean; requiredProps?: Record<string, string> } = {}
): Record<string, string> {
  const next = { ...attribs };
  const cleaned = sanitizeWechatInlineStyle(next.style, options);
  if (cleaned) {
    next.style = cleaned;
  } else {
    delete next.style;
  }
  return next;
}

/**
 * Strict allowlist HTML sanitizer for both preview and WeChat draft submission.
 * Removes scripts, event handlers, forms, iframes, <div>/<style>/class/id, javascript: URLs,
 * and WeChat-incompatible CSS rules/fonts.
 */
const WECHAT_HTML_TRANSFORMS: NonNullable<sanitizeHtml.IOptions["transformTags"]> = {
      div: (_tagName, attribs) => ({
        tagName: "section",
        attribs: applySanitizedStyle(attribs),
      }),
      pre: (_tagName, attribs) => ({
        tagName: "section",
        attribs: applySanitizedStyle(attribs, {
          requiredProps: {
            "white-space": "pre-wrap",
            "overflow-x": "auto",
          },
        }),
      }),
      b: (_tagName, attribs) => ({
        tagName: "strong",
        attribs: applySanitizedStyle(attribs),
      }),
      i: (_tagName, attribs) => ({
        tagName: "em",
        attribs: applySanitizedStyle(attribs),
      }),
      s: (_tagName, attribs) => ({
        tagName: "del",
        attribs: applySanitizedStyle(attribs),
      }),
      u: (_tagName, attribs) => ({
        tagName: "span",
        attribs: applySanitizedStyle(attribs, {
          requiredProps: { "text-decoration": "underline" },
        }),
      }),
      sub: (_tagName, attribs) => ({
        tagName: "span",
        attribs: applySanitizedStyle(attribs, {
          requiredProps: { "font-size": "75%", "vertical-align": "sub" },
        }),
      }),
      sup: (_tagName, attribs) => ({
        tagName: "span",
        attribs: applySanitizedStyle(attribs, {
          requiredProps: { "font-size": "75%", "vertical-align": "super" },
        }),
      }),
      tfoot: (_tagName, attribs) => ({
        tagName: "tbody",
        attribs: applySanitizedStyle(attribs),
      }),
      img: (_tagName, attribs) => ({
        tagName: "img",
        attribs: applySanitizedStyle(attribs, { isImg: true }),
      }),
      "*": (tagName, attribs) => ({
        tagName,
        attribs: applySanitizedStyle(attribs),
      }),
};

export function sanitizeWechatHtml(html: string): string {
  const cleaned = sanitizeHtml(html, {
    allowedTags: WECHAT_ALLOWED_TAGS,
    allowedAttributes: WECHAT_ALLOWED_ATTRIBUTES,
    allowedSchemes: ["http", "https", "asset"],
    allowedSchemesByTag: {
      img: ["http", "https", "asset"],
      a: WECHAT_LINK_SCHEMES,
    },
    disallowedTagsMode: "discard",
    transformTags: WECHAT_HTML_TRANSFORMS,
  });
  return compactWechatHtmlWhitespace(cleaned);
}

export function inspectWechatHtmlSource(source: string): HtmlSourceDiagnostic[] {
  const $ = parseHtmlSource(source);
  const diagnostics: HtmlSourceDiagnostic[] = [];
  $("*").each((_, element) => {
    if (diagnostics.length >= 50) return false;
    if (element.type !== "tag" && element.type !== "script" && element.type !== "style") return;
    const from = element.startIndex;
    if (from === null) return;
    const { name, attribs } = element;
    const add = (message: string, blocking = false) => {
      if (diagnostics.length >= 50) return;
      diagnostics.push({
        from,
        to: from + name.length + 1,
        line: source.slice(0, from).split("\n").length,
        column: from - source.lastIndexOf("\n", from - 1),
        message,
        blocking,
      });
    };
    const compatible = WECHAT_ALLOWED_TAGS.includes(name);
    const transformed = Object.hasOwn(WECHAT_HTML_TRANSFORMS, name);
    if (!compatible) {
      add(transformed
        ? `<${name}> 推稿时会转换为兼容标签。`
        : `<${name}> 不在本机公众号兼容标签列表内，清理时会移除标签。`);
    }
    const permitted = [...WECHAT_ALLOWED_ATTRIBUTES["*"], ...(WECHAT_ALLOWED_ATTRIBUTES[name] ?? [])];
    const removedAttrs = Object.keys(attribs).filter((key) => !permitted.includes(key));
    if (removedAttrs.length) add(`会清理属性：${removedAttrs.join("、")}。`);
    if (name === "a") {
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(attribs.href?.trim() ?? "")?.[1]?.toLowerCase();
      if (scheme && !WECHAT_LINK_SCHEMES.includes(scheme)) add("链接协议不在本机公众号兼容列表内；清理时会去掉链接地址。");
    }
    if ((name === "img" || name === "source") && attribs.srcset?.trim()) {
      add("srcset 不支持自动转存；请保留单一 img src。", true);
    }
    if (name === "img" && !/^(?:asset:\/\/[a-z0-9_-]+$|https?:\/\/)/i.test(attribs.src?.trim() ?? "")) {
      add("图片缺少可用的本地素材或 HTTP(S) 来源。", true);
    }
    if (attribs.style) {
      const declarations = (style: string) => new Map(splitCssDeclarations(style).flatMap((part) => {
        const colon = part.indexOf(":");
        return colon < 0 ? [] : [[part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim()]];
      }));
      const before = declarations(attribs.style);
      const after = declarations(sanitizeWechatInlineStyle(attribs.style) ?? "");
      const removed = [...before.keys()].filter((key) => !after.has(key));
      const adjusted = [...before.keys()].filter((key) => after.has(key) && after.get(key) !== before.get(key));
      if (removed.length) add(`会清理 CSS：${removed.join("、")}。`);
      if (adjusted.length) add(`会调整 CSS：${adjusted.join("、")}。`);
      if (/background(?:-image)?\s*:[^;]*url\s*\(/i.test(attribs.style)) {
        add("CSS 背景图无法自动转存；请使用正文图片。", true);
      }
    }
  });
  return diagnostics;
}

const MAX_CUSTOM_CSS_BYTES = 50 * 1024;

function stripNestedAtRuleBlocks(
  css: string,
  atRuleStartRe: RegExp
): { css: string; removed: boolean } {
  let result = css;
  let removed = false;
  while (true) {
    atRuleStartRe.lastIndex = 0;
    const match = atRuleStartRe.exec(result);
    if (!match) break;
    const startIdx = match.index;
    const openBraceIdx = result.indexOf("{", startIdx);
    if (openBraceIdx === -1) {
      result = result.slice(0, startIdx);
      removed = true;
      break;
    }
    let depth = 0;
    let endIdx = openBraceIdx;
    for (let i = openBraceIdx; i < result.length; i++) {
      if (result[i] === "{") depth += 1;
      else if (result[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
    if (depth > 0) endIdx = result.length;
    result = result.slice(0, startIdx) + result.slice(endIdx);
    removed = true;
  }
  return { css: result, removed };
}

/**
 * Sanitizes user-imported custom theme CSS (Phase 2) so it strictly inherits
 * Phase 1 preview isolation & WeChat allowlist boundaries:
 * - Blocks </style> tag breakout
 * - Strips @import, @font-face, @media, @keyframes, url(...), expression(...), javascript:, behavior, -moz-binding
 * - Strips WeChat-incompatible position, float, and display:grid rules
 */
export function sanitizeCustomThemeCss(rawCss: string): {
  css: string;
  strippedWarnings: string[];
} {
  const input = String(rawCss ?? "");
  if (Buffer.byteLength(input, "utf8") > MAX_CUSTOM_CSS_BYTES) {
    throw new Error("自定义主题 CSS 体积超过 50KB 上限。");
  }

  const strippedWarnings: string[] = [];
  let css = input.replace(/\/\*[\s\S]*?\*\//g, "");

  const nestedAtRules: Array<{ pattern: RegExp; label: string }> = [
    { pattern: /@media\b/gi, label: "已移除 @media 媒体查询规则（微信编辑器不支持）" },
    {
      pattern: /@(?:-webkit-|-moz-|-o-)?keyframes\b/gi,
      label: "已移除 @keyframes 动画规则（微信编辑器不支持）",
    },
    { pattern: /@font-face\b/gi, label: "已移除 @font-face 外部字体加载规则" },
  ];

  for (const r of nestedAtRules) {
    const out = stripNestedAtRuleBlocks(css, r.pattern);
    if (out.removed) {
      strippedWarnings.push(r.label);
      css = out.css;
    }
  }

  const rules: Array<{ pattern: RegExp; label: string }> = [
    { pattern: /<\/?\s*style[^>]*>/gi, label: "已移除非法 <style> 标签逃逸片段" },
    { pattern: /@import\b[^;]*;?/gi, label: "已移除 @import 外部样式引用" },
    { pattern: /url\s*\([^)]*\)/gi, label: "已移除 CSS url(...) 外部或内联资源引用" },
    { pattern: /expression\s*\([^)]*\)/gi, label: "已移除不安全的 CSS expression(...)" },
    { pattern: /javascript\s*:/gi, label: "已移除 javascript: 协议" },
    { pattern: /(?:behavior|-moz-binding)\s*:[^;}]*;?/gi, label: "已移除不安全的脚本绑定属性" },
    { pattern: /\bposition\s*:[^;}]*;?/gi, label: "已移除 position 定位属性（微信编辑器不支持）" },
    { pattern: /\bfloat\s*:[^;}]*;?/gi, label: "已移除 float 浮动属性（微信编辑器不支持）" },
    {
      pattern: /\bdisplay\s*:\s*(?:inline-)?grid\b[^;}]*;?/gi,
      label: "已移除 display: grid 布局属性（微信编辑器不支持）",
    },
  ];

  for (const r of rules) {
    if (r.pattern.test(css)) {
      strippedWarnings.push(r.label);
      css = css.replace(r.pattern, "");
    }
  }

  return {
    css: css.trim(),
    strippedWarnings,
  };
}
