import { NextRequest, NextResponse } from "next/server";
import { importNotionDraft } from "@/lib/notion-import";
import {
  createDraft,
  getDraft,
  getNotionSourceWithToken,
  listDrafts,
} from "@/lib/db";
import { validateLocalApiV1Request } from "@/lib/local-api-auth";
import {
  classifyNotionError,
  createOfficialNotionAdapter,
  extractNotionPageId,
} from "@/lib/notion";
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
      const result = await importNotionDraft(ntn, client, pageId, rawInput, Boolean(body.fromDatabase));
      if ("existingDraft" in result) {
        return NextResponse.json({ error: "这个页面已经导入过。", ...result }, { status: 409 });
      }
      return NextResponse.json(result, { status: 201 });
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
