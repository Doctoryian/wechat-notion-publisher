import { NextRequest, NextResponse } from "next/server";
import { AiRouteHttpError, runAiSemanticAudit } from "@/lib/ai-router";
import { IsolatedNetworkBlockedError } from "@/lib/env-isolation";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const draftId = String(body.draftId ?? "").trim();
    const providerId = String(body.providerId ?? "").trim();
    if (!draftId || !providerId) {
      return NextResponse.json(
        { error: "AI 语义深审需要提供 draftId 与 providerId。" },
        { status: 400 }
      );
    }

    const result = await runAiSemanticAudit(
      {
        draftId,
        providerId,
        personaId: body.personaId ? String(body.personaId) : undefined,
      },
      { signal: req.signal }
    );
    return NextResponse.json(result);
  } catch (e) {
    if (e instanceof IsolatedNetworkBlockedError) {
      return NextResponse.json({ error: e.message }, { status: 403 });
    }
    if (e instanceof AiRouteHttpError) {
      return NextResponse.json(
        { error: redactSecrets(e.message) },
        { status: e.status }
      );
    }
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
