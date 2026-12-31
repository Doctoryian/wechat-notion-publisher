import { withAssetTransaction } from "./assets";
import { createDraft, getNotionSourceWithToken, newId, notionImportConflict } from "./db";
import { convertNotionBlocksToMarkdown, extractPageMetadata, type NotionBlocksClient } from "./notion";
import { safeDownloadImage } from "./security";
import type { NotionSourceRecord } from "./types";

/** Both local and v1 routes authenticate independently before reaching this point. */
export async function importNotionDraft(
  connection: { source: NotionSourceRecord; token: string },
  client: NotionBlocksClient,
  pageId: string,
  rawLink: string,
  fromDatabase: boolean,
  copyOfDraftId?: string
) {
  const { source } = connection;
  const conflict = notionImportConflict(source.id, pageId, copyOfDraftId);
  if (conflict) return conflict;
  const page = await client.retrievePage(pageId);
  const meta = extractPageMetadata(page, source.fieldMapping);
  const images = new Map<string, { buffer: Buffer; sourceRef: string }>();
  let bytes = 0;
  async function stage(url: string, sourceRef: string) {
    const { buffer } = await safeDownloadImage(url);
    if (bytes + buffer.length > 64 * 1024 * 1024 || images.size >= 200) {
      throw new Error("本次导入的图片总量超过限制，请分篇导入或手动补图。");
    }
    bytes += buffer.length;
    const key = newId("pending");
    images.set(key, { buffer, sourceRef });
    return key;
  }
  const converted = await convertNotionBlocksToMarkdown({
    client,
    rootBlockId: pageId,
    imageFetcher: async (url, id) => "asset://" + await stage(url, "notion_block:" + id),
  });
  let coverKey: string | null = null;
  if (meta.coverUrl) {
    try {
      coverKey = await stage(meta.coverUrl, "notion_cover:" + pageId);
    } catch {
      converted.warnings.push({
        code: "IMAGE_EXPIRED", location: "cover", blocking: false,
        message: "未能导入 Notion 封面，请检查图片有效期与大小，或在编辑器内重新选择。",
      });
    }
  }

  // Do not create files for a losing concurrent request, or trust a replaced connection.
  return withAssetTransaction((save) => {
    const current = getNotionSourceWithToken(source.id);
    if (!current || current.source.updatedAt !== source.updatedAt || current.token !== connection.token) {
      throw new Error("导入期间 Notion 来源已变更，请重新选择。");
    }
    const duplicate = notionImportConflict(source.id, pageId, copyOfDraftId);
    if (duplicate) return duplicate;
    const resolved = new Map<string, string>();
    for (const [key, image] of images) {
      resolved.set(key, save({ ...image, sourceType: "notion_file" }).id);
    }
    const markdown = converted.markdown.replace(/asset:\/\/(pending_[a-f0-9]{20})/g,
      (original, key: string) => resolved.has(key) ? "asset://" + resolved.get(key) : original);
    const draft = createDraft({
      sourceType: copyOfDraftId ? "local" : fromDatabase ? "notion_db" : "notion_page",
      sourceRef: copyOfDraftId ? null : {
        notionSourceId: source.id, pageId, pageUrl: String(page.url ?? rawLink),
        databaseId: fromDatabase ? source.databaseId : undefined,
        dataSourceId: fromDatabase ? source.dataSourceId : undefined,
        lastEditedTime: meta.lastEditedTime, statusValueAtImport: meta.statusValue,
        statusProperty: source.fieldMapping.statusProperty,
        statusPropertyType: source.fieldMapping.statusPropertyType ?? "status",
      },
      title: meta.title + (copyOfDraftId ? "（本地副本）" : ""),
      author: meta.author, digest: meta.digest, markdown,
      coverAssetId: coverKey ? resolved.get(coverKey) : null, warnings: converted.warnings,
    });
    return { draft };
  });
}
