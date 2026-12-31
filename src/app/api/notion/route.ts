import { NextRequest, NextResponse } from "next/server";
import { importNotionDraft } from "@/lib/notion-import";
import {
  findNotionImports,
  getNotionSourceWithToken,
} from "@/lib/db";
import {
  classifyNotionError,
  createOfficialNotionAdapter,
  extractDatabaseDataSources,
  extractNotionPageId,
  extractPageMetadata,
  NOTION_LIST_PAGE_SIZE,
  NotionMultiDataSourceError,
  readNotionListWithRetry,
} from "@/lib/notion";
import { validateLocalRequest } from "@/lib/security";
import type { ImportedDraftLink } from "@/lib/types";

function duplicateResponse(existingDraft: ImportedDraftLink | null) {
  return NextResponse.json({
    existingDraft,
    error: existingDraft ? "这个页面已经导入过。" : "关联稿已变更，请刷新列表后重新选择。",
  }, { status: 409 });
}

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "");
    const sourceId = String(body.sourceId ?? "");

    const ntn = getNotionSourceWithToken(sourceId);
    if (!ntn) {
      return NextResponse.json(
        { error: "所选 Notion 来源不存在或尚未配置 Token。" },
        { status: 400 }
      );
    }

    const client = createOfficialNotionAdapter(ntn.token);

    if (action === "resolve_database") {
      const databaseId = String(body.databaseId ?? ntn.source.databaseId ?? "").trim();
      if (!databaseId) {
        return NextResponse.json(
          { error: "请提供有效的 Notion Database ID。" },
          { status: 400 }
        );
      }
      if (!client.retrieveDatabase) {
        return NextResponse.json(
          { error: "当前 Notion 客户端不支持查询数据库元数据。" },
          { status: 500 }
        );
      }
      const db = await client.retrieveDatabase(databaseId);
      const dataSources = extractDatabaseDataSources(db);
      return NextResponse.json({ databaseId, dataSources });
    }

    if (action === "list_database") {
      const statusFilter = body.statusFilter ? String(body.statusFilter).trim() : "";
      const startCursor = body.startCursor ? String(body.startCursor) : undefined;
      const mapping = ntn.source.fieldMapping;

      let filter: Record<string, unknown> | undefined = undefined;
      if (statusFilter && mapping.statusProperty) {
        const propType = mapping.statusPropertyType ?? "status";
        filter =
          propType === "status"
            ? { property: mapping.statusProperty, status: { equals: statusFilter } }
            : { property: mapping.statusProperty, select: { equals: statusFilter } };
      }

      if (!client.queryDataSource) {
        return NextResponse.json(
          { error: "当前 Notion 客户端不支持数据源查询。" },
          { status: 500 }
        );
      }

      const queryDataSource = client.queryDataSource;
      const res = await readNotionListWithRetry(() => queryDataSource({
        dataSourceId: ntn.source.dataSourceId,
        databaseId: ntn.source.databaseId,
        filter,
        startCursor,
        pageSize: NOTION_LIST_PAGE_SIZE,
      }));

      const items = res.results.map((page) => {
        const meta = extractPageMetadata(page, mapping);
        return {
          pageId: String(page.id ?? ""),
          url: String(page.url ?? ""),
          title: meta.title,
          statusValue: meta.statusValue,
          author: meta.author,
          lastEditedTime: meta.lastEditedTime,
        };
      });

      const imported = findNotionImports(sourceId, items.map((item) => item.pageId));
      return NextResponse.json({
        resolvedDataSourceId: res.resolvedDataSourceId,
        items: items.map((item) => ({ ...item, existingDraft: imported.get(item.pageId) })),
        hasMore: res.has_more,
        nextCursor: res.next_cursor,
      });
    }

    if (action === "import_page") {
      const rawPageInput = String(body.pageUrlOrId ?? "").trim();
      const pageId = extractNotionPageId(rawPageInput);
      if (!pageId) {
        return NextResponse.json(
          { error: "无法从输入内容中解析有效的 Notion 页面 ID，请检查链接格式。" },
          { status: 400 }
        );
      }

      const { copyOfDraftId } = body;
      if (copyOfDraftId !== undefined && (typeof copyOfDraftId !== "string" || !copyOfDraftId.trim())) {
        return NextResponse.json({ error: "请选择要保留的原稿。" }, { status: 400 });
      }
      const result = await importNotionDraft(ntn, client, pageId, rawPageInput, Boolean(body.fromDatabase), copyOfDraftId);
      if ("existingDraft" in result) return duplicateResponse(result.existingDraft);
      return NextResponse.json(result, { status: 201 });
    }

    return NextResponse.json({ error: `未知 Notion 操作: ${action}` }, { status: 400 });
  } catch (e) {
    if (e instanceof NotionMultiDataSourceError) {
      return NextResponse.json(
        { error: e.message, dataSources: e.dataSources },
        { status: 409 }
      );
    }
    const classified = classifyNotionError(e);
    const status =
      classified.kind === "isolated_blocked"
        ? 403
        : classified.kind === "not_found_or_unauthorized"
          ? 404
          : 500;
    return NextResponse.json({ error: classified.message }, { status });
  }
}
