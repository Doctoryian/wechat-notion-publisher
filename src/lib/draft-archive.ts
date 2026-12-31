import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateSync, inflateSync } from "node:zlib";
import { readAssetBuffer, withAssetTransaction } from "./assets";
import { createDraft, getCreatorPreferences, getDb, iterateArchiveDrafts } from "./db";
import { getDataDir } from "./env-isolation";
import { LibraryConflict, normalizeLabels, readSelection } from "./draft-management";
import type { DraftWarning } from "./types";
import { validateDraftContent } from "./draft-safety";
import { detectImageMimeFromMagicBytes } from "./security";

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ARTICLES = 5000;
const LIMIT_MESSAGE = "稿件包超过 64 MB 或 5000 篇，请分批选择文章导出。";
const ASSET_ID = /^asset_[a-f0-9]{20}$/;
type Content = ReturnType<typeof validateDraftContent>;
type Article = Content & { category: string; tags: string[]; pinned: boolean; blocked: boolean; degraded?: boolean };
type Archive = {
  format: "wx-workbench-articles";
  version: 1;
  createdAt: string;
  articles: Article[];
  assets: { id: string; base64: string }[];
};

function mapAssets(content: Content, map: (id: string) => string): Content {
  function replace(text: string) {
    return text.replace(/asset:\/\/([a-zA-Z0-9_-]*)/gi, (_, id: string) => {
      if (!ASSET_ID.test(id)) throw new Error("发现无效的本机图片引用，请先补图。");
      return "asset://" + map(id);
    });
  }
  return { ...content, coverAssetId: content.coverAssetId && map(content.coverAssetId),
    markdown: replace(content.markdown), htmlRefined: content.htmlRefined && replace(content.htmlRefined) };
}

function collectArchive(selection?: unknown): Archive {
  const items = selection === undefined ? undefined : readSelection(selection);
  const archive: Archive = { format: "wx-workbench-articles", version: 1, createdAt: new Date().toISOString(), articles: [], assets: [] };
  let size = 256;
  const seen = new Set<string>();
  const includeImage = (id: string) => {
    if (!seen.has(id)) {
      const { buffer } = readAssetBuffer(id);
      const base64 = buffer.toString("base64");
      size += base64.length + 80;
      if (size > MAX_BYTES) throw new Error(LIMIT_MESSAGE);
      if (seen.size >= 5000) throw new Error("稿件包图片数量超过 5000 张，请分批导出。");
      archive.assets.push({ id, base64 });
      seen.add(id);
    }
    return id;
  };
  for (const row of iterateArchiveDrafts(items)) {
    if (archive.articles.length >= MAX_ARTICLES) throw new Error(LIMIT_MESSAGE);
    const article: Article = {
      ...mapAssets(validateDraftContent(row.content), includeImage),
      ...normalizeLabels(row.category, row.tags),
      pinned: row.pinned, blocked: row.warnings.some((x) => x.blocking),
      degraded: row.warnings.some((x) => !x.blocking),
    };
    size += Buffer.byteLength(JSON.stringify(article)) + 1;
    if (size > MAX_BYTES) throw new Error(LIMIT_MESSAGE);
    archive.articles.push(article);
  }
  if (items && archive.articles.length !== items.length) throw new LibraryConflict("文章已变更，请刷新后再导出。");
  return archive;
}

function restoreArchive(input: unknown) {
  const archive = input as Archive;
  if (!archive || archive.format !== "wx-workbench-articles" || archive.version !== 1 ||
      !Array.isArray(archive.articles) || !archive.articles.length || archive.articles.length > MAX_ARTICLES ||
      !Array.isArray(archive.assets) || archive.assets.length > 5000 ||
      Buffer.byteLength(JSON.stringify(archive)) > MAX_BYTES) throw new Error("稿件包格式、版本或大小不受支持。");
  const images = new Map<string, Buffer>();
  for (const asset of archive.assets) {
    if (!asset || typeof asset.id !== "string" || !ASSET_ID.test(asset.id) || images.has(asset.id) ||
        typeof asset.base64 !== "string" || asset.base64.length > 14 * 1024 * 1024) throw new Error("图片记录无效。");
    const data = Buffer.from(asset.base64, "base64");
    if (data.length > 10 * 1024 * 1024 || data.toString("base64") !== asset.base64 || !detectImageMimeFromMagicBytes(data)) {
      throw new Error("稿件包包含无效图片。");
    }
    images.set(asset.id, data);
  }
  const used = new Set<string>();
  const normalized = archive.articles.map((raw) => {
    const content = mapAssets(validateDraftContent(raw), (id) => {
      if (!images.has(id)) throw new Error("稿件包缺少必要的本机图片。");
      used.add(id);
      return id;
    });
    if (typeof raw.pinned !== "boolean" || typeof raw.blocked !== "boolean") throw new Error("稿件标记不完整。");
    if (raw.degraded !== undefined && typeof raw.degraded !== "boolean") throw new Error("稿件降级标记无效。");
    // Old v1 exports lack this bit. Require confirmation rather than silently losing a warning.
    const warnings: DraftWarning[] = [];
    if (raw.blocked) warnings.push({ code: "IMAGE_MISSING", blocking: true, message: "原稿有未解决的内容问题，请先核对并补齐素材。" });
    if (raw.degraded !== false) warnings.push({ code: "UNSUPPORTED_BLOCK", blocking: false,
      message: raw.degraded ? "原稿含内容降级提示，请核实版式和正文完整后再确认。" : "旧稿件包缺少降级信息，请核对原文后再确认。" });
    return { content, ...normalizeLabels(raw.category, raw.tags), pinned: raw.pinned, warnings };
  });
  if (images.size !== used.size) throw new Error("稿件包包含未关联的图片。");
  return withAssetTransaction((save) => {
    const remap = new Map<string, string>();
    for (const [id, buffer] of images) remap.set(id, save({ buffer, sourceType: "local_upload" }).id);
    let firstId = "";
    const labels = getDb().prepare("UPDATE drafts SET pinned = ?, category = ?, tags_json = ? WHERE id = ?");
    for (const { content, category, tags, pinned, warnings } of normalized) {
      const draft = createDraft({
        ...mapAssets(content, (id) => remap.get(id)!),
        warnings,
      });
      firstId ||= draft.id;
      labels.run(pinned ? 1 : 0, category, JSON.stringify(tags), draft.id);
    }
    return { count: normalized.length, firstId };
  });
}

// Separate from app.db/WAL: only the latest seven automatic article snapshots.
// This is not a copy of the credentials, provider caches, chat or publishing DB.
function automatic(body: Record<string, unknown>) {
  getDb();
  const backups = new DatabaseSync(path.join(getDataDir(), "article-backups.sqlite"));
  try {
    backups.exec(`CREATE TABLE IF NOT EXISTS articles (
      day TEXT PRIMARY KEY, created_at TEXT NOT NULL, count INTEGER NOT NULL, payload BLOB NOT NULL
    )`);
    if (body.action === "backup_list") {
      return { backups: backups.prepare("SELECT day, created_at AS createdAt, count FROM articles ORDER BY day DESC LIMIT 7").all() };
    }
    if (body.action === "restore_backup") {
      if (typeof body.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)) throw new Error("请选择备份日期。");
      const row = backups.prepare("SELECT payload FROM articles WHERE day = ?").get(body.day);
      if (!(row?.payload instanceof Uint8Array)) throw new Error("备份不存在或已过期。");
      const raw = inflateSync(row.payload, { maxOutputLength: MAX_BYTES }).toString("utf8");
      return restoreArchive(JSON.parse(raw));
    }
    const now = new Date();
    const day = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    if (backups.prepare("SELECT 1 FROM articles WHERE day = ?").get(day)) return { created: false };
    const archive = collectArchive();
    if (!archive.articles.length) return { created: false };
    const payload = deflateSync(JSON.stringify(archive), { level: 1 });
    backups.exec("BEGIN IMMEDIATE");
    try {
      const result = backups.prepare("INSERT OR IGNORE INTO articles VALUES (?, ?, ?, ?)")
        .run(day, archive.createdAt, archive.articles.length, payload);
      backups.exec("DELETE FROM articles WHERE day NOT IN (SELECT day FROM articles ORDER BY day DESC LIMIT 7)");
      backups.exec("COMMIT");
      return { created: result.changes === 1 };
    } catch (e) {
      backups.exec("ROLLBACK");
      throw e;
    }
  } finally {
    backups.close();
  }
}

export function draftArchive(body: Record<string, unknown>) {
  if (body.action === "export_archive") {
    const archive = collectArchive(body.items);
    if (!archive.articles.length) throw new Error("尚无可导出的文章。");
    return { archive };
  }
  if (body.action === "restore_archive") return restoreArchive(body.archive);
  if (body.action === "daily_backup" && !getCreatorPreferences().autoBackup) return { created: false };
  return automatic(body);
}
