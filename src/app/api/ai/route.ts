import { NextRequest, NextResponse } from "next/server";
import { runAiTask } from "@/lib/ai-router";
import { IsolatedNetworkBlockedError } from "@/lib/env-isolation";
import { redactSecrets, validateLocalRequest } from "@/lib/security";
import type { AiTaskType } from "@/lib/types";

const VALID_TASKS = new Set<AiTaskType>([
  "polish",
  "title_digest",
  "layout_html",
  "generate_cover",
  "generate_inline_image",
]);

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const taskType = String(body.taskType ?? "") as AiTaskType;
    if (!VALID_TASKS.has(taskType)) {
      return NextResponse.json(
        { error: `不支持的 AI 任务类型: ${taskType}` },
        { status: 400 }
      );
    }

    const expectedRevision = Number(body.expectedRevision);
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      return NextResponse.json(
        { error: "发起 AI 任务必须绑定有效的已保存修订号 expectedRevision。" },
        { status: 400 }
      );
    }

    const candidate = await runAiTask(
      {
        draftId: String(body.draftId ?? ""),
        expectedRevision,
        providerId: String(body.providerId ?? ""),
        taskType,
        instruction: body.instruction ? String(body.instruction) : undefined,
        paragraphIndex:
          body.paragraphIndex !== undefined
            ? Number(body.paragraphIndex)
            : undefined,
        requestedSize: body.requestedSize
          ? String(body.requestedSize)
          : undefined,
      },
      { signal: req.signal }
    );

    return NextResponse.json({ candidate });
  } catch (e) {
    if (e instanceof IsolatedNetworkBlockedError) {
      return NextResponse.json({ error: e.message }, { status: 403 });
    }
    const msg = redactSecrets((e as Error).message);
    const status = /版本已变更/.test(msg) ? 409 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
