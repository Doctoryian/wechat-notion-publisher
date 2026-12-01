import { NextRequest, NextResponse } from "next/server";
import { downloadAndSaveRemoteAsset } from "@/lib/assets";
import {
  createDraft,
  getDraft,
  getNotionSourceWithToken,
  listDrafts,
} from "@/lib/db";
import { validateLocalApiV1Request } from "@/lib/local-api-auth";
import {
  classifyNotionError,
  convertNotionBlocksToMarkdown,
  createOfficialNotionAdapter,
  extractNotionPageId,
  extractPageMetadata,
} from "@/lib/notion";
import { redactSecrets } from "@/lib/security";
import type { ThemeId } from "@/lib/types";

export async function GET(req: NextRequest) {
  const err = validateLocalApiV1Request(req);
  if (err) return err;

  const id = req.nextUrl.searchParams.get("id");
  if (id) {
    const draft = getDraft(id);
    if (!draft) {
      return NextResponse.json({ error: "草稿不存在" }, { status: 404 });
    }
    return NextResponse.json({ draft });
  }

  return NextResponse.json({ drafts: listDrafts() });
}

export async function POST(req: NextRequest) {
  const err = validateLocalApiV1Request(req);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "create_local");

    if (action === "create_local") {
      const draft = createDraft({
        sourceType: "local",
        title: body.title ? String(body.title) : "脚本创建本地草稿",
        author: body.author ? String(body.author) : "",
        digest: body.digest ? String(body.digest) : "",
        coverAssetId: body.coverAssetId ? String(body.coverAssetId) : null,
        markdown: body.markdown ? String(body.markdown) : "",
        themeId: (body.themeId ? String(body.themeId) : "wechat-green") as ThemeId,
        externalLinksAsFootnotes: Boolean(body.externalLinksAsFootnotes),
      });
      return NextResponse.json({ draft }, { status: 201 });
    }

    if (action === "import_notion_page") {
      const sourceId = String(body.sourceId ?? "");
      const ntn = getNotionSourceWithToken(sourceId);
      if (!ntn) {
        return NextResponse.json(
          { error: "Notion 来源不存在或未配置 Token。" },
          { status: 400 }
        );
      }
      const rawInput = String(body.pageUrlOrId ?? "").trim();
      const pageId = extractNotionPageId(rawInput);
      if (!pageId) {
        return NextResponse.json(
          { error: "无效的 Notion 页面链接或 ID。" },
          { status: 400 }
        );
      }

      const client = createOfficialNotionAdapter(ntn.token);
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
          const asset = await downloadAndSaveRemoteAsset({
            url: meta.coverUrl,
            sourceType: "notion_file",
            sourceRef: `notion_cover:${pageId}`,
          });
          coverAssetId = asset.id;
        } catch (coverErr) {
          warnings.push({
            code: "IMAGE_EXPIRED",
            message: `Notion 封面图下载失败：${redactSecrets((coverErr as Error).message)}`,
            location: "cover",
            blocking: false,
          });
        }
      }

      const fromDatabase = Boolean(body.fromDatabase);
      const draft = createDraft({
        sourceType: fromDatabase ? "notion_db" : "notion_page",
        sourceRef: {
          notionSourceId: ntn.source.id,
          pageId,
          pageUrl: String(page.url ?? rawInput),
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

    return NextResponse.json({ error: `未知草稿操作: ${action}` }, { status: 400 });
  } catch (e) {
    const classified = classifyNotionError(e);
    const status =
      classified.kind === "isolated_blocked"
        ? 403
        : classified.kind === "not_found_or_unauthorized"
          ? 404
          : 400;
    return NextResponse.json({ error: classified.message }, { status });
  }
}
