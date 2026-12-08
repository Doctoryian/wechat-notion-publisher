import path from "node:path";
import fs from "node:fs";
import { isDesktopCredentialsOnly, isDesktopProduct } from "./desktop-mode";

export { isDesktopCredentialsOnly } from "./desktop-mode";

export class IsolatedNetworkBlockedError extends Error {
  readonly url: string;
  constructor(url: string, reason?: string) {
    super(
      reason ??
        `[ISOLATION] Outbound request blocked in isolated test mode: ${url}`
    );
    this.name = "IsolatedNetworkBlockedError";
    this.url = url;
  }
}

export function isIsolatedTestMode(): boolean {
  const isolated = process.env.APP_ISOLATED_TEST === "1";
  if (isolated && isDesktopCredentialsOnly()) {
    throw new Error("桌面凭据模式不能启用模拟凭据。");
  }
  return isolated;
}

/**
 * Returns optional local mock base URL strictly when APP_ISOLATED_TEST=1.
 * Never active outside isolated test mode.
 */
export function getIsolatedMockBaseUrl(
  service: "wechat" | "notion"
): string | undefined {
  if (!isIsolatedTestMode()) return undefined;
  const raw =
    service === "wechat"
      ? process.env.APP_MOCK_WECHAT_BASE_URL
      : process.env.APP_MOCK_NOTION_BASE_URL;
  const trimmed = raw?.trim();
  return trimmed ? trimmed.replace(/\/$/, "") : undefined;
}

/**
 * Resolves the data directory.
 * In isolated tests or either desktop mode:
 * - APP_DATA_DIR MUST be explicitly set.
 * - It MUST NOT point inside the project's default `data/` directory.
 */
export function getDataDir(): string {
  const defaultWorkspaceData = path.resolve(process.cwd(), "data");
  const isolated = isIsolatedTestMode();
  if (isolated || isDesktopCredentialsOnly() || isDesktopProduct()) {
    const configured = process.env.APP_DATA_DIR?.trim();
    if (!configured) {
      throw new Error(isolated
        ? "[ISOLATION] APP_ISOLATED_TEST=1 requires explicit APP_DATA_DIR."
        : "桌面模式需要独立的 APP_DATA_DIR。");
    }
    const resolved = path.resolve(configured);
    const relative = path.relative(defaultWorkspaceData, resolved);
    if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
      throw new Error(
        "[ISOLATION] APP_DATA_DIR must not point to the real workspace data directory."
      );
    }
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  }
  const configured = process.env.APP_DATA_DIR?.trim();
  const dir = configured ? path.resolve(configured) : defaultWorkspaceData;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getAssetsDir(): string {
  const dir = path.join(getDataDir(), "assets");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Desktop builds and isolated tests never import ambient WeChat credentials.
 */
export function getEnvFallbackWechatCredentials(): {
  appId: string;
  appSecret: string;
} | null {
  if (isIsolatedTestMode() || isDesktopCredentialsOnly() || isDesktopProduct()) {
    return null;
  }
  const appId = process.env.WECHAT_APPID?.trim();
  const appSecret = process.env.WECHAT_APPSECRET?.trim();
  if (appId && appSecret) {
    return { appId, appSecret };
  }
  return null;
}

/**
 * Guarded fetch wrapper:
 * In APP_ISOLATED_TEST=1, blocks any outbound URL unless its origin is explicitly listed
 * in APP_ALLOWED_MOCK_ORIGINS (comma-separated, e.g. "http://127.0.0.1:4567").
 */
export function assertIsolatedMockOrigin(input: string | URL, customFetch?: typeof fetch): boolean {
  if (isDesktopCredentialsOnly()) {
    throw new IsolatedNetworkBlockedError(String(input), "桌面凭据预览为离线模式，不允许出站请求。");
  }
  if (!isIsolatedTestMode() || customFetch) return false;
  const blocked = () => new IsolatedNetworkBlockedError(String(input), "[ISOLATION] 未放行的本机模拟请求");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw blocked();
  }
  const allowed = (process.env.APP_ALLOWED_MOCK_ORIGINS ?? "").split(",").map(origin => origin.trim());
  if (
    url.protocol !== "http:" ||
    (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") ||
    url.username || url.password ||
    !allowed.includes(url.origin)
  ) {
    throw blocked();
  }
  return true;
}

export async function guardedFetch(
  input: string | URL,
  init?: RequestInit,
  customFetch?: typeof fetch
): Promise<Response> {
  const localMock = assertIsolatedMockOrigin(input, customFetch);
  // A simulated service must not silently redirect a request outside the allowlist.
  const options = localMock && init?.redirect !== "manual" ? { ...init, redirect: "error" as const } : init;
  return (customFetch ?? fetch)(String(input), options);
}
