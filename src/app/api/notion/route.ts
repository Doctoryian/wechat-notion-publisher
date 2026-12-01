import { NextRequest, NextResponse } from "next/server";
import { downloadAndSaveRemoteAsset } from "@/lib/assets";
import { createDraft, getNotionSourceWithToken } from "@/lib/db";
import {
  classifyNotionError,
  convertNotionBlocksToMarkdown,
  createOfficialNotionAdapter,
  extractDatabaseDataSources,
  extractNotionPageId,
  extractPageMetadata,
  NotionMultiDataSourceError,
} from "@/lib/notion";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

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

      const res = await client.queryDataSource({
        dataSourceId: ntn.source.dataSourceId,
        databaseId: ntn.source.databaseId,
        filter,
        startCursor,
        pageSize: 15,
      });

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

      return NextResponse.json({
        resolvedDataSourceId: res.resolvedDataSourceId,
        items,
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

      const fromDatabase = Boolean(body.fromDatabase);
      const page = await client.retrievePage(pageId);
      const meta = extractPageMetadata(page, ntn.source.fieldMapping);

      const converted = await convertNotionBlocksToMarkdown({
        client,
        rootBlockId: pageId,
      });

      let coverAssetId: string | null = null;
      const warnings = [...converted.warnings];
      if (meta.coverUrl) {
        try {
          const coverAsset = await downloadAndSaveRemoteAsset({
            url: meta.coverUrl,
            sourceType: "notion_file",
            sourceRef: `notion_cover:${pageId}`,
          });
          coverAssetId = coverAsset.id;
        } catch (coverErr) {
          warnings.push({
            code: "IMAGE_EXPIRED",
            message: `Notion 封面图下载失败：${redactSecrets((coverErr as Error).message)}`,
            location: "cover",
            blocking: false,
          });
        }
      }

      const draft = createDraft({
        sourceType: fromDatabase ? "notion_db" : "notion_page",
        sourceRef: {
          notionSourceId: ntn.source.id,
          pageId,
          pageUrl: String(page.url ?? rawPageInput),
          databaseId: fromDatabase ? ntn.source.databaseId : undefined,
          dataSourceId: fromDatabase ? ntn.source.dataSourceId : undefined,
          lastEditedTime: meta.lastEditedTime,
          statusValueAtImport: meta.statusValue,
          statusProperty: ntn.source.fieldMapping.statusProperty,
          statusPropertyType: ntn.source.fieldMapping.statusPropertyType ?? "status",
        },
        title: meta.title,
        author: meta.author,
        digest: meta.digest,
        coverAssetId,
        markdown: converted.markdown,
        warnings,
      });

      return NextResponse.json({ draft }, { status: 201 });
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
