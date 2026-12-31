import { apiJson } from "./client-api";
import type { CreatorPreferences } from "./creator-preferences";
import type { DraftSearch, WechatAccountPublic } from "./types";

export const EMPTY_SEARCH: DraftSearch = { query: "", source: "all", category: "", tag: "", trash: false, page: 1, pageSize: 10 };
const VIEW_KEY = "wxpub_library_view";
export type LibraryTab = "local" | "notion" | "wechat";

function readSession(key: string) {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null; // Browsing does not depend on browser storage.
  }
}

export function remember(key: string, value: string) {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    return false;
  }
  return true;
}

export function rememberView(tab: LibraryTab, search: DraftSearch) {
  return remember(VIEW_KEY, JSON.stringify({ ...search, tab }));
}

export function readView(pageSize: number) {
  let saved: Record<string, unknown> = {};
  try {
    const value = JSON.parse(readSession(VIEW_KEY) || "{}");
    if (value && typeof value === "object") saved = value;
  } catch {
    saved = {};
  }
  const params = new URLSearchParams(window.location.search);
  if (params.get("tab") === "local" && params.get("view") === "all") {
    return { tab: "local" as const, search: { ...EMPTY_SEARCH, pageSize }, reset: true };
  }
  const requested = params.get("tab") ?? saved.tab;
  const tab: LibraryTab = requested === "notion" || requested === "wechat" ? requested : "local";
  const search: DraftSearch = {
    ...EMPTY_SEARCH, pageSize,
    query: typeof saved.query === "string" ? saved.query.slice(0, 256) : "",
    source: saved.source === "local" || saved.source === "notion" ? saved.source : "all",
    tag: typeof saved.tag === "string" ? saved.tag.slice(0, 24) : "",
    category: typeof saved.category === "string" ? saved.category.slice(0, 32) : "",
    trash: saved.trash === true,
    page: typeof saved.page === "number" && Number.isSafeInteger(saved.page) && saved.page > 0 ? saved.page : 1,
  };
  return { tab, search, reset: false };
}

export function draftDownloadName(title: string | undefined, markdown: boolean, day: string) {
  // A fixed prefix also keeps Windows device names (e.g. AUX, CON) safe.
  const prefix = markdown ? "文章" : "工作台稿件";
  const safe = Array.from(title ?? "")
    .filter((character) => character.charCodeAt(0) >= 32)
    .join("").replace(/[<>:"/\\|?*\u007f\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .replace(/\s+/gu, " ").replace(/^[. ]+|[. ]+$/gu, "");
  const name = Array.from(safe).slice(0, 60).join("").replace(/[. ]+$/u, "");
  return [prefix, name, day].filter(Boolean).join("-") + (markdown ? ".md" : ".json");
}

export type FileImport = {
  label: string; count: number; action: "import_text" | "restore_archive";
  body: Record<string, unknown>; preview: string; detail: string;
};

function excerpt(value: string, max: number) {
  const sample = Array.from(value.slice(0, max * 2 + 1));
  return sample.length > max ? sample.slice(0, max).join("") + "…" : value;
}

// Preview only plain strings. The archive API still validates every field and image before restoring.
export async function inspectDraftFile(file: File): Promise<FileImport> {
  const textFile = /\.(md|markdown|txt)$/i.test(file.name);
  if (!textFile && !/\.json$/i.test(file.name)) throw new Error("请选择 Markdown、TXT 或工作台 JSON 稿件包。");
  if (!file.size) throw new Error("文件为空，请选择有内容的文件。");
  const limit = textFile ? 8 : 64;
  if (file.size > limit * 1024 * 1024) throw new Error("文件过大，请选择 " + limit + " MB 以内的" + (textFile ? "文本。" : "稿件包。"));
  const bytes = await file.arrayBuffer();
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("文件不是有效的 UTF-8 文本，请转换编码后再导入。"); }
  const label = file.name;
  if (textFile) {
    if (raw.includes("\u0000") || !raw.trim()) throw new Error("文件为空或含有非文本内容，请检查文件。");
    const title = label.replace(/\.[^.]+$/, "");
    if (title.length > 255) throw new Error("文件名过长，请缩短后再导入。");
    return {
      label, count: 1, action: "import_text", body: { title, markdown: raw },
      preview: excerpt(raw, 500), detail: "正文预览 · 仅导入文字，不下载外部图片",
    };
  }
  let archive: Record<string, unknown>;
  try { archive = JSON.parse(raw); } catch { throw new Error("文件不是可读取的工作台稿件包。"); }
  if (archive?.format !== "wx-workbench-articles" || archive.version !== 1 ||
      !Array.isArray(archive.articles) || !archive.articles.length || archive.articles.length > 5000 ||
      !Array.isArray(archive.assets) || archive.assets.length > 5000) {
    throw new Error("稿件包格式、版本或篇数不受支持，请选择工作台导出的 JSON 文件。");
  }
  const previews: string[] = [];
  for (const article of archive.articles) {
    if (typeof article?.title !== "string" || typeof article.markdown !== "string" ||
        (article.activeMode !== "markdown" && article.activeMode !== "html") ||
        (article.activeMode === "html" && typeof article.htmlRefined !== "string")) {
      throw new Error("稿件包内有不完整的文章，请检查文件后重试。");
    }
    if (previews.length < 3) {
      const content = article.activeMode === "html" ? article.htmlRefined : article.markdown;
      previews.push((excerpt(article.title, 64) || "无标题文章") + "\n" + (excerpt(content, 150) || "（正文为空）"));
    }
  }
  const count = archive.articles.length;
  return {
    label, count, action: "restore_archive", body: { archive }, preview: previews.join("\n\n"),
    detail: (count > 3 ? "前 3 篇预览" : "正文预览") + " · 包含 " + archive.assets.length + " 张本地图片",
  };
}

export function preferredAccount(accounts: WechatAccountPublic[]) {
  const id = readSession("wxpub_account");
  return accounts.find((a) => a.id === id) ?? accounts.find((a) => a.isDefault) ?? accounts[0];
}

export function lastNotionSource() {
  return readSession("wxpub_notion");
}

export async function libraryAction<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = await apiJson<T & { error?: string }>("/api/drafts", {
    method: "POST", body: JSON.stringify({ ...payload, action }),
  });
  if (!res.ok) throw new Error(res.data.error ?? "未能完成本机操作，请刷新确认。");
  return res.data;
}

export async function updatePreferences(patch: Partial<CreatorPreferences>) {
  const res = await apiJson<{ creatorPreferences: CreatorPreferences; error?: string }>("/api/settings", {
    method: "POST", body: JSON.stringify({ action: "update_preferences", patch }),
  });
  if (!res.ok) throw new Error(res.data.error ?? "未能保存偏好。");
  return res.data.creatorPreferences;
}

export function readableTime(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "时间未知";
  const now = new Date();
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return date.toDateString() === now.toDateString() ? "今天 " + time :
    (date.getFullYear() === now.getFullYear() ? "" : date.getFullYear() + "/") +
    (date.getMonth() + 1) + "/" + date.getDate() + " " + time;
}
