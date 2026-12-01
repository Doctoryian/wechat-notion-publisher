import { NextRequest, NextResponse } from "next/server";
import { readAssetBuffer } from "@/lib/assets";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const err = validateLocalRequest(req, false);
  if (err) return err;

  const { id } = await context.params;
  if (!/^[a-zA-Z0-9_\-]+$/.test(id)) {
    return NextResponse.json({ error: "无效的资源 ID" }, { status: 400 });
  }

  try {
    const { asset, buffer } = readAssetBuffer(id);
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": asset.mimeType,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 404 }
    );
  }
}
