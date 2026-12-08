import { NextRequest, NextResponse } from "next/server";
import {
  AiRouteHttpError,
  consumeUpstreamTextStream,
  finalizeStreamAiResult,
  openUpstreamTextStream,
  prepareStreamAiSession,
  type StreamAiRequestParams,
} from "@/lib/ai-router";
import { IsolatedNetworkBlockedError } from "@/lib/env-isolation";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

const VALID_ACTIONS = new Set(["selection_rewrite", "polish", "chat"]);

function encodeSseEvent(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "");
    if (!VALID_ACTIONS.has(action)) {
      return NextResponse.json(
        { error: `不支持的流式 AI 操作: ${action}` },
        { status: 400 }
      );
    }

    const selectionRaw = body.selection as
      | { from?: unknown; to?: unknown; selectedText?: unknown }
      | undefined;

    const params: StreamAiRequestParams = {
      action: action as StreamAiRequestParams["action"],
      draftId: String(body.draftId ?? ""),
      expectedRevision:
        body.expectedRevision !== undefined ? Number(body.expectedRevision) : undefined,
      providerId: String(body.providerId ?? ""),
      personaId: body.personaId ? String(body.personaId) : undefined,
      instruction: body.instruction ? String(body.instruction) : undefined,
      selection: selectionRaw
        ? {
            from: Number(selectionRaw.from),
            to: Number(selectionRaw.to),
            selectedText: String(selectionRaw.selectedText ?? ""),
          }
        : undefined,
      message: body.message !== undefined ? String(body.message) : undefined,
      includeDraftContext:
        body.includeDraftContext !== undefined
          ? Boolean(body.includeDraftContext)
          : true,
    };

    const session = prepareStreamAiSession(params);
    const { response: upstream, cleanup, abort } = await openUpstreamTextStream(session, {
      signal: req.signal,
    });

    let streamClosed = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const safeEnqueue = (chunk: Uint8Array) => {
          if (streamClosed) return;
          try {
            controller.enqueue(chunk);
          } catch {
            streamClosed = true;
          }
        };
        const safeClose = () => {
          if (streamClosed) return;
          streamClosed = true;
          try {
            controller.close();
          } catch {
            // Stream may already be cancelled/closed by client disconnect
          }
        };

        try {
          safeEnqueue(
            encodeSseEvent("start", {
              requestId: session.requestId,
              providerName: session.provider.name,
              modelId: session.provider.modelId,
              baseRevision: session.draft.revision,
            })
          );

          const fullText = await consumeUpstreamTextStream(session, upstream, (delta) => {
            safeEnqueue(encodeSseEvent("delta", { text: delta }));
          });

          if (req.signal.aborted || streamClosed) {
            safeEnqueue(
              encodeSseEvent("error", {
                error: "已取消本次 AI 请求，原文与对话记录均未改动。",
                aborted: true,
              })
            );
            return;
          }

          const final = finalizeStreamAiResult(session, fullText);
          if (final.kind === "candidate") {
            safeEnqueue(encodeSseEvent("candidate", { candidate: final.candidate }));
          } else {
            safeEnqueue(
              encodeSseEvent("done", {
                userMessage: final.userMessage,
                assistantMessage: final.assistantMessage,
              })
            );
          }
        } catch (streamErr) {
          const aborted = Boolean(req.signal.aborted || streamClosed);
          const msg = aborted
            ? "已取消本次 AI 请求，原文与对话记录均未改动。"
            : redactSecrets((streamErr as Error).message || "AI 流式生成失败。");
          safeEnqueue(encodeSseEvent("error", { error: msg, aborted }));
        } finally {
          cleanup();
          safeClose();
        }
      },
      cancel() {
        streamClosed = true;
        abort();
      },
    });

    return new NextResponse(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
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
