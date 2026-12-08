import { NextRequest, NextResponse } from "next/server";
import { isBuiltinPersonaId } from "@/lib/ai-personas-builtin";
import { deleteAiPersona, listAiPersonas, upsertAiPersona } from "@/lib/db";
import { redactSecrets, validateLocalRequest } from "@/lib/security";

export async function GET(req: NextRequest) {
  const err = validateLocalRequest(req, false);
  if (err) return err;
  return NextResponse.json({ personas: listAiPersonas() });
}

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "upsert");

    if (action === "upsert") {
      const id = body.id ? String(body.id) : undefined;
      if (id && isBuiltinPersonaId(id)) {
        return NextResponse.json(
          { error: "内置人设为只读，不能直接修改；请复制为自定义人设后再编辑。" },
          { status: 403 }
        );
      }
      const persona = upsertAiPersona({
        id,
        name: String(body.name ?? ""),
        description: body.description ? String(body.description) : "",
        systemPrompt: body.systemPrompt ? String(body.systemPrompt) : "",
        headerSnippet: body.headerSnippet ? String(body.headerSnippet) : "",
        footerSnippet: body.footerSnippet ? String(body.footerSnippet) : "",
        isDefault: Boolean(body.isDefault),
      });
      return NextResponse.json({ persona, personas: listAiPersonas() });
    }

    if (action === "delete") {
      const id = String(body.id ?? "");
      if (!id) {
        return NextResponse.json({ error: "缺少人设 ID。" }, { status: 400 });
      }
      if (isBuiltinPersonaId(id)) {
        return NextResponse.json(
          { error: "内置人设为只读，禁止删除。" },
          { status: 403 }
        );
      }
      const ok = deleteAiPersona(id);
      return NextResponse.json({ ok, personas: listAiPersonas() });
    }

    return NextResponse.json({ error: `未知人设操作: ${action}` }, { status: 400 });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
