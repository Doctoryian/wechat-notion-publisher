import { NextRequest, NextResponse } from "next/server";
import {
  deleteCustomTheme,
  listCustomThemes,
  upsertCustomTheme,
} from "@/lib/db";
import { renderMarkdownToWechatHtml } from "@/lib/renderer";
import {
  redactSecrets,
  sanitizeCustomThemeCss,
  validateLocalRequest,
} from "@/lib/security";
import { BUILTIN_THEMES } from "@/lib/themes-builtin";

export async function GET(req: NextRequest) {
  const err = validateLocalRequest(req, false);
  if (err) return err;
  try {
    return NextResponse.json({
      builtinThemes: BUILTIN_THEMES.map((t) => ({
        id: t.id,
        name: t.name,
        description: t.description,
        defaultPrimaryColor: t.defaultPrimaryColor,
        defaultFontSize: t.defaultFontSize,
        isCustom: false,
      })),
      customThemes: listCustomThemes(),
    });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const err = validateLocalRequest(req, true);
  if (err) return err;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const action = String(body.action ?? "");

    if (action === "upsert") {
      const name = String(body.name ?? "").trim();
      if (!name) {
        return NextResponse.json({ error: "请填写自定义主题名称。" }, { status: 400 });
      }
      const { css, strippedWarnings } = sanitizeCustomThemeCss(
        String(body.cssText ?? "")
      );
      const theme = upsertCustomTheme({
        id: body.id ? String(body.id) : undefined,
        name,
        description: body.description ? String(body.description) : "",
        primaryColor: body.primaryColor ? String(body.primaryColor) : "#16694f",
        fontSize: body.fontSize ? Number(body.fontSize) : 15,
        cssText: css,
      });
      return NextResponse.json({ theme, strippedWarnings });
    }

    if (action === "delete") {
      const ok = deleteCustomTheme(String(body.id ?? ""));
      return NextResponse.json({ ok });
    }

    if (action === "preview") {
      const { css, strippedWarnings } = sanitizeCustomThemeCss(
        String(body.cssText ?? "")
      );
      const rendered = renderMarkdownToWechatHtml({
        markdown:
          String(body.markdown ?? "").trim() ||
          "# 自定义主题预览\n\n> 这是一段引用样例，用于检查安全内联渲染效果。\n\n- 列表条目一\n- 列表条目二\n",
        themeId: "minimal-mono",
        primaryColor: body.primaryColor ? String(body.primaryColor) : "#16694f",
        fontSize: body.fontSize ? Number(body.fontSize) : 15,
        customCssOverride: css,
      });
      return NextResponse.json({
        html: rendered.html,
        warnings: rendered.warnings,
        strippedWarnings,
      });
    }

    return NextResponse.json({ error: `未知主题操作: ${action}` }, { status: 400 });
  } catch (e) {
    return NextResponse.json(
      { error: redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
