import { createDraft, draftContent, getDb, getDraft } from "./db";
import { LibraryConflict } from "./draft-management";
import type { DraftWarning, LocalDraft } from "./types";

type Body = Record<string, unknown>;
type Content = ReturnType<typeof draftContent>;

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function requireSession(body: Body) {
  const { session, seq } = body;
  if (typeof session !== "string" || !/^[a-f0-9-]{36}$/i.test(session) || !positive(seq)) {
    throw new Error("恢复窗口或编辑序号无效。");
  }
  return { session, seq };
}

// Count UTF-8 text, not its escaped JSON representation. A file full of
// line breaks must have the same size limit at import, checkpoint and export.
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function validateDraftContent(input: unknown): Content {
  if (!input || typeof input !== "object") throw new Error("缺少文章内容。");
  const content = draftContent(input as LocalDraft);
  const { title, author, digest, coverAssetId, markdown, htmlRefined, activeMode, themeId,
    themePrimaryColor, themeFontSize, externalLinksAsFootnotes } = content;
  if (![title, author, digest, markdown].every((field) => typeof field === "string") ||
      !(htmlRefined === null || typeof htmlRefined === "string") ||
      !(activeMode === "markdown" || (activeMode === "html" && htmlRefined !== null)) ||
      !(coverAssetId === null || (typeof coverAssetId === "string" && /^asset_[0-9a-f]{20}$/.test(coverAssetId))) ||
      typeof themeId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(themeId) ||
      typeof themePrimaryColor !== "string" || !/^#[a-fA-F0-9]{3,8}$/.test(themePrimaryColor) ||
      !Number.isInteger(themeFontSize) || themeFontSize < 10 || themeFontSize > 32 ||
      typeof externalLinksAsFootnotes !== "boolean" || Buffer.byteLength(markdown) + Buffer.byteLength(htmlRefined ?? "") > MAX_BODY_BYTES ||
      Buffer.byteLength(title) + Buffer.byteLength(author) + Buffer.byteLength(digest) > 64 * 1024) {
    throw new Error("稿件格式、图片、主题参数无效或单篇超过 8 MB。");
  }
  return content;
}

// A retired row is a watermark, not recoverable content. A late checkpoint must
// never resurrect edits explicitly saved or discarded by the same window.
function checkpoint(draft: Pick<LocalDraft, "id" | "revision">, body: Body, retire: boolean) {
  const { session, seq } = requireSession(body);
  const base = retire ? draft.revision : body.baseRevision;
  if (!positive(base) || base > draft.revision) throw new Error("恢复基准版本无效。");
  const content = retire ? null : JSON.stringify(validateDraftContent(body.content));
  const db = getDb();
  db.prepare(`INSERT INTO draft_recovery (draft_id, session_id, seq, base_revision, captured_at, content_json)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (draft_id, session_id) DO UPDATE SET
      seq = excluded.seq, base_revision = excluded.base_revision, captured_at = excluded.captured_at,
      content_json = excluded.content_json
    WHERE excluded.seq > draft_recovery.seq OR
      (excluded.seq = draft_recovery.seq AND excluded.content_json IS NULL)`)
    .run(draft.id, session, seq, base, new Date().toISOString(), content);
  db.prepare("DELETE FROM draft_recovery WHERE content_json IS NULL AND captured_at < ?")
    .run(new Date(Date.now() - 7 * 86400000).toISOString());
  return { ok: true };
}

/** An already open editor may save its own in-memory text, not read a deleted document. */
export function editorCopySource(id: string, revision: unknown) {
  const row = getDb().prepare("SELECT revision, trashed_at, warnings_json FROM drafts WHERE id = ?").get(id);
  if (!row || !positive(revision) || revision > Number(row.revision) || (row.trashed_at && revision === row.revision)) {
    throw new LibraryConflict("未能核对原稿版本。请保留当前输入，检查文章库和回收站。");
  }
  return { warnings: JSON.parse(String(row.warnings_json)) as DraftWarning[] };
}

export function draftVersions(body: Body) {
  const id = typeof body.draftId === "string" ? body.draftId : "";
  const db = getDb();
  if (body.action === "checkpoint" || body.action === "retire_checkpoint") {
    // A competing window can recycle an article mid-edit. Only the separate
    // recovery journal may be written; the original remains inaccessible.
    const row = db.prepare("SELECT revision, trashed_at FROM drafts WHERE id=?").get(id);
    if (!row || (row.trashed_at && body.action === "checkpoint" && body.baseRevision === row.revision)) {
      throw new LibraryConflict("原稿不存在或已回收。");
    }
    return checkpoint({ id, revision: Number(row.revision) }, body, body.action === "retire_checkpoint");
  }
  const draft = getDraft(id);
  if (!draft) throw new LibraryConflict("文章不存在或已移入回收站，请先恢复原稿。");
  if (body.action === "versions") {
    const versions = db.prepare(`SELECT revision, saved_at AS savedAt,
      substr(json_extract(content_json, '$.title'),1,120) AS title FROM draft_history
      WHERE draft_id = ? ORDER BY revision DESC LIMIT 30`).all(id);
    const recoveries = db.prepare(`SELECT session_id AS session, seq, base_revision AS revision,
      captured_at AS savedAt, substr(json_extract(content_json, '$.title'),1,120) AS title
      FROM draft_recovery WHERE draft_id = ? AND content_json IS NOT NULL ORDER BY captured_at DESC`).all(id);
    return { versions, recoveries };
  }

  const recovery = body.session !== undefined ? requireSession(body) : null;
  if (!recovery && !positive(body.revision)) throw new Error("未选择有效的历史版本。");
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = recovery
      ? db.prepare("SELECT content_json FROM draft_recovery WHERE draft_id = ? AND session_id = ? AND seq = ?")
          .get(id, recovery.session, recovery.seq)
      : db.prepare("SELECT content_json FROM draft_history WHERE draft_id = ? AND revision = ?")
          .get(id, Number(body.revision));
    if (!row?.content_json) throw new LibraryConflict("记录已变化，请刷新后选择。");
    const content = JSON.parse(String(row.content_json)) as Content;
    if (body.action === "version_preview") {
      db.exec("COMMIT");
      return { content };
    }
    if (body.action !== "version_copy") throw new Error("未知版本操作。");
    const copy = createDraft({ ...content, warnings: draft.warnings, title: (content.title || "未命名") + "（恢复副本）" });
    if (recovery) checkpoint(draft, body, true);
    db.exec("COMMIT");
    return { id: copy.id };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
