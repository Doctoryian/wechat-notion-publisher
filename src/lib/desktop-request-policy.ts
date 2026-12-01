import { type NextRequest, NextResponse } from "next/server";

// The packaged workbench's managed loopback access boundary.
const HEADER = "x-workbench-preview-session";
const LOCAL_READ = new Set(["/api/session", "/api/settings", "/api/drafts", "/api/themes", "/api/publish"]);
const LOCAL_POST = new Set(["/api/drafts", "/api/assets", "/api/render"]);

export function desktopRequestPolicy(request: NextRequest) {
  const token = process.env.APP_PREVIEW_SESSION;
  const port = process.env.PORT;
  const host = request.headers.get("host");
  const method = request.method;
  const origin = request.headers.get("origin");
  const api = request.nextUrl.pathname;
  const read = method === "GET" || method === "HEAD";
  if (!token || !port || host !== "127.0.0.1:" + port || request.headers.get(HEADER) !== token ||
    (!read && origin !== "http://" + host)) {
    return NextResponse.json({ error: "只有受管桌面窗口可访问本机服务。" }, { status: 403 });
  }
  const draftItem = /^\/api\/drafts\/[a-z0-9_-]+$/i.test(api);
  const assetItem = /^\/api\/assets\/[a-z0-9_-]+$/i.test(api);
  // The settings route enforces its own action allowlist after CSRF validation.
  const desktopSettings = api === "/api/settings" && process.env.APP_DESKTOP_CREDENTIALS_ONLY === "1";
  const allowed = (read && (LOCAL_READ.has(api) || draftItem || assetItem)) ||
    (method === "POST" && (LOCAL_POST.has(api) || desktopSettings)) ||
    (draftItem && (method === "PATCH" || method === "DELETE"));
  if (!allowed) {
    return NextResponse.json({ error: "离线桌面预览不支持此操作。" }, { status: 403 });
  }
  return NextResponse.next();
}
