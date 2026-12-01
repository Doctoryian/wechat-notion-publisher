let cachedCsrfToken: string | null = null;

export async function getCsrfToken(): Promise<string> {
  if (cachedCsrfToken) return cachedCsrfToken;
  const res = await fetch("/api/session", { cache: "no-store" });
  if (!res.ok) {
    throw new Error("无法获取本地会话 CSRF 令牌");
  }
  const data = (await res.json()) as { csrfToken: string };
  cachedCsrfToken = data.csrfToken;
  return cachedCsrfToken;
}

export async function apiJson<T>(
  url: string,
  init: RequestInit = {}
): Promise<{ status: number; ok: boolean; data: T }> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  if (method !== "GET" && method !== "HEAD") {
    const token = await getCsrfToken();
    headers.set("x-workbench-csrf", token);
    if (!(init.body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
  }
  const res = await fetch(url, { ...init, headers });
  const data = (await res.json()) as T;
  return { status: res.status, ok: res.ok, data };
}
