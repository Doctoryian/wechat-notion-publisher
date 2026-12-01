import { NextRequest, NextResponse } from "next/server";
import { getPublishOperation, listPublishOperations } from "@/lib/db";
import { validateLocalApiV1Request } from "@/lib/local-api-auth";

/**
 * Operation status query endpoint for OpenCode / local scripts (Section 11):
 * Callers experiencing a timeout MUST query operationId status here instead of blindly retrying.
 */
export async function GET(req: NextRequest) {
  const err = validateLocalApiV1Request(req);
  if (err) return err;

  const operationId = req.nextUrl.searchParams.get("operationId");
  if (operationId) {
    const operation = getPublishOperation(operationId);
    if (!operation) {
      return NextResponse.json({ error: "操作记录不存在" }, { status: 404 });
    }
    return NextResponse.json({ operation });
  }

  const draftId = req.nextUrl.searchParams.get("draftId") ?? undefined;
  return NextResponse.json({ operations: listPublishOperations(draftId) });
}
