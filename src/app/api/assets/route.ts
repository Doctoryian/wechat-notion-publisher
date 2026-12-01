import { NextRequest, NextResponse } from "next/server";
import { saveImageBufferAsAsset } from "@/lib/assets";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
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
