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
  const write = method !== "GET" && method !== "HEAD";
  const wechatRead = url === "/api/wechat/drafts" || url.startsWith("/api/wechat/drafts?");
  if (write || wechatRead) headers.set("x-workbench-csrf", await getCsrfToken());
  if (write && !(init.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(url, { ...init, headers });
  const data = (await res.json()) as T;
  return { status: res.status, ok: res.ok, data };
}

export async function apiSseStream(
  url: string,
  body: Record<string, unknown>,
  handlers: {
    onEvent: (event: string, data: unknown) => void;
  },
  signal?: AbortSignal
): Promise<void> {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "x-workbench-csrf": await getCsrfToken(),
  });
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    let message = `请求失败 (${res.status})`;
    try {
      const payload = (await res.json()) as { error?: string };
      if (payload?.error) message = payload.error;
    } catch {
      // Fallback to status message if body is not JSON
    }
    throw new Error(message);
  }

  if (!res.body) {
    throw new Error("服务端未返回流式响应。");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const emitBlock = (rawBlock: string) => {
    const trimmed = rawBlock.trim();
    if (!trimmed) return;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const joined = dataLines.join("\n");
    let parsed: unknown = joined;
    try {
      parsed = JSON.parse(joined);
    } catch {
      // Pass raw string if non-JSON
    }
    handlers.onEvent(eventName, parsed);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? "";
      for (const block of parts) {
        emitBlock(block);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      emitBlock(buffer);
    }
  } finally {
    reader.releaseLock();
  }
}
