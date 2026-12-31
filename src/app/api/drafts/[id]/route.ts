import { NextRequest, NextResponse } from "next/server";
import { LibraryConflict, manageDrafts } from "@/lib/draft-management";
import { getDraft, updateDraftWithRevision } from "@/lib/db";
import { redactSecrets, validateLocalRequest } from "@/lib/security";
import type { EditMode, ThemeId } from "@/lib/types";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const err = validateLocalRequest(req, false);
  if (err) return err;
  const { id } = await context.params;
  const draft = getDraft(id);
  if (!draft) {
    return NextResponse.json({ error: "草稿不存在" }, { status: 404 });
  }
  return NextResponse.json({ draft });
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  const { id } = await context.params;
  try {
    const body = (await req.json()) as Record<string, unknown>;
    const expectedRevision = Number(body.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      return NextResponse.json(
        { error: "保存草稿必须提供有效的 expectedRevision 修订号。" },
        { status: 400 }
      );
    }

    const res = updateDraftWithRevision(id, expectedRevision, {
      title: body.title !== undefined ? String(body.title) : undefined,
      author: body.author !== undefined ? String(body.author) : undefined,
      digest: body.digest !== undefined ? String(body.digest) : undefined,
      coverAssetId:
        body.coverAssetId !== undefined
          ? body.coverAssetId
            ? String(body.coverAssetId)
            : null
          : undefined,
      markdown: body.markdown !== undefined ? String(body.markdown) : undefined,
      htmlRefined:
        body.htmlRefined !== undefined
          ? body.htmlRefined !== null
            ? String(body.htmlRefined)
            : null
          : undefined,
      activeMode:
        body.activeMode !== undefined
          ? (body.activeMode === "html" ? "html" : ("markdown" as EditMode))
          : undefined,
      htmlBaseRevision:
        body.htmlBaseRevision !== undefined
          ? body.htmlBaseRevision !== null
            ? Number(body.htmlBaseRevision)
            : null
          : undefined,
      themeId:
        body.themeId !== undefined ? (String(body.themeId) as ThemeId) : undefined,
      themePrimaryColor:
        body.themePrimaryColor !== undefined
          ? String(body.themePrimaryColor)
          : undefined,
      themeFontSize:
        body.themeFontSize !== undefined
          ? Number(body.themeFontSize)
          : undefined,
      externalLinksAsFootnotes:
        body.externalLinksAsFootnotes !== undefined
          ? Boolean(body.externalLinksAsFootnotes)
          : undefined,
    });

    if (!res.ok) {
      if ("notFound" in res) {
        return NextResponse.json({ error: "草稿不存在" }, { status: 404 });
      }
      return NextResponse.json(
        {
          error:
            "草稿修订号冲突：其他标签页已保存了更新版本，本次保存未覆盖数据库。",
          conflict: true,
          latest: res.latest,
        },
        { status: 409 }
      );
    }

    return NextResponse.json({ draft: res.draft });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const err = validateLocalRequest(req, true);
  if (err) return err;
  const { id } = await context.params;
  const draft = getDraft(id);
  if (!draft) return NextResponse.json({ ok: false });
  try {
    manageDrafts({ operation: "trash", items: [{ id, revision: draft.revision }] });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: redactSecrets((error as Error).message) },
      { status: error instanceof LibraryConflict ? 409 : 400 });
  }
}
