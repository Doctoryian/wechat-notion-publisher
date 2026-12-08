import { type NextRequest, NextResponse } from "next/server";
import { getPublishOperation, getWechatAccountCredentials } from "@/lib/db";
import { isDesktopProduct } from "@/lib/desktop-mode";
import { getReconciliationWechatCredentials } from "@/lib/publisher";
import { redactSecrets, validateLocalRequest } from "@/lib/security";
import { listWechatDrafts } from "@/lib/wechat";

/**
 * Read-only WeChat draft box list (cgi-bin/draft/batchget).
 * Never edits, updates, or deletes online drafts (Section 5.1 & R07).
 */
export async function GET(req: NextRequest) {
  // A desktop provider read must be issued by the UI, not by embedded markup.
  const err = validateLocalRequest(req, isDesktopProduct());
  if (err) return err;

  const accountId = req.nextUrl.searchParams.get("accountId") ?? "";
  const operationId = req.nextUrl.searchParams.get("operationId");
  const offset = Math.max(0, Number(req.nextUrl.searchParams.get("offset") ?? 0));
  const count = Math.min(20, Math.max(1, Number(req.nextUrl.searchParams.get("count") ?? 10)));

  const operation = operationId === null ? null : getPublishOperation(operationId);
  if (operationId !== null && !operation) {
    return NextResponse.json({ error: "核对操作不存在。" }, { status: 404 });
  }
  const creds = operation
    ? getReconciliationWechatCredentials(operation)
    : getWechatAccountCredentials(accountId);
  if (!creds) {
    return NextResponse.json(
      { error: operation
        ? "原操作的公众号 AppID 已变更或不可用，请到原账号后台人工核对。"
        : "目标公众号账号不存在或尚未配置 AppSecret。" },
      { status: operation ? 409 : 400 }
    );
  }

  try {
    const data = await listWechatDrafts(
      {
        accountId: creds.id,
        appId: creds.appId,
        appSecret: creds.appSecret,
      },
      { offset, count, noContent: !operation }
    );
    return NextResponse.json({
      accountId: creds.id,
      accountName: creds.name,
      readOnly: true,
      ...data,
      ...(operation ? { items: data.items.map(item => ({
        media_id: item.media_id,
        update_time: item.update_time,
        content: { news_item: (item.content?.news_item ?? []).map(article => ({ title: article.title })) },
      })) } : {}),
    });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 502 }
    );
  }
}
