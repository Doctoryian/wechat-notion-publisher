import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { isIsolatedTestMode } from "./env-isolation";
import { deleteSecret, getSecret, hasSecret, saveSecret } from "./secret-store";
import { validateLocalRequest } from "./security";

const LOCAL_API_TOKEN_REF = "sec_local_api_v1_token";

export function hasLocalApiToken(): boolean {
  if (isIsolatedTestMode() && process.env.APP_LOCAL_API_TOKEN?.trim()) {
    return true;
  }
  return hasSecret(LOCAL_API_TOKEN_REF);
}

export function getActiveLocalApiToken(): string | null {
  if (isIsolatedTestMode() && process.env.APP_LOCAL_API_TOKEN?.trim()) {
    return process.env.APP_LOCAL_API_TOKEN.trim();
  }
  return getSecret(LOCAL_API_TOKEN_REF);
}

export function rotateLocalApiToken(): string {
  const token = `wxpub_${crypto.randomBytes(24).toString("hex")}`;
  saveSecret(token, LOCAL_API_TOKEN_REF);
  return token;
}

export function revokeLocalApiToken(): void {
  deleteSecret(LOCAL_API_TOKEN_REF);
}

/**
 * Validates OpenCode / local script requests to /api/v1/*:
 * - Strict loopback Host/Origin validation (via validateLocalRequest).
 * - Rejects any token passed in URL query string (Section 9).
 * - Requires `Authorization: Bearer <token>` matching the configured local API token using timingSafeEqual.
 */
export function validateLocalApiV1Request(req: NextRequest): NextResponse | null {
  const hostErr = validateLocalRequest(req, false);
  if (hostErr) return hostErr;

  // Reject tokens in URL query parameters (Section 9: 禁止把密钥放在 URL 或日志中)
  const forbiddenParams = ["token", "api_key", "apikey", "key", "secret", "access_token"];
  for (const param of forbiddenParams) {
    if (req.nextUrl.searchParams.has(param)) {
      return NextResponse.json(
        { error: "禁止在 URL 查询参数中传递凭据，请改用 Authorization: Bearer 请求头。" },
        { status: 400 }
      );
    }
  }

  const expected = getActiveLocalApiToken();
  if (!expected) {
    return NextResponse.json(
      { error: "本机脚本 API 令牌尚未启用，请先在工作台 /settings 中生成令牌。" },
      { status: 401 }
    );
  }

  const authHeader = req.headers.get("authorization") ?? "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return NextResponse.json(
      { error: "缺少 Authorization: Bearer 令牌。" },
      { status: 401 }
    );
  }

  const provided = match[1].trim();
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return NextResponse.json({ error: "本地 API 令牌无效或已轮换。" }, { status: 401 });
  }

  return null;
}
