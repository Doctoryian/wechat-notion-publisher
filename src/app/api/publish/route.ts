import { NextRequest, NextResponse } from "next/server";
import { getPublishOperation, listPublishOperations, publishActivity } from "@/lib/db";
import { IsolatedNetworkBlockedError } from "@/lib/env-isolation";
import {
  executePublishOperation,
  preparePublishOperation,
  reconcilePendingOperation,
  runWritebackForOperation,
} from "@/lib/publisher";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

export async function GET(req: NextRequest) {
  const err = validateLocalRequest(req, false);
  if (err) return err;

  const query = req.nextUrl.searchParams;
  if (query.get("view") === "activity") {
    const page = Number(query.get("page") ?? "1");
    const account = query.get("accountId") ?? "";
    if (!Number.isSafeInteger(page) || page < 1 || account.length > 128) {
      return NextResponse.json({ error: "推稿记录查询条件无效。" }, { status: 400 });
    }
    return NextResponse.json(publishActivity(page, account, query.get("pending") === "1"));
  }
  const draftId = req.nextUrl.searchParams.get("draftId") ?? undefined;
  const operationId = req.nextUrl.searchParams.get("operationId") ?? undefined;

  if (operationId) {
    const op = getPublishOperation(operationId);
    if (!op) {
      return NextResponse.json({ error: "操作记录不存在" }, { status: 404 });
    }
    return NextResponse.json({ operation: op });
  }

  return NextResponse.json({ operations: listPublishOperations(draftId) });
}

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "");

    if (action === "prepare") {
      const res = await preparePublishOperation({
        draftId: String(body.draftId ?? ""),
        expectedRevision: Number(body.expectedRevision),
        accountId: String(body.accountId ?? ""),
      });
      return NextResponse.json(res);
    }

    if (action === "execute") {
      const res = await executePublishOperation({
        operationId: String(body.operationId ?? ""),
        confirmCreateNewDraft: body.confirmCreateNewDraft === true,
        confirmDegradedContent: body.confirmDegradedContent === true,
      });
      return NextResponse.json(res);
    }

    if (action === "retry_writeback") {
      const op = getPublishOperation(String(body.operationId ?? ""));
      if (!op) {
        return NextResponse.json({ error: "操作记录不存在" }, { status: 404 });
      }
      const updated = await runWritebackForOperation(op);
      return NextResponse.json({ operation: updated });
    }

    if (action === "reconcile") {
      const reconcileAction = body.reconcileAction;
      if (reconcileAction !== "link_verified_draft" && reconcileAction !== "acknowledge_risk_allow_new") {
        return NextResponse.json({ error: "无效的人工核对动作。" }, { status: 400 });
      }
      const updated = reconcilePendingOperation({
        operationId: String(body.operationId ?? ""),
        action: reconcileAction,
        verifiedWechatDraftId: typeof body.verifiedWechatDraftId === "string" ? body.verifiedWechatDraftId : undefined,
        riskAcknowledged: body.riskAcknowledged === true,
        note: typeof body.note === "string" ? body.note : "",
      });
      return NextResponse.json({ operation: updated });
    }

    return NextResponse.json({ error: `未知发布操作: ${action}` }, { status: 400 });
  } catch (e) {
    if (e instanceof IsolatedNetworkBlockedError) {
      return NextResponse.json({ error: e.message }, { status: 403 });
    }
    const msg = redactSecrets((e as Error).message);
    const status = /旧确认已失效|版本已变更|冲突/.test(msg) ? 409 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
