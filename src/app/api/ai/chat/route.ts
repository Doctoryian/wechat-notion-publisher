import { NextRequest, NextResponse } from "next/server";
import { clearAiChatMessages, getDraft, listAiChatMessages } from "@/lib/db";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

export async function GET(req: NextRequest) {
  const err = validateLocalRequest(req, false);
  if (err) return err;

  const draftId = req.nextUrl.searchParams.get("draftId")?.trim() ?? "";
  if (!draftId) {
    return NextResponse.json({ error: "缺少 draftId 参数。" }, { status: 400 });
  }
  if (!getDraft(draftId)) {
    return NextResponse.json({ error: "草稿不存在。" }, { status: 404 });
  }
  return NextResponse.json({ messages: listAiChatMessages(draftId, 100) });
}

export async function DELETE(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const draftId = req.nextUrl.searchParams.get("draftId")?.trim() ?? "";
    if (!draftId) {
      return NextResponse.json({ error: "缺少 draftId 参数。" }, { status: 400 });
    }
    if (!getDraft(draftId)) return NextResponse.json({ error: "草稿不存在。" }, { status: 404 });
    const deleted = clearAiChatMessages(draftId);
    return NextResponse.json({ ok: true, deleted });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
