import { createDraft, getDb, getDraft, OPEN_WRITEBACK_SQL, rememberDraftVersion } from "./db";
import type { DraftSelection } from "./types";

export class LibraryConflict extends Error {}

function textField(value: unknown, max: number): string {
  if (typeof value !== "string" || value.trim().length > max || Array.from(value).some((c) => c.charCodeAt(0) < 32)) {
    throw new Error("名称过长或包含无效字符。");
  }
  return value.trim();
}

export function normalizeLabels(category: unknown, tags: unknown) {
  if (!Array.isArray(tags) || tags.length > 12) throw new Error("每篇文章最多 12 个标签。");
  return {
    category: textField(category, 32),
    tags: [...new Set(tags.map((tag) => textField(tag, 24)).filter(Boolean))],
  };
}

export function readSelection(value: unknown): DraftSelection[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50) {
    throw new Error("请一次选择 1 到 50 篇文章。");
  }
  const ids = new Set<string>();
  return value.map((ref) => {
    if (!ref || typeof ref.id !== "string" || !/^draft_[a-f0-9]{20}$/.test(ref.id) ||
        ids.has(ref.id) || !Number.isSafeInteger(ref.revision) || ref.revision < 1) {
      throw new Error("稿件选择已失效，请重新选择。");
    }
    ids.add(ref.id);
    return { id: ref.id, revision: ref.revision };
  });
}

export function manageDrafts(body: Record<string, unknown>) {
  const { operation } = body;
  const items = readSelection(body.items);
  if (operation === "rename" && items.length !== 1) throw new Error("一次只能重命名一篇。");
  const title = operation === "rename" ? textField(body.title, 220) : "";
  if (operation === "rename" && !title) throw new Error("请输入新标题。");
  const labels = operation === "organize" ? normalizeLabels(body.category, body.tags) : null;
  const db = getDb();
  const copies: string[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    const now = new Date().toISOString();
    for (const { id, revision } of items) {
      const row = db.prepare("SELECT revision, trashed_at, category, tags_json FROM drafts WHERE id = ?").get(id);
      if (!row || row.revision !== revision || Boolean(row.trashed_at) !== (operation === "restore")) {
        throw new LibraryConflict("稿件状态已变化，本次未修改任何文章。请刷新列表后重试。");
      }
      switch (operation) {
        case "copy": {
          const draft = getDraft(id)!;
          const copy = createDraft({ ...draft, title: (draft.title || "未命名") + "（副本）", sourceType: "local", sourceRef: null });
          db.prepare("UPDATE drafts SET category = ?, tags_json = ? WHERE id = ?").run(row.category, row.tags_json, copy.id);
          copies.push(copy.id);
          continue;
        }
        case "rename":
          rememberDraftVersion(getDraft(id)!);
          db.prepare("UPDATE drafts SET title = ?, updated_at = ? WHERE id = ?").run(title, now, id);
          break;
        case "pin":
          if (typeof body.pinned !== "boolean") throw new Error("请选择置顶或取消置顶。");
          db.prepare("UPDATE drafts SET pinned = ? WHERE id = ?").run(body.pinned ? 1 : 0, id);
          break;
        case "organize":
          db.prepare("UPDATE drafts SET category = ?, tags_json = ? WHERE id = ?")
            .run(labels!.category, JSON.stringify(labels!.tags), id);
          break;
        case "trash": {
          const blocked = db.prepare(`SELECT 1 FROM publish_operations WHERE draft_id = ? AND (
            status IN ('preparing_assets','sending','draft_created')
            OR (status = 'pending_verification' AND reconciliation_action IS NULL)
            OR ${OPEN_WRITEBACK_SQL}
          ) LIMIT 1`).get(id);
          if (blocked) throw new LibraryConflict("有文章正在推稿、待核对或待补回写。请先打开推稿记录处理，本次未移入回收站。");
          db.prepare("UPDATE drafts SET trashed_at = ? WHERE id = ?").run(now, id);
          break;
        }
        case "restore":
          db.prepare("UPDATE drafts SET trashed_at = NULL WHERE id = ?").run(id);
          break;
        default:
          throw new Error("未知文章管理操作。");
      }
      // Invalidate stale editor saves and pending publish confirmations, even after restore.
      db.prepare("UPDATE drafts SET revision = revision + 1 WHERE id = ?").run(id);
    }
    db.exec("COMMIT");
    return { ok: true, count: items.length, copies };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
