import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { saveImageBufferAsAsset } from "@/lib/assets";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    if (req.headers.get("content-type")?.split(";")[0].trim() === "application/json") {
      const body = await req.json();
      const page = body?.page;
      if (body?.action !== "list" || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
        return NextResponse.json({ error: "素材分页参数错误。" }, { status: 400 });
      }
      // Never expose local paths, signed source URLs or per-account upload caches.
      const rows = getDb().prepare(`SELECT id, mime_type AS mimeType, byte_size AS byteSize, created_at AS createdAt
        FROM assets WHERE available = 1 ORDER BY created_at DESC, rowid DESC LIMIT 13 OFFSET ?`)
        .all((page - 1) * 12);
      return NextResponse.json({ items: rows.slice(0, 12), hasMore: rows.length > 12 });
    }
    const formData = await req.formData();
    const file = formData.get("file");
    const draftId = formData.get("draftId");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "请上传有效的图片文件。" }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const asset = saveImageBufferAsAsset({
      buffer,
      draftId: typeof draftId === "string" && draftId ? draftId : null,
      sourceType: "local_upload",
      sourceRef: file.name,
    });

    return NextResponse.json({
      asset,
      assetRef: `asset://${asset.id}`,
      previewUrl: `/api/assets/${asset.id}`,
    });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
