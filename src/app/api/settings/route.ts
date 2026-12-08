import { type NextRequest, NextResponse } from "next/server";
import {
  beginWechatReadCheck,
  commitWechatReadCheck,
  deleteAiProvider,
  deleteNotionSource,
  deleteWechatAccount,
  getWechatAccountCredentials,
  listAiProviders,
  listCustomThemes,
  listNotionSources,
  listWechatAccounts,
  upsertAiProviderWithResult,
  upsertNotionSource,
  upsertWechatAccountWithResult,
} from "@/lib/db";
import {
  hasLocalApiToken,
  revokeLocalApiToken,
  rotateLocalApiToken,
} from "@/lib/local-api-auth";
import { isDesktopCredentialsOnly } from "@/lib/env-isolation";
import { isDesktopProduct } from "@/lib/desktop-mode";
import { redactSecrets, validateLocalRequest } from "@/lib/security";
import { getConfiguredAiModelRoles, normalizeAiTaskRole } from "@/lib/ai-presets";
import { BUILTIN_THEMES } from "@/lib/themes-builtin";
import {
  clearWechatTokenCache,
  verifyWechatDraftReadAccess,
} from "@/lib/wechat";

const DESKTOP_PRODUCT_SETTINGS = new Set([
  "upsert_wechat", "delete_wechat", "check_wechat_read",
  "upsert_notion", "delete_notion", "upsert_ai_provider", "delete_ai_provider",
]);

/**
 * Strict full same-origin check (scheme + host + port) scoped ONLY to the A3
 * `check_wechat_read` action so a different port on the same loopback host
 * cannot trigger outbound WeChat calls even with a valid CSRF token.
 */
function validateExactSameOriginForReadCheck(req: NextRequest): NextResponse | null {
  const originHeader = req.headers.get("origin");
  const hostHeader = req.headers.get("host");
  if (!originHeader || !hostHeader) {
    return NextResponse.json(
      { error: "仅允许同源页面触发公众号只读检测（缺少 Origin 或 Host）。" },
      { status: 403 }
    );
  }
  try {
    const originUrl = new URL(originHeader);
    const expectedProtocol = req.nextUrl.protocol;
    const expectedUrl = new URL(`${expectedProtocol}//${hostHeader}`);
    const normPort = (u: URL) =>
      u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");

    if (
      originUrl.protocol !== expectedUrl.protocol ||
      originUrl.hostname.toLowerCase() !== expectedUrl.hostname.toLowerCase() ||
      normPort(originUrl) !== normPort(expectedUrl)
    ) {
      return NextResponse.json(
        { error: "拒绝非同源（含同机不同端口）触发公众号只读检测。" },
        { status: 403 }
      );
    }
  } catch {
    return NextResponse.json(
      { error: "无效的 Origin 或 Host 请求头，已拒绝检测。" },
      { status: 403 }
    );
  }
  return null;
}

export async function GET(req: NextRequest) {
  const err = validateLocalRequest(req, false);
  if (err) return err;
  try {
    const customThemes = listCustomThemes();
    const desktopProduct = isDesktopProduct();
    return NextResponse.json({
      desktopCredentialsOnly: isDesktopCredentialsOnly(),
      desktopProduct,
      wechatAccounts: listWechatAccounts(),
      notionSources: listNotionSources(),
      aiProviders: listAiProviders(),
      customThemes,
      hasLocalApiToken: !desktopProduct && hasLocalApiToken(),
      themes: [
        ...BUILTIN_THEMES.map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          defaultPrimaryColor: t.defaultPrimaryColor,
          defaultFontSize: t.defaultFontSize,
          isCustom: false,
        })),
        ...customThemes.map((t) => ({
          id: t.id,
          name: `${t.name}（自定义）`,
          description: t.description || "自定义 CSS 主题",
          defaultPrimaryColor: t.primaryColor,
          defaultFontSize: t.fontSize,
          isCustom: true,
        })),
      ],
    });
  } catch (e) {
    return NextResponse.json(
      { error: isDesktopCredentialsOnly() ? "无法读取本机配置或加密凭据库。" : redactSecrets((e as Error).message) },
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
    const desktop = isDesktopCredentialsOnly();
    if (desktop) {
      if (!["upsert_ai_provider", "replace_ai_provider_key", "delete_ai_provider"].includes(action)) {
        return NextResponse.json({ error: "离线桌面预览只支持本机 AI 配置，不进行平台连接或脚本授权。" }, { status: 403 });
      }
      if (action !== "delete_ai_provider" && (typeof body.apiKey !== "string" || !body.apiKey.trim())) {
        return NextResponse.json({ error: "请输入要加密保存的 AI API Key。" }, { status: 400 });
      }
    }
    if (isDesktopProduct() && !DESKTOP_PRODUCT_SETTINGS.has(action)) {
      return NextResponse.json({ error: "本机桌面工作台不开放脚本授权或此设置操作。" }, { status: 403 });
    }

    if (action === "upsert_wechat") {
      const targetId = body.id ? String(body.id) : undefined;
      if (targetId === "env_default") {
        return NextResponse.json(
          { error: "环境默认公众号配置为只读，无法修改。" },
          { status: 403 }
        );
      }
      const result = upsertWechatAccountWithResult({
        id: targetId,
        name: String(body.name ?? ""),
        appId: String(body.appId ?? ""),
        appSecret: body.appSecret ? String(body.appSecret) : undefined,
        defaultAuthor: body.defaultAuthor ? String(body.defaultAuthor) : "",
        isDefault: Boolean(body.isDefault),
      });
      if (result.credentialsChanged) {
        clearWechatTokenCache(result.account.id);
      }
      return NextResponse.json({
        account: result.account,
        oldSecretCleanupPending: result.oldSecretCleanupPending,
        ...(result.warning ? { warning: result.warning } : {}),
      });
    }

    if (action === "delete_wechat") {
      const id = String(body.id ?? "");
      if (id === "env_default") {
        return NextResponse.json(
          { error: "环境默认公众号配置为只读，无法移除。" },
          { status: 403 }
        );
      }
      clearWechatTokenCache(id);
      const ok = deleteWechatAccount(id);
      return NextResponse.json({ ok });
    }

    if (action === "check_wechat_read") {
      const sameOriginErr = validateExactSameOriginForReadCheck(req);
      if (sameOriginErr) return sameOriginErr;

      const accountId = String(body.accountId ?? "").trim();
      if (!accountId) {
        return NextResponse.json({ error: "请指定要检测的公众号账号。" }, { status: 400 });
      }
      const existingPublic = listWechatAccounts().find((a) => a.id === accountId);
      if (!existingPublic) {
        return NextResponse.json({ error: "目标公众号账号不存在。" }, { status: 404 });
      }
      const creds = getWechatAccountCredentials(accountId);
      if (!creds) {
        return NextResponse.json(
          { error: "该公众号尚未配置 AppSecret，请先保存凭据后再检测。" },
          { status: 400 }
        );
      }

      const ticket = beginWechatReadCheck(accountId);
      if (!ticket) {
        return NextResponse.json({ error: "目标公众号账号不存在。" }, { status: 404 });
      }

      const outcome = await verifyWechatDraftReadAccess({
        accountId: creds.id,
        appId: creds.appId,
        appSecret: creds.appSecret,
      });

      const commitRes = commitWechatReadCheck(
        ticket,
        outcome.ok
          ? { ok: true, totalCount: outcome.totalCount }
          : {
              ok: false,
              stage: outcome.stage,
              category: outcome.category,
              errcode: outcome.errcode,
              message: outcome.message,
            }
      );

      const latestAccount = listWechatAccounts().find((a) => a.id === accountId) ?? null;
      return NextResponse.json({
        account: latestAccount,
        checkApplied: commitRes.applied,
        ...(commitRes.applied ? {} : { discardedReason: commitRes.reason }),
      });
    }

    if (action === "upsert_notion") {
      const source = upsertNotionSource({
        id: body.id ? String(body.id) : undefined,
        name: String(body.name ?? ""),
        databaseId: body.databaseId ? String(body.databaseId) : "",
        dataSourceId: body.dataSourceId ? String(body.dataSourceId) : "",
        token: body.token ? String(body.token) : undefined,
        fieldMapping: (body.fieldMapping as Record<string, unknown>) ?? {},
        writebackEnabled: Boolean(body.writebackEnabled),
        targetStatusValue: body.targetStatusValue
          ? String(body.targetStatusValue)
          : "已入草稿箱",
      });
      return NextResponse.json({ source });
    }

    if (action === "delete_notion") {
      const ok = deleteNotionSource(String(body.id ?? ""));
      return NextResponse.json({ ok });
    }

    if (action === "upsert_ai_provider") {
      const kind = body.kind === "gemini" ? "gemini" : "openai_compatible";
      const baseUrl = String(body.baseUrl ?? "").trim();
      const modelId = String(body.modelId ?? "").trim();
      const roles = Array.isArray(body.taskRoles) ? body.taskRoles.map(normalizeAiTaskRole) : [];
      const allowed = getConfiguredAiModelRoles({ kind, baseUrl, modelId });
      if (!roles.length || roles.some((role) => role === null || !allowed.includes(role))) {
        return NextResponse.json({ error: "请选择至少一个该模型支持的 AI 任务。" }, { status: 400 });
      }
      const result = upsertAiProviderWithResult({
        id: body.id ? String(body.id) : undefined,
        name: String(body.name ?? ""),
        kind,
        baseUrl,
        modelId,
        taskRoles: [...new Set(roles.filter((role): role is string => role !== null))],
        apiKey: body.apiKey ? String(body.apiKey) : undefined,
      });
      return NextResponse.json(result);
    }

    if (desktop && action === "replace_ai_provider_key") {
      const current = listAiProviders().find((provider) => provider.id === body.id);
      if (!current) return NextResponse.json({ error: "要更换密钥的本机配置不存在。" }, { status: 404 });
      return NextResponse.json(upsertAiProviderWithResult({ ...current, apiKey: String(body.apiKey) }));
    }

    if (action === "delete_ai_provider") {
      return NextResponse.json(deleteAiProvider(String(body.id ?? "")));
    }

    if (action === "rotate_local_api_token") {
      const token = rotateLocalApiToken();
      return NextResponse.json({
        token,
        notice: "此令牌仅展示一次，请立即保存用于 OpenCode / 本地脚本的 Authorization: Bearer 请求头。",
      });
    }

    if (action === "revoke_local_api_token") {
      revokeLocalApiToken();
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: `未知操作: ${action}` }, { status: 400 });
  } catch (e) {
    return NextResponse.json(
      { error: isDesktopCredentialsOnly()
        ? "未能完成本机配置操作。请刷新设置核对状态；不会显示密钥原文。"
        : redactSecrets((e as Error).message) },
      { status: 400 }
    );
  }
}
