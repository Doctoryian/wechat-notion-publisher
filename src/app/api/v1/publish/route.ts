import { NextRequest, NextResponse } from "next/server";
import { getPublishOperation } from "@/lib/db";
import { IsolatedNetworkBlockedError } from "@/lib/env-isolation";
import { validateLocalApiV1Request } from "@/lib/local-api-auth";
import {
  executePublishOperation,
  preparePublishOperation,
  reconcilePendingOperation,
  runWritebackForOperation,
} from "@/lib/publisher";
import { redactSecrets } from "@/lib/security";

/**
 * Controlled OpenCode / Script Publish API (Section 11 & 13 Phase 3):
 * - Reuses the EXACT same publisher state machine, R01 hard image gate, R02 finite retry,
 *   R03 persist-before-send, and R07 republish confirmation rules.
 * - Callers CANNOT skip draft confirmation (`userConfirmed: true` + `confirmAccountId`),
 *   account selection, or duplicate protection. Never publishes/broadcasts to followers.
 */
export async function POST(req: NextRequest) {
  const err = validateLocalApiV1Request(req);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "");

    if (action === "prepare") {
      const draftId = String(body.draftId ?? "").trim();
      const accountId = String(body.accountId ?? "").trim();
      const expectedRevision = Number(body.expectedRevision);
      if (!draftId || !accountId || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
        return NextResponse.json(
          { error: "prepare 必须显式提供 draftId、accountId 与已保存的 expectedRevision。" },
          { status: 400 }
        );
      }
      const res = await preparePublishOperation({
        draftId,
        expectedRevision,
        accountId,
        confirmDegradedContent: body.confirmDegradedContent === true,
      });
      return NextResponse.json({
        ...res,
        sideEffectNotice:
          "当前仅生成并持久化待确认快照，未上传素材也未调用微信建稿。调用 execute 时必须携带 userConfirmed=true 与 confirmAccountId。",
      });
    }

    if (action === "execute") {
      const operationId = String(body.operationId ?? "").trim();
      if (!operationId) {
        return NextResponse.json({ error: "execute 必须提供 operationId。" }, { status: 400 });
      }
      if (body.userConfirmed !== true) {
        return NextResponse.json(
          {
            error:
              "脚本/API 不可跳过用户确认：必须由用户在审查快照后明确授权，并传入 userConfirmed: true。",
          },
          { status: 400 }
        );
      }

      const op = getPublishOperation(operationId);
      if (!op) {
        return NextResponse.json({ error: `推稿操作不存在: ${operationId}` }, { status: 404 });
      }

      const confirmAccountId = String(body.confirmAccountId ?? "").trim();
      if (!confirmAccountId || confirmAccountId !== op.accountId) {
        return NextResponse.json(
          {
            error: `目标账号未确认或不匹配：必须传入 confirmAccountId="${op.accountId}"（${op.snapshot.accountName}）。`,
          },
          { status: 400 }
        );
      }

      const res = await executePublishOperation({
        operationId,
        confirmCreateNewDraft: body.confirmCreateNewDraft === true,
        confirmDegradedContent: body.confirmDegradedContent === true,
      });
      return NextResponse.json(res);
    }

    if (action === "retry_writeback") {
      if (body.userConfirmed !== true) {
        return NextResponse.json(
          { error: "补回写 Notion 属于外部写操作，必须传入 userConfirmed: true。" },
          { status: 400 }
        );
      }
      const op = getPublishOperation(String(body.operationId ?? ""));
      if (!op) {
        return NextResponse.json({ error: "操作记录不存在" }, { status: 404 });
      }
      const updated = await runWritebackForOperation(op);
      return NextResponse.json({ operation: updated });
    }

    if (action === "reconcile") {
      const reconcileAction = body.reconcileAction;
      if (
        reconcileAction !== "link_verified_draft" &&
        reconcileAction !== "acknowledge_risk_allow_new"
      ) {
        return NextResponse.json({ error: "无效的人工核对动作。" }, { status: 400 });
      }
      const updated = reconcilePendingOperation({
        operationId: String(body.operationId ?? ""),
        action: reconcileAction,
        verifiedWechatDraftId:
          typeof body.verifiedWechatDraftId === "string"
            ? body.verifiedWechatDraftId
            : undefined,
        riskAcknowledged: body.riskAcknowledged === true,
        note: typeof body.note === "string" ? body.note : "",
      });
      return NextResponse.json({ operation: updated });
    }

    return NextResponse.json({ error: `不支持的发布操作: ${action}` }, { status: 400 });
  } catch (e) {
    if (e instanceof IsolatedNetworkBlockedError) {
      return NextResponse.json({ error: e.message }, { status: 403 });
    }
    const msg = redactSecrets((e as Error).message);
    const status = /旧确认已失效|版本已变更|冲突/.test(msg) ? 409 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
