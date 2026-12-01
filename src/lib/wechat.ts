import crypto from "node:crypto";
import { getIsolatedMockBaseUrl, guardedFetch } from "./env-isolation";
import { redactSecrets } from "./security";
import type { WechatReadCheckCategory, WechatReadCheckStage } from "./types";

export const DEFAULT_WECHAT_BASE_URL = "https://api.weixin.qq.com";

const TOKEN_INVALID_CODES = new Set([40001, 40014, 42001]);
const TOKEN_STAGE_CREDENTIAL_CODES = new Set([40001, 40013, 40125]);
const DRAFT_LIST_UNAUTHORIZED_CODES = new Set([48001, 48004]);

export type WechatReadVerifyOutcome =
  | { ok: true; totalCount: number; itemCount: number }
  | {
      ok: false;
      stage: WechatReadCheckStage;
      category: WechatReadCheckCategory;
      errcode: number | null;
      message: string;
    };

export interface WechatCredentials {
  accountId: string;
  appId: string;
  appSecret: string;
}

export interface WechatClientOptions {
  baseUrl?: string;
  customFetch?: typeof fetch;
  timeoutMs?: number;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

const tokenCache = new Map<string, CachedToken>();
const inflightTokenRequests = new Map<string, Promise<string>>();

function resolveWechatBaseUrl(opts: WechatClientOptions): string {
  return (
    opts.baseUrl ??
    getIsolatedMockBaseUrl("wechat") ??
    DEFAULT_WECHAT_BASE_URL
  ).replace(/\/$/, "");
}

function tokenCacheKey(creds: WechatCredentials): string {
  const secretHash = crypto
    .createHash("sha256")
    .update(creds.appSecret)
    .digest("hex")
    .slice(0, 16);
  return `${creds.accountId}:${creds.appId}:${secretHash}`;
}

export function clearWechatTokenCache(accountId?: string): void {
  if (!accountId) {
    tokenCache.clear();
    inflightTokenRequests.clear();
    return;
  }
  for (const key of tokenCache.keys()) {
    if (key.startsWith(`${accountId}:`)) {
      tokenCache.delete(key);
    }
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  opts: WechatClientOptions
): Promise<Response> {
  // Keep the deadline active while the caller reads the response body.
  return guardedFetch(
    url,
    { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000) },
    opts.customFetch
  );
}

/**
 * Fetches or reuses cgi-bin/stable_token (default force_refresh=false).
 */
export async function getWechatStableToken(
  creds: WechatCredentials,
  opts: WechatClientOptions = {},
  forceRefresh = false
): Promise<string> {
  const key = tokenCacheKey(creds);
  if (!forceRefresh) {
    const cached = tokenCache.get(key);
    if (cached && cached.expiresAtMs > Date.now() + 60_000) {
      return cached.accessToken;
    }
  } else {
    tokenCache.delete(key);
  }

  const inflight = inflightTokenRequests.get(key);
  if (inflight) {
    return inflight;
  }

  const baseUrl = resolveWechatBaseUrl(opts);
  const promise = (async () => {
    const res = await fetchWithTimeout(
      `${baseUrl}/cgi-bin/stable_token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          grant_type: "client_credential",
          appid: creds.appId,
          secret: creds.appSecret,
          force_refresh: forceRefresh,
        }),
      },
      opts
    );

    const rawBody: unknown = await res.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) {
        throw new Error("获取微信 stable_token 失败：上游返回非 JSON 响应。");
      }
      throw new Error("获取微信 stable_token 失败：未能读完上游响应。");
    });

    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      throw new Error("获取微信 stable_token 失败：上游响应格式无效。");
    }

    const data = rawBody as {
      access_token?: string;
      expires_in?: number;
      errcode?: number;
      errmsg?: string;
    };

    if (!res.ok || !data.access_token) {
      throw new Error(
        `获取微信 stable_token 失败 (errcode=${data.errcode ?? res.status}): ${redactSecrets(
          String(data.errmsg ?? "unknown error")
        )}`
      );
    }

    const ttlMs = Math.max(120, Number(data.expires_in ?? 7200)) * 1000;
    tokenCache.set(key, {
      accessToken: data.access_token,
      expiresAtMs: Date.now() + ttlMs,
    });
    return data.access_token;
  })();

  inflightTokenRequests.set(key, promise);
  try {
    return await promise;
  } finally {
    inflightTokenRequests.delete(key);
  }
}

export interface WechatDraftListItem {
  media_id: string;
  update_time: number;
  content: {
    news_item: Array<{
      title: string;
      author: string;
      digest: string;
      thumb_media_id: string;
      url?: string;
    }>;
  };
}

interface RawDraftBatchPageResult {
  httpStatus: number;
  errcode?: number;
  errmsg?: string;
  totalCount?: number;
  itemCount?: number;
  items?: WechatDraftListItem[];
  invalidReason?: "http_error" | "non_json" | "read_error" | "invalid_shape";
}

async function fetchDraftBatchPageRaw(
  baseUrl: string,
  token: string,
  params: { offset?: number; count?: number; noContent?: boolean },
  opts: WechatClientOptions
): Promise<RawDraftBatchPageResult> {
  const res = await fetchWithTimeout(
    `${baseUrl}/cgi-bin/draft/batchget?access_token=${encodeURIComponent(token)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        offset: params.offset ?? 0,
        count: Math.min(20, Math.max(1, params.count ?? 10)),
        no_content: params.noContent === false ? 0 : 1,
      }),
    },
    opts
  );
  if (!res.ok) {
    return { httpStatus: res.status, invalidReason: "http_error" };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch (error: unknown) {
    return {
      httpStatus: res.status,
      invalidReason: error instanceof SyntaxError ? "non_json" : "read_error",
    };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { httpStatus: res.status, invalidReason: "invalid_shape" };
  }
  const data = body as {
    total_count?: number;
    item_count?: number;
    item?: WechatDraftListItem[];
    errcode?: number;
    errmsg?: string;
  };
  if (data.errcode !== undefined && !Number.isSafeInteger(data.errcode)) {
    return { httpStatus: res.status, invalidReason: "invalid_shape" };
  }
  if (data.errcode && data.errcode !== 0) {
    return {
      httpStatus: res.status,
      errcode: data.errcode,
      errmsg: String(data.errmsg ?? ""),
    };
  }
  const { total_count: totalCount, item_count: itemCount, item } = data;
  // Only an explicit zero page count permits an omitted entries array.
  const items = item === undefined && itemCount === 0 ? [] : item;
  if (
    typeof totalCount !== "number" ||
    !Number.isSafeInteger(totalCount) ||
    totalCount < 0 ||
    typeof itemCount !== "number" ||
    !Number.isSafeInteger(itemCount) ||
    itemCount < 0 ||
    itemCount > totalCount ||
    !Array.isArray(items) ||
    items.length !== itemCount
  ) {
    return { httpStatus: res.status, invalidReason: "invalid_shape" };
  }
  return { httpStatus: res.status, totalCount, itemCount, items };
}

/**
 * Read-only draft list query (cgi-bin/draft/batchget).
 * Safe read call: retries AT MOST ONCE on explicit token invalidation (R02).
 */
export async function listWechatDrafts(
  creds: WechatCredentials,
  params: { offset?: number; count?: number; noContent?: boolean } = {},
  opts: WechatClientOptions = {}
): Promise<{
  totalCount: number;
  itemCount: number;
  items: WechatDraftListItem[];
}> {
  const baseUrl = resolveWechatBaseUrl(opts);

  const interpretOrThrow = (result: RawDraftBatchPageResult) => {
    if (result.invalidReason === "http_error") {
      throw new Error(`读取微信草稿箱失败 (HTTP ${result.httpStatus})`);
    }
    if (result.invalidReason === "non_json") {
      throw new Error("读取微信草稿箱失败：上游返回非 JSON 响应。");
    }
    if (result.invalidReason === "read_error") {
      throw new Error("读取微信草稿箱失败：未能读完上游响应。");
    }
    if (result.invalidReason === "invalid_shape") {
      throw new Error("读取微信草稿箱失败：上游响应格式无效。");
    }
    return result;
  };

  let token = await getWechatStableToken(creds, opts, false);
  let result = interpretOrThrow(await fetchDraftBatchPageRaw(baseUrl, token, params, opts));

  if (result.errcode && TOKEN_INVALID_CODES.has(result.errcode)) {
    token = await getWechatStableToken(creds, opts, true);
    result = interpretOrThrow(await fetchDraftBatchPageRaw(baseUrl, token, params, opts));
  }

  if (result.errcode && result.errcode !== 0) {
    throw new Error(
      `读取微信草稿箱失败 (errcode=${result.errcode}): ${redactSecrets(
        String(result.errmsg ?? "")
      )}`
    );
  }

  return {
    totalCount: result.totalCount!,
    itemCount: result.itemCount!,
    items: result.items!,
  };
}

async function acquireNormalStableTokenForCheck(
  creds: WechatCredentials,
  opts: WechatClientOptions
): Promise<
  | { ok: true; accessToken: string }
  | { ok: false; category: WechatReadCheckCategory; errcode: number | null; message: string }
> {
  const key = tokenCacheKey(creds);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAtMs > Date.now() + 60_000) {
    return { ok: true, accessToken: cached.accessToken };
  }

  const baseUrl = resolveWechatBaseUrl(opts);
  let res: Response;
  try {
    res = await fetchWithTimeout(
      `${baseUrl}/cgi-bin/stable_token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          grant_type: "client_credential",
          appid: creds.appId,
          secret: creds.appSecret,
          force_refresh: false, // NEVER force_refresh in read-only connectivity check!
        }),
      },
      opts
    );
  } catch {
    return {
      ok: false,
      category: "upstream",
      errcode: null,
      message: "获取访问令牌时网络异常、超时或被本机隔离策略阻断，请检查网络与服务状态后重试。",
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      category: "upstream",
      errcode: null,
      message: `获取访问令牌时上游返回异常状态（HTTP ${res.status}），请稍后重试。`,
    };
  }

  let rawBody: unknown;
  try {
    rawBody = await res.json();
  } catch {
    return {
      ok: false,
      category: "upstream",
      errcode: null,
      message: "获取访问令牌时上游返回非 JSON 或不完整响应，请稍后重试。",
    };
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return {
      ok: false,
      category: "upstream",
      errcode: null,
      message: "获取访问令牌时上游响应格式无效，请稍后重试。",
    };
  }

  const data = rawBody as {
    access_token?: unknown;
    expires_in?: unknown;
    errcode?: unknown;
  };

  if (typeof data.access_token === "string" && data.access_token.trim()) {
    const ttlMs = Math.max(120, Number(data.expires_in ?? 7200) || 7200) * 1000;
    tokenCache.set(key, {
      accessToken: data.access_token,
      expiresAtMs: Date.now() + ttlMs,
    });
    return { ok: true, accessToken: data.access_token };
  }

  const errcode =
    typeof data.errcode === "number" && Number.isSafeInteger(data.errcode)
      ? data.errcode
      : null;

  if (errcode === 40164) {
    return {
      ok: false,
      category: "ip_whitelist",
      errcode,
      message:
        "当前公网出口 IP 不在公众号 IP 白名单内（errcode=40164）。请在微信公众平台后台手工添加本机出口 IP 后重试，本工具不会自动修改白名单。",
    };
  }

  if (errcode !== null && TOKEN_STAGE_CREDENTIAL_CODES.has(errcode)) {
    return {
      ok: false,
      category: "credentials",
      errcode,
      message: `获取访问令牌失败：AppID 或 AppSecret 无效（errcode=${errcode}），请核对微信公众平台「设置与开发 → 基本配置」后重新保存。`,
    };
  }

  return {
    ok: false,
    category: "upstream",
    errcode,
    message:
      errcode !== null
        ? `获取访问令牌阶段返回上游异常（errcode=${errcode}），请稍后重试或核对平台状态。`
        : "获取访问令牌阶段未收到有效令牌，请稍后重试。",
  };
}

/**
 * A3 read-only connectivity check:
 * - Strictly uses normal stable_token mode (`force_refresh: false`) so it NEVER invalidates
 *   tokens held by other tools sharing the same Official Account.
 * - Reuses `draft/batchget` (count=1, no_content=1) and strict response validation.
 * - Classifies errors strictly by request stage & verified WeChat errcodes; NEVER returns
 *   tokens, secrets, or raw upstream errmsg/HTML.
 */
export async function verifyWechatDraftReadAccess(
  creds: WechatCredentials,
  opts: WechatClientOptions = {}
): Promise<WechatReadVerifyOutcome> {
  const baseUrl = resolveWechatBaseUrl(opts);

  const firstToken = await acquireNormalStableTokenForCheck(creds, opts);
  if (!firstToken.ok) {
    return {
      ok: false,
      stage: "token",
      category: firstToken.category,
      errcode: firstToken.errcode,
      message: firstToken.message,
    };
  }

  const runDraftQuery = async (
    token: string
  ): Promise<RawDraftBatchPageResult | { networkError: true }> => {
    try {
      return await fetchDraftBatchPageRaw(
        baseUrl,
        token,
        { offset: 0, count: 1, noContent: true },
        opts
      );
    } catch {
      return { networkError: true };
    }
  };

  let pageRes = await runDraftQuery(firstToken.accessToken);
  if (
    !("networkError" in pageRes) &&
    pageRes.errcode !== undefined &&
    TOKEN_INVALID_CODES.has(pageRes.errcode)
  ) {
    // Evict ONLY local memory cache and re-query stable_token in normal mode (force_refresh: false)
    clearWechatTokenCache(creds.accountId);
    const secondToken = await acquireNormalStableTokenForCheck(creds, opts);
    if (!secondToken.ok) {
      return {
        ok: false,
        stage: "token",
        category: secondToken.category,
        errcode: secondToken.errcode,
        message: secondToken.message,
      };
    }
    pageRes = await runDraftQuery(secondToken.accessToken);
  }

  if ("networkError" in pageRes) {
    return {
      ok: false,
      stage: "draft_list",
      category: "upstream",
      errcode: null,
      message: "查询草稿箱列表时网络异常、超时或被本机隔离策略阻断，请稍后重试。",
    };
  }

  if (pageRes.invalidReason === "http_error") {
    return {
      ok: false,
      stage: "draft_list",
      category: "upstream",
      errcode: null,
      message: `查询草稿箱列表时上游返回异常状态（HTTP ${pageRes.httpStatus}），请稍后重试。`,
    };
  }

  if (pageRes.invalidReason === "non_json" || pageRes.invalidReason === "read_error") {
    return {
      ok: false,
      stage: "draft_list",
      category: "upstream",
      errcode: null,
      message: "查询草稿箱列表时上游返回非 JSON 或不完整响应，请稍后重试。",
    };
  }

  if (pageRes.invalidReason === "invalid_shape") {
    return {
      ok: false,
      stage: "draft_list",
      category: "upstream",
      errcode: null,
      message: "查询草稿箱列表时上游响应字段结构无效，未能确认草稿箱读取能力。",
    };
  }

  if (pageRes.errcode && pageRes.errcode !== 0) {
    if (pageRes.errcode === 40164) {
      return {
        ok: false,
        stage: "draft_list",
        category: "ip_whitelist",
        errcode: pageRes.errcode,
        message:
          "当前公网出口 IP 不在公众号 IP 白名单内（errcode=40164）。请在微信公众平台后台手工添加本机出口 IP 后重试，本工具不会自动修改白名单。",
      };
    }
    if (DRAFT_LIST_UNAUTHORIZED_CODES.has(pageRes.errcode)) {
      return {
        ok: false,
        stage: "draft_list",
        category: "unauthorized",
        errcode: pageRes.errcode,
        message: `该公众号当前未开通草稿箱读取接口权限（errcode=${pageRes.errcode}）；不承诺任意个人号/企业号可用，请以微信公众平台实际权限为准。`,
      };
    }
    if (TOKEN_INVALID_CODES.has(pageRes.errcode)) {
      return {
        ok: false,
        stage: "draft_list",
        category: "token_invalid",
        errcode: pageRes.errcode,
        message: `访问令牌在查询草稿箱时未生效（errcode=${pageRes.errcode}）；为避免影响同一公众号的其他工具，本检测不会强制刷新令牌，请稍后重试。`,
      };
    }
    return {
      ok: false,
      stage: "draft_list",
      category: "upstream",
      errcode: pageRes.errcode,
      message: `查询草稿箱列表返回上游异常（errcode=${pageRes.errcode}），请稍后重试或核对公众号平台状态。`,
    };
  }

  return {
    ok: true,
    totalCount: pageRes.totalCount!,
    itemCount: pageRes.itemCount!,
  };
}

function buildMultipartForm(
  fieldName: string,
  filename: string,
  mimeType: string,
  buffer: Buffer
): { body: Buffer; contentType: string } {
  const boundary = `----WorkbenchBoundary${crypto.randomBytes(12).toString("hex")}`;
  const header = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    "utf8"
  );
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([header, buffer, footer]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

export async function uploadWechatInlineImage(
  creds: WechatCredentials,
  file: { buffer: Buffer; mimeType: string; filename: string },
  opts: WechatClientOptions = {}
): Promise<{ url: string }> {
  const baseUrl = resolveWechatBaseUrl(opts);
  const token = await getWechatStableToken(creds, opts, false);
  const { body, contentType } = buildMultipartForm(
    "media",
    file.filename,
    file.mimeType,
    file.buffer
  );

  const res = await fetchWithTimeout(
    `${baseUrl}/cgi-bin/media/uploadimg?access_token=${encodeURIComponent(token)}`,
    {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: new Uint8Array(body),
    },
    opts
  );

  const data = (await res.json()) as {
    url?: string;
    errcode?: number;
    errmsg?: string;
  };

  if (data.errcode && data.errcode !== 0) {
    throw new Error(
      `上传正文图片失败 (errcode=${data.errcode}): ${redactSecrets(
        String(data.errmsg ?? "")
      )}`
    );
  }
  if (!data.url || !/^https?:\/\//i.test(data.url)) {
    throw new Error("微信 uploadimg 未返回有效的图片 URL。");
  }
  return { url: data.url };
}

export async function uploadWechatCoverImage(
  creds: WechatCredentials,
  file: { buffer: Buffer; mimeType: string; filename: string },
  opts: WechatClientOptions = {}
): Promise<{ mediaId: string; url?: string }> {
  const baseUrl = resolveWechatBaseUrl(opts);
  const token = await getWechatStableToken(creds, opts, false);
  const { body, contentType } = buildMultipartForm(
    "media",
    file.filename,
    file.mimeType,
    file.buffer
  );

  const res = await fetchWithTimeout(
    `${baseUrl}/cgi-bin/material/add_material?access_token=${encodeURIComponent(token)}&type=image`,
    {
      method: "POST",
      headers: { "Content-Type": contentType },
      body: new Uint8Array(body),
    },
    opts
  );

  const data = (await res.json()) as {
    media_id?: string;
    url?: string;
    errcode?: number;
    errmsg?: string;
  };

  if (data.errcode && data.errcode !== 0) {
    throw new Error(
      `上传封面素材失败 (errcode=${data.errcode}): ${redactSecrets(
        String(data.errmsg ?? "")
      )}`
    );
  }
  if (!data.media_id || !data.media_id.trim()) {
    throw new Error("微信 add_material 未返回有效的封面 media_id。");
  }
  return { mediaId: data.media_id.trim(), url: data.url };
}

export type AddDraftOutcome =
  | { kind: "created"; mediaId: string }
  | { kind: "rejected"; errcode: number; message: string }
  | { kind: "ambiguous"; message: string };

/**
 * Creates a WeChat draft via cgi-bin/draft/add.
 * ZERO automatic retries (R02 & Section 7.2).
 */
export async function addWechatDraftOnce(
  creds: WechatCredentials,
  article: {
    title: string;
    author: string;
    digest: string;
    content: string;
    thumbMediaId: string;
  },
  opts: WechatClientOptions = {}
): Promise<AddDraftOutcome> {
  const baseUrl = resolveWechatBaseUrl(opts);

  let token: string;
  try {
    token = await getWechatStableToken(creds, opts, false);
  } catch (err) {
    return {
      kind: "rejected",
      errcode: -1,
      message: redactSecrets((err as Error).message),
    };
  }

  const payload = {
    articles: [
      {
        title: article.title,
        author: article.author,
        digest: article.digest,
        content: article.content,
        thumb_media_id: article.thumbMediaId,
        need_open_comment: 0,
        only_fans_can_comment: 0,
      },
    ],
  };

  let res: Response;
  try {
    res = await fetchWithTimeout(
      `${baseUrl}/cgi-bin/draft/add?access_token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(payload),
        redirect: "error",
      },
      opts
    );
  } catch (err) {
    return {
      kind: "ambiguous",
      message: `调用 draft/add 网络异常或超时，结果未知（已禁止自动重发）：${redactSecrets(
        (err as Error).message
      )}`,
    };
  }

  let value: unknown;
  try {
    value = await res.json();
  } catch {
    return {
      kind: "ambiguous",
      message: `draft/add 返回不完整或非 JSON 响应 (HTTP ${res.status})，结果待人工核对。`,
    };
  }

  if (!res.ok || !value || typeof value !== "object" || Array.isArray(value)) {
    return {
      kind: "ambiguous",
      message: "draft/add 未收到可确认结果的成功响应，结果待人工核对。",
    };
  }

  const data = value as Record<string, unknown>;
  if (typeof data.errcode === "number" && TOKEN_INVALID_CODES.has(data.errcode) && !data.media_id) {
    clearWechatTokenCache(creds.accountId);
    return {
      kind: "rejected",
      errcode: data.errcode,
      message: `微信明确拒绝建稿 (errcode=${data.errcode}): ${redactSecrets(
        String(data.errmsg ?? "")
      )}`,
    };
  }

  if (
    (data.errcode === undefined || data.errcode === 0) &&
    typeof data.media_id === "string" &&
    data.media_id.trim()
  ) {
    return { kind: "created", mediaId: data.media_id.trim() };
  }

  return {
    kind: "ambiguous",
    message: "draft/add 未返回可确认的草稿 ID 或明确拒绝结果，结果待人工核对。",
  };
}
