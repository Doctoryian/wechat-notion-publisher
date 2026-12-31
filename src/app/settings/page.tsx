"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Database,
  Loader2,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import { StudioShellHeader } from "../components/studio-shell";
import { ConnectionGuide, CheckNotionSource, CreatorPreferencesCard, groupHelp, readSettingsGroup, SetupAddress, type SettingsGroup } from "../components/connection-guide";
import { DEFAULT_CREATOR_PREFERENCES, type CreatorPreferences } from "@/lib/creator-preferences";
import { preferredAccount, remember } from "@/lib/draft-library";
import { DesktopSettings, DesktopUpdateNotice } from "../components/desktop-controls";
import { StudioDialog, StudioField } from "../workbench-ui";
import {
  AI_MODEL_GROUPS,
  AI_PRESET_REVIEW_DATE,
  AI_PROVIDER_PRESETS,
  AI_TASK_ROLE_OPTIONS,
  extractNotionDatabaseIdFromInput,
  getAiModelLifecycle,
  getConfiguredAiModelRoles,
  getAiPresetById,
  getAiPresetModelRoles,
  type AiProviderPreset,
} from "@/lib/ai-presets";
import { apiJson } from "@/lib/client-api";
import type {
  AiProviderPublic,
  CustomThemeRecord,
  NotionSourcePublic,
  WechatAccountPublic,
  WechatReadCheckCategory,
  WechatReadCheckStage,
} from "@/lib/types";

const CHECK_CATEGORY_LABEL: Record<WechatReadCheckCategory, string> = {
  credentials: "凭据错误",
  ip_whitelist: "IP 白名单拦截",
  unauthorized: "接口未授权",
  token_invalid: "令牌未生效",
  upstream: "上游或网络异常",
};

const CHECK_STAGE_LABEL: Record<WechatReadCheckStage, string> = {
  local: "本机配置检查",
  token: "获取令牌阶段",
  draft_list: "草稿箱查询阶段",
};

function formatCheckedTime(iso: string | null): string {
  if (!iso) return "未知时间";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

interface SettingsPayload {
  creatorPreferences?: CreatorPreferences;
  wechatAccounts: WechatAccountPublic[];
  notionSources: NotionSourcePublic[];
  aiProviders: AiProviderPublic[];
  customThemes?: CustomThemeRecord[];
  hasLocalApiToken?: boolean;
  desktopCredentialsOnly?: boolean;
  desktopProduct?: boolean;
}

type DeleteAction = "delete_wechat" | "delete_notion" | "delete_ai_provider" | "delete_custom_theme";
type SettingsForm = "wechat" | "notion" | "ai";
type DeleteTarget = { action: DeleteAction; id: string; name: string };

const emptySettings: SettingsPayload = { wechatAccounts: [], notionSources: [], aiProviders: [], customThemes: [] };

function maskedId(value: string) {
  return value ? `••••${value.length > 4 ? value.slice(-4) : ""}` : "未填写";
}

function endpointOrigin(value: string) {
  if (!value) return "默认";
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : "非 HTTP(S) 地址";
  } catch {
    return "无法识别地址";
  }
}

export default function SettingsPage() {
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [group, setGroup] = useState<SettingsGroup>("wechat");
  const [activeAccount, setActiveAccount] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingError, setLoadingError] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; tone?: "success" | "warn" | "danger" } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [themePreview, setThemePreview] = useState<{ html: string; strippedWarnings: string[] } | null>(null);
  const [generatedApiToken, setGeneratedApiToken] = useState("");
  const [editingWechatId, setEditingWechatId] = useState<string | null>(null);
  const [editingAiId, setEditingAiId] = useState<string | null>(null);
  const [checkingIds, setCheckingIds] = useState<Record<string, boolean>>({});
  const checkEpochRef = useRef<Record<string, number>>({});
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Guided Notion URL/ID helper state
  const [notionDbInput, setNotionDbInput] = useState("");
  const parsedNotionDb = extractNotionDatabaseIdFromInput(notionDbInput);

  // One-click AI provider preset state (domestic & global models)
  const initialPreset = AI_PROVIDER_PRESETS[0];
  const [selectedAiPresetId, setSelectedAiPresetId] = useState<string>(initialPreset.id);
  const [aiName, setAiName] = useState<string>(initialPreset.name);
  const [aiKind, setAiKind] = useState<"openai_compatible" | "gemini">(initialPreset.kind);
  const [aiBaseUrl, setAiBaseUrl] = useState<string>(initialPreset.baseUrl);
  const [aiModelId, setAiModelId] = useState<string>(initialPreset.defaultModelId);
  const [aiRoles, setAiRoles] = useState<string[]>(initialPreset.defaultTaskRoles);
  const [aiApiKey, setAiApiKey] = useState<string>("");
  const [keyCleared, setKeyCleared] = useState(false);
  const [aiAdvancedOpen, setAiAdvancedOpen] = useState<boolean>(false);

  const selectedAiPreset = getAiPresetById(selectedAiPresetId);
  const selectedAiModel = selectedAiPreset.models.find((model) => model.id === aiModelId.trim());
  const allowedAiRoles = getConfiguredAiModelRoles({ kind: aiKind, baseUrl: aiBaseUrl, modelId: aiModelId });
  const domesticAiPresets = AI_PROVIDER_PRESETS.filter((p) => p.region === "domestic");
  const internationalAiPresets = AI_PROVIDER_PRESETS.filter((p) => p.region !== "domestic");

  function clearUnsubmittedKey() {
    if (!aiApiKey) return;
    setAiApiKey("");
    setKeyCleared(true);
  }

  function selectAiPreset(preset: AiProviderPreset) {
    if (preset.id !== selectedAiPresetId || preset.baseUrl !== aiBaseUrl || preset.kind !== aiKind) {
      clearUnsubmittedKey();
    }
    setSelectedAiPresetId(preset.id);
    setAiName(preset.id === "custom" ? "" : preset.name);
    setAiKind(preset.kind);
    setAiBaseUrl(preset.baseUrl);
    setAiModelId(preset.defaultModelId);
    setAiRoles([...preset.defaultTaskRoles]);
    if (preset.id === "custom") {
      setAiAdvancedOpen(true);
    }
  }

  function selectAiModel(modelId: string) {
    setAiModelId(modelId);
    const model = selectedAiPreset.models.find((option) => option.id === modelId.trim());
    if (model) {
      setAiRoles(model.group === "image" ? getAiPresetModelRoles(selectedAiPreset, model.id) : [...selectedAiPreset.defaultTaskRoles]);
    }
  }

  function toggleAiRole(roleId: string) {
    if (!allowedAiRoles.includes(roleId)) return;
    setAiRoles((prev) =>
      prev.includes(roleId) ? prev.filter((r) => r !== roleId) : [...prev, roleId]
    );
  }

  const { wechatAccounts, notionSources, aiProviders, customThemes = [], hasLocalApiToken = false } = data ?? emptySettings;
  const formDisabled = saving || loading || !data;
  const desktopCredentialsOnly = data?.desktopCredentialsOnly === true;
  const showDesktop = group === "desktop" || desktopCredentialsOnly;
  const desktopProduct = data?.desktopProduct === true;
  const desktopAddress = desktopProduct || desktopCredentialsOnly;

  useEffect(() => {
    if (!data) return;
    const read = () => setGroup(readSettingsGroup(Boolean(data.desktopProduct)));
    read();
    setActiveAccount(preferredAccount(data.wechatAccounts)?.id ?? "");
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, [data]);

  function selectGroup(next: SettingsGroup) {
    setGroup(next);
    window.history.replaceState(window.history.state, "", "/settings#" + next);
    window.scrollTo(0, 0);
    setNotice(null);
  }

  const bumpCheckEpoch = useCallback((accountId: string) => {
    const next = (checkEpochRef.current[accountId] ?? 0) + 1;
    checkEpochRef.current[accountId] = next;
    return next;
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadingError("");
    const res = await apiJson<SettingsPayload & { error?: string }>("/api/settings").catch(() => null);
    if (res?.ok) setData(res.data);
    else setLoadingError(res?.data.error ?? "连接配置未能读取，请重试。");
    setLoading(false);
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const applyWechatAccountUpdate = useCallback((updated: WechatAccountPublic) => {
    setData((prev) => {
      if (!prev) return prev;
      const exists = prev.wechatAccounts.some((item) => item.id === updated.id);
      const nextAccounts = exists
        ? prev.wechatAccounts.map((item) => {
            if (item.id === updated.id) return updated;
            return updated.isDefault ? { ...item, isDefault: false } : item;
          })
        : [
            ...(updated.isDefault
              ? prev.wechatAccounts.map((item) => ({ ...item, isDefault: false }))
              : prev.wechatAccounts),
            updated,
          ];
      return { ...prev, wechatAccounts: nextAccounts };
    });
  }, []);

  async function mutate(payload: Record<string, unknown>) {
    const res = await apiJson<{
      ok?: boolean;
      account?: WechatAccountPublic;
      warning?: string;
      oldSecretCleanupPending?: boolean;
      error?: string;
    }>("/api/settings", {
      method: "POST",
      body: JSON.stringify(payload),
    }).catch(() => null);
    if (!res?.ok) {
      return {
        error: res?.data.error ?? "没能确认配置变更结果。请刷新配置后核对。",
        warning: undefined,
        account: undefined,
      };
    }
    if (res.data.ok === false) {
      return {
        error: "本次没有移除连接。请关闭对话框，重新打开设置核对列表。",
        warning: undefined,
        account: undefined,
      };
    }
    return {
      error: "",
      warning: res.data.warning,
      account: res.data.account,
    };
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>, type: SettingsForm) {
    event.preventDefault();
    if (formDisabled) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const field = (name: string) => String(values.get(name) ?? "");
    const name = type === "ai" ? aiName.trim() : field("name").trim();
    if (!name || (type === "wechat" && !field("appId").trim())) {
      setNotice({ tone: "danger", text: type === "wechat" ? "请填写公众号名称与 AppID。" : "请填写配置名称。" });
      return;
    }
    if (type === "ai" && !aiApiKey.trim()) {
      setNotice({ tone: "danger", text: "请填写 API Key 后再保存。" });
      return;
    }
    if (type === "ai" && !aiModelId.trim()) {
      setNotice({ tone: "danger", text: "请选择或填写模型 ID。" });
      return;
    }

    const notionParsedDb = type === "notion"
      ? extractNotionDatabaseIdFromInput(notionDbInput).databaseId
      : "";

    const selectedRoles = aiRoles.filter((role) => allowedAiRoles.includes(role));
    if (type === "ai" && !selectedRoles.length) {
      setNotice({ text: "请至少选择一个该模型支持的 AI 任务。", tone: "danger" });
      return;
    }
    const payload = type === "wechat" ? {
      action: "upsert_wechat",
      name,
      appId: field("appId"),
      appSecret: field("appSecret"),
      defaultAuthor: field("defaultAuthor"),
      isDefault: values.has("isDefault"),
    } : type === "notion" ? {
      action: "upsert_notion",
      name,
      databaseId: notionParsedDb,
      dataSourceId: field("dataSourceId").trim(),
      token: field("token"),
      fieldMapping: {
        titleProperty: field("titleProperty"),
        statusProperty: field("statusProperty"),
        statusPropertyType: field("statusPropertyType"),
      },
      writebackEnabled: values.has("writebackEnabled"),
      targetStatusValue: field("targetStatusValue"),
    } : {
      action: "upsert_ai_provider",
      name,
      kind: aiKind,
      baseUrl: aiBaseUrl.trim(),
      modelId: aiModelId.trim(),
      taskRoles: selectedRoles,
      apiKey: aiApiKey.trim(),
    };

    setSaving(true);
    setNotice(null);
    const { error, warning, account: createdAccount } = await mutate(payload);
    if (type === "ai" && desktopCredentialsOnly) setAiApiKey("");
    if (error) setNotice({ text: error, tone: "danger" });
    else {
      if (type === "wechat" && createdAccount) {
        applyWechatAccountUpdate(createdAccount);
      }
      if (type === "notion") {
        setNotionDbInput("");
      }
      if (type === "ai") {
        setAiApiKey("");
      }
      form.reset();
      setNotice(
        warning
          ? { text: warning, tone: "warn" }
          : { text: "配置已保存到本机（未发网络请求）；未验证外部权限，也未调用外部模型。", tone: "success" }
      );
      await reload();
    }
    setSaving(false);
  }

  async function saveWechatAccountEdit(
    event: FormEvent<HTMLFormElement>,
    account: WechatAccountPublic
  ) {
    event.preventDefault();
    if (formDisabled) return;
    const values = new FormData(event.currentTarget);
    const name = String(values.get("name") ?? "").trim();
    const appId = String(values.get("appId") ?? "").trim();
    const appSecret = String(values.get("appSecret") ?? "").trim();
    const defaultAuthor = String(values.get("defaultAuthor") ?? "").trim();
    const isDefault = values.has("isDefault");

    if (!name || !appId) {
      setNotice({ tone: "danger", text: "请填写公众号名称与 AppID。" });
      return;
    }
    const appIdChanged = appId !== account.appId;
    if (appIdChanged && !appSecret) {
      setNotice({ tone: "danger", text: "更换 AppID 时必须同时提供对应的 AppSecret。" });
      return;
    }

    const credentialsChanged = appIdChanged || Boolean(appSecret);

    setSaving(true);
    setNotice(null);
    const { error, warning, account: updatedAccount } = await mutate({
      action: "upsert_wechat",
      id: account.id,
      name,
      appId,
      appSecret: appSecret || undefined,
      defaultAuthor,
      isDefault,
    });
    if (error) {
      setNotice({ text: error, tone: "danger" });
    } else {
      // Immediately apply authoritative server account state & unblock any in-flight check
      // BEFORE calling reload(), so even if GET /api/settings returns 503 the old green badge
      // is cleared and the check button is immediately usable!
      if (credentialsChanged) {
        bumpCheckEpoch(account.id);
        setCheckingIds((prev) => ({ ...prev, [account.id]: false }));
      }
      if (updatedAccount) {
        applyWechatAccountUpdate(updatedAccount);
      }
      setEditingWechatId(null);
      if (warning) {
        setNotice({ text: warning, tone: "warn" });
      } else if (credentialsChanged) {
        setNotice({
          text: "凭据已保存至本机（0 次外连）；旧只读检测结果已清除，请按需重新检测。",
          tone: "success",
        });
      } else {
        setNotice({
          text: "账号元信息已更新（未更换凭据，原有只读检测结果已保留）。",
          tone: "success",
        });
      }
      await reload();
    }
    setSaving(false);
  }

  async function runWechatReadCheck(account: WechatAccountPublic) {
    if (!account.hasSecret || checkingIds[account.id]) return;
    const myEpoch = bumpCheckEpoch(account.id);
    setCheckingIds((prev) => ({ ...prev, [account.id]: true }));
    setNotice(null);

    const res = await apiJson<{
      account?: WechatAccountPublic | null;
      checkApplied?: boolean;
      discardedReason?: string;
      error?: string;
    }>("/api/settings", {
      method: "POST",
      body: JSON.stringify({
        action: "check_wechat_read",
        accountId: account.id,
      }),
    }).catch(() => null);

    // Discard stale response on the client too so an older slow check never flashes green!
    if (checkEpochRef.current[account.id] !== myEpoch) {
      return;
    }

    setCheckingIds((prev) => ({ ...prev, [account.id]: false }));

    if (!res?.ok) {
      setNotice({
        tone: "danger",
        text: res?.data.error ?? "未能完成草稿箱只读检测，请稍后重试。",
      });
      return;
    }

    const updated = res.data.account;
    if (updated) {
      setData((prev) =>
        prev
          ? {
              ...prev,
              wechatAccounts: prev.wechatAccounts.map((item) =>
                item.id === updated.id ? updated : item
              ),
            }
          : prev
      );
    }

    if (res.data.checkApplied === false) {
      await reload();
      return;
    }

    if (updated?.draftReadCheck.status === "verified") {
      setNotice({
        tone: "success",
        text: `「${updated.name}」草稿箱读取检测通过（当时草稿数 ${updated.draftReadCheck.draftCountAtCheck ?? 0}）；注意建稿权限仍未实测。`,
      });
    } else if (updated?.draftReadCheck.status === "failed") {
      setNotice({
        tone: "danger",
        text: updated.draftReadCheck.errorMessage ?? "草稿箱读取检测未通过，请查看账号卡片排查提示。",
      });
    }
  }

  async function replaceAiKey(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    if (!desktopCredentialsOnly || formDisabled) return;
    const form = event.currentTarget;
    const apiKey = String(new FormData(form).get("apiKey") ?? "").trim();
    if (!apiKey) {
      setNotice({ text: "请输入新的 API Key。", tone: "danger" });
      return;
    }

    form.reset();
    setSaving(true);
    setNotice(null);
    const { error, warning } = await mutate({ action: "replace_ai_provider_key", id, apiKey });
    if (error) setNotice({ text: error, tone: "danger" });
    else {
      setEditingAiId(null);
      setNotice(warning
        ? { text: warning, tone: "warn" }
        : { text: "新密钥已加密保存，未调用模型。", tone: "success" });
      await reload();
    }
    setSaving(false);
  }

  async function deleteConnection() {
    if (!deleteTarget || saving) return;
    setSaving(true);
    setNotice(null);
    setDeleteError("");
    const { error, warning } =
      deleteTarget.action === "delete_custom_theme"
        ? await (async () => {
            const res = await apiJson<{ ok?: boolean; error?: string }>("/api/themes", {
              method: "POST",
              body: JSON.stringify({ action: "delete", id: deleteTarget.id }),
            }).catch(() => null);
            const error = !res?.ok ? res?.data.error ?? "删除自定义主题失败。"
              : res.data.ok === false ? "未找到要移除的自定义主题。" : "";
            return { error, warning: undefined };
          })()
        : await mutate({ action: deleteTarget.action, id: deleteTarget.id });
    if (error) setDeleteError(error);
    else {
      if (deleteTarget.action === "delete_wechat") {
        bumpCheckEpoch(deleteTarget.id);
        setCheckingIds((prev) => ({ ...prev, [deleteTarget.id]: false }));
        if (editingWechatId === deleteTarget.id) {
          setEditingWechatId(null);
        }
        setData((prev) =>
          prev
            ? {
                ...prev,
                wechatAccounts: prev.wechatAccounts.filter((item) => item.id !== deleteTarget.id),
              }
            : prev
        );
      }
      if (editingAiId === deleteTarget.id) setEditingAiId(null);
      setDeleteTarget(null);
      setNotice(warning ? { text: warning, tone: "warn" }
        : { text: "已移除本机配置。平台内容未更改。", tone: "success" });
      await reload();
    }
    setSaving(false);
  }

  async function saveCustomTheme(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (formDisabled) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const name = String(values.get("themeName") ?? "").trim();
    const cssText = String(values.get("cssText") ?? "");
    if (!name || !cssText.trim()) {
      setNotice({ tone: "danger", text: "请填写自定义主题名称和 CSS 样式规则。" });
      return;
    }
    setSaving(true);
    setNotice(null);
    const res = await apiJson<{
      theme?: CustomThemeRecord;
      strippedWarnings?: string[];
      error?: string;
    }>("/api/themes", {
      method: "POST",
      body: JSON.stringify({
        action: "upsert",
        name,
        description: String(values.get("themeDesc") ?? ""),
        primaryColor: String(values.get("primaryColor") ?? "#16694f"),
        fontSize: Number(values.get("fontSize") ?? 15),
        cssText,
      }),
    }).catch(() => null);
    setSaving(false);
    if (!res?.ok || !res.data.theme) {
      setNotice({ tone: "danger", text: res?.data.error ?? "保存自定义主题失败。" });
      return;
    }
    form.reset();
    setThemePreview(null);
    const stripped = res.data.strippedWarnings ?? [];
    setNotice({
      tone: "success",
      text:
        stripped.length > 0
          ? `已保存自定义主题「${res.data.theme.name}」（安全清理：${stripped.join("；")}）。`
          : `已保存自定义主题「${res.data.theme.name}」，可在写作页「主题」中选用。`,
    });
    await reload();
  }

  async function previewCustomTheme(form: HTMLFormElement) {
    const values = new FormData(form);
    const res = await apiJson<{
      html?: string;
      strippedWarnings?: string[];
      error?: string;
    }>("/api/themes", {
      method: "POST",
      body: JSON.stringify({
        action: "preview",
        primaryColor: String(values.get("primaryColor") ?? "#16694f"),
        fontSize: Number(values.get("fontSize") ?? 15),
        cssText: String(values.get("cssText") ?? ""),
      }),
    }).catch(() => null);
    if (res?.ok && res.data.html) {
      setThemePreview({
        html: res.data.html,
        strippedWarnings: res.data.strippedWarnings ?? [],
      });
    } else {
      setNotice({ tone: "danger", text: res?.data.error ?? "预览自定义主题失败。" });
    }
  }

  function removeButton(target: DeleteTarget) {
    return (
      <button type="button" className="studio-button studio-button-small shrink-0" disabled={formDisabled}
        aria-label={`移除 ${target.name}`} onClick={() => { setDeleteError(""); setDeleteTarget(target); }}>
        <Trash2 size={14} aria-hidden="true" /> 移除
      </button>
    );
  }

  return (
    <div className="studio min-h-screen">
      <StudioShellHeader activeNav="settings" />

      <main className="settings-main">
        <header className="settings-overview">
          <div>
            <h1 ref={headingRef} tabIndex={-1}>连接设置</h1>
            <p>{desktopCredentialsOnly ? "在本机保存 AI 配置，离线预览不调用外部服务。" : groupHelp[group]}</p>
          </div>
          {(desktopCredentialsOnly || group === "wechat" || group === "notion" || group === "ai") &&
            <span className="studio-badge"><ShieldCheck size={14} aria-hidden="true" /> 密钥保存在本机 · 不在列表中回显</span>}
        </header>
        {data && !desktopCredentialsOnly && <ConnectionGuide active={group} select={selectGroup}
          product={desktopProduct} accounts={wechatAccounts} sources={notionSources} aiReady={aiProviders.some((p) => p.hasApiKey)} />}
        {!showDesktop && <DesktopUpdateNotice openDetails={() => selectGroup("desktop")} />}
        <div className="creator-settings-group" hidden={!showDesktop}>
          <DesktopSettings />
          {data && group === "desktop" && !desktopCredentialsOnly && <CreatorPreferencesCard initial={data.creatorPreferences ?? DEFAULT_CREATOR_PREFERENCES}
            onSaved={(creatorPreferences) => setData((old) => old ? { ...old, creatorPreferences } : old)}
            diagnosticCounts={{ wechat: wechatAccounts.length, notion: notionSources.length, ai: aiProviders.length }} />}
        </div>
        <div className="space-y-2 mb-4">
          {(desktopCredentialsOnly || group === "wechat") && <p className="studio-note"><ShieldCheck size={16} aria-hidden="true" />
            {desktopCredentialsOnly
              ? <span data-testid="desktop-ai-settings">API Key 由当前 Windows 用户的 DPAPI 加密。只显示是否已配置；本版不验证密钥，也不提交给模型、微信或 Notion。</span>
              : <span>「凭据已保存」不代表权限已验证。「草稿箱读取已验证」仅表示上次只读检测通过，建稿权限仍未实测。</span>}
          </p>}
          {loading && <p className="studio-note" role="status"><Loader2 size={15} className="animate-spin" /> 正在读取本机连接…</p>}
          {loadingError && <div role="alert" className="studio-note items-center" data-tone="danger">
            <span>{loadingError}</span>
            <button type="button" className="studio-button studio-button-small" onClick={() => void reload()}>重试读取</button>
          </div>}
          {notice && (
            <p
              className="studio-note"
              data-testid="settings-notice"
              role={notice.tone === "danger" ? "alert" : "status"}
              data-tone={notice.tone ?? "success"}
            >
              {notice.text}
            </p>
          )}
        </div>

        {data && !desktopCredentialsOnly && <div className="creator-connections">
          <section hidden={group !== "wechat"} className="settings-card" aria-labelledby="wechat-title">
            <div className="settings-card-head">
              <span className="settings-card-icon"><Smartphone size={21} aria-hidden="true" /></span>
              <div>
                <h2 id="wechat-title">微信公众号</h2>
                <p>{!wechatAccounts.length && "尚无公众号配置。"}保存不联网；检测只读，不上传、不建稿。</p>
              </div>
            </div>
            {data && <div className="settings-accounts">
              {wechatAccounts.map((account) => {
                const check = account.draftReadCheck;
                const isChecking = Boolean(checkingIds[account.id]);
                const isEditing = editingWechatId === account.id;
                const readBadgeText =
                  check.status === "verified"
                    ? "草稿箱读取已验证"
                    : check.status === "failed"
                      ? "草稿箱读取未通过"
                      : check.status === "stale"
                        ? "草稿箱读取：凭据已变更（已失效）"
                        : "草稿箱读取：未验证";
                const readBadgeTone =
                  check.status === "verified"
                    ? "success"
                    : check.status === "failed"
                      ? "danger"
                      : check.status === "stale"
                        ? "warn"
                        : undefined;
                return (
                  <article
                    className="settings-row wx-account-row"
                    key={account.id}
                    data-wechat-account-id={account.id}
                  >
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="wx-account-head">
                        <div className="min-w-0">
                          <h3>{account.name}</h3>
                          <p>AppID：{account.appIdMasked} · 默认作者：{account.defaultAuthor || "未设置"}</p>
                        </div>
                        <div className="wx-account-actions">
                          <button type="button" className="studio-button studio-button-small"
                            disabled={formDisabled || activeAccount === account.id}
                            onClick={() => {
                              if (remember("wxpub_account", account.id)) {
                                setActiveAccount(account.id);
                                setNotice({ text: "当前窗口已切换目标公众号；未访问草稿箱。推稿时仍需确认账号。" });
                              } else setNotice({ tone: "warn", text: "无法保存当前窗口的选择，请在写作页手动选择。" });
                            }}>{activeAccount === account.id ? "当前目标" : "切换为目标"}</button>
                          <button
                            type="button"
                            className="studio-button studio-button-small"
                            data-testid={`wx-check-btn-${account.id}`}
                            disabled={!account.hasSecret || isChecking || formDisabled}
                            onClick={() => void runWechatReadCheck(account)}
                          >
                            {isChecking ? (
                              <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                            ) : (
                              <RefreshCw size={13} aria-hidden="true" />
                            )}
                            {isChecking ? "检测中…" : "检测草稿箱读取"}
                          </button>
                          {account.id !== "env_default" && (
                            <>
                              <button
                                type="button"
                                className="studio-button studio-button-small"
                                data-testid={`wx-edit-btn-${account.id}`}
                                disabled={formDisabled}
                                onClick={() =>
                                  setEditingWechatId((prev) => (prev === account.id ? null : account.id))
                                }
                              >
                                <Pencil size={13} aria-hidden="true" />
                                {isEditing ? "取消编辑" : "编辑/换凭据"}
                              </button>
                              {removeButton({ action: "delete_wechat", id: account.id, name: account.name })}
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-1.5">
                        <span
                          className="studio-badge"
                          data-testid={`wx-cred-badge-${account.id}`}
                          data-tone={account.hasSecret ? "success" : "warn"}
                        >
                          {account.hasSecret ? "凭据已保存" : "缺少密钥"}
                        </span>
                        <span
                          className="studio-badge"
                          data-testid={`wx-read-badge-${account.id}`}
                          data-tone={readBadgeTone}
                        >
                          {readBadgeText}
                        </span>
                        <span
                          className="studio-badge"
                          data-testid={`wx-publish-badge-${account.id}`}
                          data-tone="warn"
                        >
                          建稿权限未实测
                        </span>
                        {account.isDefault && <span className="studio-badge">默认目标</span>}
                        {account.id === "env_default" && <span className="studio-badge">环境配置 · 只读</span>}
                      </div>

                      <div
                        className="wx-check-box"
                        data-testid={`wx-check-detail-${account.id}`}
                        data-status={check.status}
                      >
                        {check.status === "verified" && (
                          <div className="wx-check-line">
                            <CheckCircle2 size={14} className="text-emerald-700 shrink-0 mt-0.5" aria-hidden="true" />
                            <span>
                              上次检测通过（{formatCheckedTime(check.checkedAt)} · 当时草稿数{" "}
                              {check.draftCountAtCheck ?? 0}）。仅反映上次只读列表结果，不代表实时状态，也未实测素材上传或建稿权限。
                            </span>
                          </div>
                        )}
                        {check.status === "failed" && (
                          <div className="wx-check-line" role="status">
                            <AlertTriangle size={14} className="text-red-700 shrink-0 mt-0.5" aria-hidden="true" />
                            <div className="min-w-0 space-y-0.5">
                              <div className="font-semibold text-red-800">
                                {check.errorStage ? `${CHECK_STAGE_LABEL[check.errorStage]} · ` : ""}
                                {check.errorCategory ? CHECK_CATEGORY_LABEL[check.errorCategory] : "检测未通过"}
                                {check.checkedAt ? `（${formatCheckedTime(check.checkedAt)}）` : ""}
                              </div>
                              <div>{check.errorMessage}</div>
                              <p>{check.errorCategory === "ip_whitelist"
                                ? "核对本机公网出口 IP，在公众号开发设置中更新白名单后再点检测。"
                                : check.errorCategory === "credentials" || check.errorCategory === "token_invalid"
                                  ? "核对 AppID 与密钥是否属于同一账号。需要更换时使用上方「编辑/换凭据」。"
                                  : check.errorCategory === "unauthorized"
                                    ? "请管理员核对草稿箱读取权限。也可用编辑器的复制富文本手动转贴。"
                                    : "检查网络和代理，确认可访问微信服务后再手动检测。"}</p>
                            </div>
                          </div>
                        )}
                        {check.status === "stale" && (
                          <div className="wx-check-line">
                            <AlertTriangle size={14} className="text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
                            <span>
                              当前生效凭据已变化，旧检测结果已自动失效，不再为当前账号背书。请重新点击「检测草稿箱读取」。
                            </span>
                          </div>
                        )}
                        {check.status === "unverified" && (
                          <div className="wx-check-line">
                            <span>
                              尚未执行草稿箱只读检测。点击「检测草稿箱读取」将使用普通模式获取令牌并只读查询草稿列表（不强刷令牌、不上传、不建稿）。
                            </span>
                          </div>
                        )}
                      </div>

                      {isEditing && account.id !== "env_default" && (
                        <form
                          className="wx-inline-edit"
                          data-testid={`wx-edit-form-${account.id}`}
                          onSubmit={(event) => void saveWechatAccountEdit(event, account)}
                        >
                          <fieldset disabled={formDisabled}>
                            <legend>编辑账号 / 更换凭据（保存 0 外连）</legend>
                            <div className="settings-fields">
                              <StudioField label="公众号名称">
                                <input className="studio-control" name="name" required defaultValue={account.name} />
                              </StudioField>
                              <StudioField label="AppID">
                                <input className="studio-control" name="appId" required autoComplete="off" defaultValue={account.appId} />
                              </StudioField>
                              <StudioField
                                label="新 AppSecret（可选）"
                                help="留空保留原密钥；若更换 AppID 必须同时填写对应的新 AppSecret。"
                              >
                                <input
                                  className="studio-control"
                                  name="appSecret"
                                  type="password"
                                  autoComplete="new-password"
                                  placeholder="仅更换密钥或 AppID 时填写"
                                />
                              </StudioField>
                              <StudioField label="默认作者（可选）">
                                <input className="studio-control" name="defaultAuthor" defaultValue={account.defaultAuthor} />
                              </StudioField>
                            </div>
                            <div className="settings-form-foot">
                              <label className="flex items-center gap-2 text-sm">
                                <input type="checkbox" name="isDefault" defaultChecked={account.isDefault} /> 设为默认公众号
                              </label>
                              <div className="flex flex-wrap gap-2">
                                <button
                                  type="button"
                                  className="studio-button studio-button-small"
                                  onClick={() => setEditingWechatId(null)}
                                >
                                  取消
                                </button>
                                <button
                                  type="submit"
                                  data-testid={`wx-edit-save-btn-${account.id}`}
                                  className="studio-button studio-button-small studio-button-primary"
                                >
                                  保存修改
                                </button>
                              </div>
                            </div>
                          </fieldset>
                        </form>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>}
            <details className="wx-setup-guide" open={wechatAccounts.length === 0}>
              <summary>
                <span>如何获取 AppID、AppSecret 和配置白名单？</span>
                <ChevronDown size={15} aria-hidden="true" />
              </summary>
              <ol className="wx-setup-steps">
                <li>
                  <SetupAddress desktop={desktopAddress} href="https://mp.weixin.qq.com/" label="微信公众平台" />
                  ，登录后找到「设置与开发」中的开发接口管理或基本配置。
                </li>
                <li>
                  将开发者 ID（AppID）和开发者密码（AppSecret）填入下方表单，保存在本机。
                </li>
                <li>
                  添加当前公网出口 IP 到白名单，再点「检测草稿箱读取」。
                </li>
              </ol>
              {!desktopProduct && <p className="studio-muted text-xs mt-2">环境账号只读，修改环境配置后需重启本机服务。</p>}
            </details>
            <form className="settings-form" onSubmit={(event) => void saveSettings(event, "wechat")}>
              <fieldset disabled={formDisabled}>
                <legend>添加公众号</legend>
                <div className="settings-fields">
                  <StudioField label="公众号名称" help="自定义备注，便于多号区分">
                    <input className="studio-control" name="name" required placeholder="例：内容主号" />
                  </StudioField>
                  <StudioField label="AppID" help="微信公众平台「基本配置」→ 开发者ID">
                    <input className="studio-control" name="appId" required autoComplete="off" placeholder="wx 开头的 18 位字符" />
                  </StudioField>
                  <StudioField label="AppSecret" help="32 位开发者密码，本机 DPAPI 加密保存">
                    <input className="studio-control" name="appSecret" type="password" autoComplete="new-password" placeholder="粘贴开发者密码" />
                  </StudioField>
                  <StudioField label="默认作者（可选）" help="最多 16 字，留空则按单篇草稿设置">
                    <input className="studio-control" name="defaultAuthor" placeholder="例：编辑部" />
                  </StudioField>
                </div>
                <div className="settings-form-foot">
                  <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="isDefault" /> 设为默认公众号</label>
                  <button className="studio-button studio-button-primary" type="submit"><Plus size={16} aria-hidden="true" /> 添加公众号</button>
                </div>
              </fieldset>
            </form>
          </section>

          <section hidden={group !== "notion"} className="settings-card" aria-labelledby="notion-title">
            <div className="settings-card-head">
              <span className="settings-card-icon"><Database size={21} aria-hidden="true" /></span>
              <div><h2 id="notion-title">Notion 来源</h2>
                <p>{!notionSources.length && "尚无 Notion 来源。"}默认关闭回写，保存后可先检测读取。</p>
              </div>
            </div>
            {data && <div className="settings-accounts">
              {notionSources.map((source) => (
                <article className="settings-row" key={source.id}>
                  <div className="min-w-0">
                    <h3>{source.name}</h3>
                    <p>数据源：{maskedId(source.dataSourceId)} · 数据库：{maskedId(source.databaseId)}</p>
                    <div className="flex flex-wrap gap-1 mt-2">
                      <span className="studio-badge" data-tone={source.hasToken ? "success" : "warn"}>{source.hasToken ? "已配置 Token" : "缺少 Token"}</span>
                      <span className="studio-badge">{source.writebackEnabled ? `回写至「${source.targetStatusValue}」` : "不回写状态"}</span>
                    </div>
                  </div>
                  <CheckNotionSource key={source.id + source.updatedAt} source={source} />
                  {removeButton({ action: "delete_notion", id: source.id, name: source.name })}
                </article>
              ))}
            </div>}
            <details className="wx-setup-guide" open={notionSources.length === 0}>
              <summary>
                <span>如何创建只读连接并授权数据库？</span>
                <ChevronDown size={15} aria-hidden="true" />
              </summary>
              <ol className="wx-setup-steps">
                <li>
                  <SetupAddress desktop={desktopAddress} href="https://www.notion.so/profile/integrations" label="Notion 集成管理页" />
                  ，创建专用连接，只开启读取内容，复制 Integration Token。
                </li>
                <li>
                  在目标数据库的「··· → 连接」里添加该连接。只授权需要导入的数据库。
                </li>
                <li>
                  复制数据库链接，和密钥一起填入下方表单。保存后点「检测读取」，通过后点「去导入」。
                </li>
              </ol>
            </details>
            <form className="settings-form" onSubmit={(event) => void saveSettings(event, "notion")}>
              <fieldset disabled={formDisabled}>
                <legend>添加 Notion 来源</legend>
                <div className="settings-fields">
                  <StudioField label="来源名称" help="自定义备注，便于区分不同选题库">
                    <input className="studio-control" name="name" required placeholder="例：公众号选题库" />
                  </StudioField>
                  <StudioField label="Integration Token" help="ntn_ 或 secret_ 开头，本机加密保存">
                    <input className="studio-control" name="token" type="password" autoComplete="new-password" placeholder="粘贴 ntn_... 集成密钥" />
                  </StudioField>
                </div>
                <div className="mt-3">
                  <StudioField
                    label="Notion 数据库链接或 Database ID"
                    help={
                      parsedNotionDb.extractedFromUrl
                        ? `已自动从链接识别 Database ID：${parsedNotionDb.databaseId}（查询时自动解析数据源）`
                        : "直接粘贴 Notion 数据库网页链接（https://www.notion.so/...）或 32 位 ID 即可"
                    }
                  >
                    <input
                      className="studio-control"
                      name="databaseId"
                      value={notionDbInput}
                      onChange={(e) => setNotionDbInput(e.target.value)}
                      placeholder="直接粘贴 Notion 数据库页面链接，或填写 Database ID"
                    />
                  </StudioField>
                </div>
                <details className="settings-sub-details">
                  <summary>
                    <span>高级设置：Data Source ID、字段映射与状态回写（通常无需修改）</span>
                    <ChevronDown size={14} aria-hidden="true" />
                  </summary>
                  <div className="settings-sub-details-body space-y-3">
                    <div className="settings-fields">
                      <StudioField label="Data Source ID（可选）" help="仅多数据源数据库需要手动指定">
                        <input className="studio-control" name="dataSourceId" placeholder="通常留空，自动解析" />
                      </StudioField>
                      <StudioField label="标题字段名"><input className="studio-control" name="titleProperty" defaultValue="Name" /></StudioField>
                      <StudioField label="状态字段名"><input className="studio-control" name="statusProperty" defaultValue="Status" /></StudioField>
                      <StudioField label="状态字段类型">
                        <select className="studio-control" name="statusPropertyType" defaultValue="status"><option value="status">状态（status）</option><option value="select">单选（select）</option></select>
                      </StudioField>
                      <StudioField label="回写目标状态"><input className="studio-control" name="targetStatusValue" defaultValue="已入草稿箱" /></StudioField>
                    </div>
                    <label className="flex items-start gap-2 text-sm">
                      <input type="checkbox" name="writebackEnabled" className="mt-1" /> 建稿成功后自动回写 Notion 状态（默认关闭）
                    </label>
                  </div>
                </details>
                <div className="settings-form-foot">
                  <span className="studio-muted text-xs">保存不联网；点击检测、拉取列表或导入时才读取</span>
                  <button className="studio-button studio-button-primary" type="submit"><Plus size={16} aria-hidden="true" /> 添加 Notion 来源</button>
                </div>
              </fieldset>
            </form>
          </section>
        </div>}

        <details hidden={!desktopCredentialsOnly && group !== "ai"} className="settings-card settings-advanced" open>
          <summary>
            <span className="settings-card-icon"><Sparkles size={20} aria-hidden="true" /></span>
            <div className="flex-1">
              <strong>AI 模型配置（一键预设国内 / 国外常用模型）</strong>
              <p className="studio-muted text-xs">
                {desktopCredentialsOnly
                  ? "选择厂商并保存配置即可。此离线预览不连接厂商，也不会产生模型调用费用。"
                  : "选择厂商后填入建议的接口地址和模型 ID。实际可用模型、地区和计费以你的账号为准；仅在「AI 副驾驶」手动触发时调用。"}
              </p>
            </div>
            <span className="studio-badge">{data ? `${aiProviders.length} 项` : "未读取"}</span>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          {data && <div className="settings-accounts">
            {aiProviders.map((provider) => {
              const lifecycle = getAiModelLifecycle(provider.baseUrl, provider.modelId);
              return (
                <article className="settings-row" key={provider.id}>
                  <div className="min-w-0">
                    <h3>{provider.name}</h3>
                    <p>{provider.kind === "gemini" ? "Gemini" : "OpenAI 兼容"} · {provider.modelId || "未指定模型"}</p>
                    <p>接口源站：{endpointOrigin(provider.baseUrl)}（不显示路径和参数）</p>
                    <p>任务：{provider.taskRoles.join(" / ") || "未分配"} · {provider.hasApiKey ? "已配置密钥" : "缺少密钥"}</p>
                    {lifecycle && <p>官方{lifecycle}。原配置未更改，可在下方新增替代配置。</p>}
                  </div>
                  <div className="space-y-2">
                    {desktopCredentialsOnly && <button type="button" className="studio-button studio-button-small"
                      data-testid="replace-ai-key-trigger" disabled={formDisabled}
                      onClick={() => setEditingAiId(provider.id)}>
                      更换密钥
                    </button>}
                    {removeButton({ action: "delete_ai_provider", id: provider.id, name: provider.name })}
                    {desktopCredentialsOnly && editingAiId === provider.id && (
                      <form data-testid="replace-ai-key-form" className="space-y-2"
                        onSubmit={(event) => void replaceAiKey(event, provider.id)}>
                        <StudioField label="新 API Key" help="原密钥不会显示，保存成功后才替换。">
                          <input className="studio-control" name="apiKey" type="password" required
                            autoComplete="new-password" disabled={formDisabled} />
                        </StudioField>
                        <button type="submit" className="studio-button studio-button-primary studio-button-small"
                          disabled={formDisabled}>加密保存新密钥</button>
                        <button type="button" className="studio-button studio-button-small"
                          disabled={formDisabled} onClick={() => setEditingAiId(null)}>取消</button>
                      </form>
                    )}
                  </div>
                </article>
              );
            })}
          </div>}
          <form className="settings-form" onSubmit={(event) => void saveSettings(event, "ai")}>
            <fieldset disabled={formDisabled}>
              <legend>选择模型厂商</legend>

              <div className="ai-preset-section" data-testid="ai-preset-picker">
                <div>
                  <div className="ai-preset-group-label">国内常用模型</div>
                  <div className="ai-preset-grid">
                    {domesticAiPresets.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        data-testid={`ai-preset-${preset.id}`}
                        className={`ai-preset-btn ${selectedAiPresetId === preset.id ? "is-active" : ""}`}
                        aria-pressed={selectedAiPresetId === preset.id}
                        onClick={() => selectAiPreset(preset)}
                      >
                        <strong>{preset.name}</strong>
                        <span>{preset.badge}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="ai-preset-group-label">国外常用模型 / 聚合与自定义</div>
                  <div className="ai-preset-grid">
                    {internationalAiPresets.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        data-testid={`ai-preset-${preset.id}`}
                        className={`ai-preset-btn ${selectedAiPresetId === preset.id ? "is-active" : ""}`}
                        aria-pressed={selectedAiPresetId === preset.id}
                        onClick={() => selectAiPreset(preset)}
                      >
                        <strong>{preset.name}</strong>
                        <span>{preset.badge}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <p className="studio-muted text-xs">
                预设按官方 API 目录核对于 {AI_PRESET_REVIEW_DATE}；不会替换已保存配置。
                {data && selectedAiPreset.modelDocsUrl && <> <SetupAddress key={selectedAiPreset.modelDocsUrl}
                  desktop={desktopAddress} href={selectedAiPreset.modelDocsUrl} label="官方模型目录" /></>}
              </p>

              <div className="settings-fields">
                <div>
                  <StudioField
                    label="API Key（必填）"
                    help={selectedAiPreset.keyGuide}
                  >
                    <input
                      className="studio-control"
                      name="apiKey"
                      data-testid="ai-add-key"
                      type="password"
                      required
                      autoComplete="new-password"
                      value={aiApiKey}
                      onChange={(e) => { setAiApiKey(e.target.value); setKeyCleared(false); }}
                      placeholder={selectedAiPreset.keyPlaceholder}
                    />
                  </StudioField>
                  {keyCleared && <p className="studio-muted text-xs mt-1" role="status">
                    接口已切换，未保存的密钥已清空。请填写对应的 API Key。
                  </p>}
                  {data && !desktopCredentialsOnly && selectedAiPreset.keyConsoleUrl && (
                    <div className="text-xs mt-1"><SetupAddress key={selectedAiPreset.keyConsoleUrl}
                      href={selectedAiPreset.keyConsoleUrl} desktop={desktopAddress}
                      label={`${selectedAiPreset.name} 控制台`} /></div>
                  )}
                </div>

                {selectedAiPreset.models.length > 0 ? (
                  <StudioField label="选用模型" help="按用途分组，也可在下方高级参数填写其他模型 ID 或接入点">
                    <select
                      className="studio-control"
                      aria-label="选用预设模型"
                      value={selectedAiModel?.id ?? "__custom__"}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === "__custom__") {
                          setAiAdvancedOpen(true);
                          return;
                        }
                        selectAiModel(val);
                      }}
                    >
                      {AI_MODEL_GROUPS.map((group) => {
                        const models = selectedAiPreset.models.filter((model) => model.group === group.id);
                        if (models.length === 0) return null;
                        return (
                          <optgroup key={group.id} label={group.label}>
                            {models.map((model) => (
                              <option key={model.id} value={model.id}>
                                {model.label} · {model.id}{model.id === selectedAiPreset.defaultModelId ? "（默认）" : ""}
                              </option>
                            ))}
                          </optgroup>
                        );
                      })}
                      <option value="__custom__">手动填写其他模型 ID…</option>
                    </select>
                  </StudioField>
                ) : (
                  <StudioField label="配置名称" help="例：本机 Ollama 或中转模型">
                    <input
                      className="studio-control"
                      name="name"
                      required
                      value={aiName}
                      onChange={(e) => setAiName(e.target.value)}
                      placeholder="填写配置名称"
                    />
                  </StudioField>
                )}
              </div>

              <div className="mt-3">
                <StudioField label="用于哪些 AI 任务" help="预设仅开放对应任务；自定义模型请按接口能力选择。">
                  <div className="ai-role-chips">
                    {AI_TASK_ROLE_OPTIONS.map((role) => {
                      const allowed = allowedAiRoles.includes(role.id);
                      const active = allowed && aiRoles.includes(role.id);
                      return (
                        <button
                          key={role.id}
                          type="button"
                          className={`ai-chip-btn ${active ? "is-active" : ""} disabled:cursor-not-allowed disabled:opacity-50`}
                          aria-pressed={active}
                          disabled={!allowed}
                          onClick={() => toggleAiRole(role.id)}
                        >
                          {role.label}
                        </button>
                      );
                    })}
                  </div>
                </StudioField>
              </div>

              <details
                className="settings-sub-details"
                open={aiAdvancedOpen || selectedAiPresetId === "custom"}
                onToggle={(e) => setAiAdvancedOpen(e.currentTarget.open)}
              >
                <summary>
                  <span>
                    高级参数：配置名称、接口协议、Base URL 与模型 ID
                    {selectedAiPresetId !== "custom" ? `（已自动填入 ${selectedAiPreset.name} 参数）` : ""}
                  </span>
                  <ChevronDown size={14} aria-hidden="true" />
                </summary>
                <div className="settings-sub-details-body">
                  <div className="settings-fields">
                    {selectedAiPreset.models.length > 0 && (
                      <StudioField label="配置名称">
                        <input
                          className="studio-control"
                          name="name"
                          required
                          value={aiName}
                          onChange={(e) => setAiName(e.target.value)}
                          placeholder="例：DeepSeek 主力"
                        />
                      </StudioField>
                    )}
                    <StudioField label="接口协议">
                      <select
                        className="studio-control"
                        name="kind"
                        value={aiKind}
                        onChange={(e) => {
                          clearUnsubmittedKey();
                          setAiKind(e.target.value === "gemini" ? "gemini" : "openai_compatible");
                        }}
                      >
                        <option value="openai_compatible">OpenAI 兼容协议</option>
                        <option value="gemini">Google Gemini 原生协议</option>
                      </select>
                    </StudioField>
                    <StudioField label="Base URL">
                      <input
                        className="studio-control"
                        name="baseUrl"
                        value={aiBaseUrl}
                        onChange={(e) => {
                          clearUnsubmittedKey();
                          setAiBaseUrl(e.target.value);
                        }}
                        placeholder="https://api.deepseek.com/v1"
                      />
                    </StudioField>
                    <StudioField label="模型 ID">
                      <input
                        className="studio-control"
                        name="modelId"
                        required
                        value={aiModelId}
                        onChange={(e) => selectAiModel(e.target.value)}
                        placeholder="填写厂商提供的模型 ID 或接入点"
                      />
                    </StudioField>
                  </div>
                </div>
              </details>

              <div className="settings-form-foot">
                <span className="studio-muted text-xs">
                  协议：{aiKind === "gemini" ? "Gemini" : "OpenAI 兼容"} · 模型：{aiModelId || "待填写"} · 本机加密保存
                </span>
                <button className="studio-button studio-button-primary" type="submit" data-testid="ai-add-config">
                  <Plus size={16} aria-hidden="true" /> 保存 AI 配置
                </button>
              </div>
            </fieldset>
          </form>
        </details>

        {data && !desktopCredentialsOnly && <>
        <details hidden={group !== "themes"} className="settings-card settings-advanced" open>
          <summary>
            <span className="settings-card-icon"><Palette size={20} aria-hidden="true" /></span>
            <div className="flex-1">
              <strong>自定义 CSS 主题</strong>
              <p className="studio-muted text-xs">
                导入并保存个人排版样式（支持 {"{{PRIMARY}}"} / {"{{FONT_SIZE}}"}），服务端自动剔除 @import、url(...) 等不安全规则并继承沙箱隔离。
              </p>
            </div>
            <span className="studio-badge">{data ? `${customThemes.length} 套` : "未读取"}</span>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          {data && (
            <div className="settings-accounts">
              {customThemes.map((t) => (
                <article className="settings-row" key={t.id}>
                  <div className="min-w-0">
                    <h3>{t.name}</h3>
                    <p>
                      主色：{t.primaryColor} · 字号：{t.fontSize}px
                      {t.description ? ` · ${t.description}` : ""}
                    </p>
                  </div>
                  {removeButton({ action: "delete_custom_theme", id: t.id, name: t.name })}
                </article>
              ))}
            </div>
          )}
          <form className="settings-form" onSubmit={(event) => void saveCustomTheme(event)}>
            <fieldset disabled={formDisabled}>
              <legend>导入 / 新建自定义主题</legend>
              <div className="settings-fields">
                <StudioField label="主题名称">
                  <input className="studio-control" name="themeName" required placeholder="例：深绿学术专栏" />
                </StudioField>
                <StudioField label="主题说明（可选）">
                  <input className="studio-control" name="themeDesc" placeholder="适合长文评测与专栏" />
                </StudioField>
                <StudioField label="默认主色">
                  <input className="studio-control" name="primaryColor" type="color" defaultValue="#16694f" />
                </StudioField>
                <StudioField label="默认字号（12–22）">
                  <input className="studio-control" name="fontSize" type="number" min={12} max={22} defaultValue={15} />
                </StudioField>
              </div>
              <div className="mt-3">
                <StudioField
                  label="自定义 CSS 样式规则"
                  help="面向 .wx-article 下的标签编写规则；禁止 @import、url(...)、expression(...) 与 </style>。"
                >
                  <textarea
                    className="studio-control font-mono text-xs"
                    name="cssText"
                    rows={5}
                    required
                    placeholder=".wx-article h2 { color: {{PRIMARY}}; border-bottom: 2px solid {{PRIMARY}}; padding-bottom: 4px; }"
                  />
                </StudioField>
              </div>
              {themePreview && (
                <div className="mt-3 space-y-2">
                  {themePreview.strippedWarnings.length > 0 && (
                    <p className="studio-note" data-tone="warn">
                      安全清理提示：{themePreview.strippedWarnings.join("；")}
                    </p>
                  )}
                  <iframe
                    title="自定义主题安全隔离预览"
                    sandbox=""
                    srcDoc={`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none';"><style>body{margin:0;padding:12px;background:#fff;}</style></head><body>${themePreview.html}</body></html>`}
                    className="w-full h-44 rounded border border-slate-300 bg-white"
                  />
                </div>
              )}
              <div className="settings-form-foot">
                <button
                  type="button"
                  className="studio-button"
                  onClick={(e) => {
                    const form = e.currentTarget.form;
                    if (form) void previewCustomTheme(form);
                  }}
                >
                  安全预览
                </button>
                <button className="studio-button studio-button-primary" type="submit">
                  <Plus size={16} aria-hidden="true" /> 保存自定义主题
                </button>
              </div>
            </fieldset>
          </form>
        </details>

        {!desktopProduct && <details hidden={group !== "scripts"} className="settings-card settings-advanced" open>
          <summary>
            <span className="settings-card-icon"><Terminal size={20} aria-hidden="true" /></span>
            <div className="flex-1">
              <strong>OpenCode / 本地脚本 API（`/api/v1/*`）</strong>
              <p className="studio-muted text-xs">
                仅绑定 127.0.0.1，需通过 Authorization: Bearer 鉴权（禁止放进 URL）；复用同一套草稿确认、图片硬门槛与防重放状态机。
              </p>
            </div>
            <span className="studio-badge" data-tone={hasLocalApiToken ? "success" : undefined}>
              {hasLocalApiToken ? "已启用令牌" : "未启用"}
            </span>
            <ChevronDown size={18} aria-hidden="true" />
          </summary>
          <div className="settings-form space-y-3">
            <p className="studio-muted text-xs">
              生成或轮换令牌后仅显示一次，旧令牌立即失效；调用说明见 <code>docs/opencode-api.md</code>。
            </p>
            {generatedApiToken && (
              <div className="studio-note" data-tone="warn" role="status">
                <div className="min-w-0 space-y-1">
                  <strong>请立即复制保存（刷新页面后不再回显）：</strong>
                  <code className="block break-all text-xs select-all">{generatedApiToken}</code>
                </div>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={formDisabled}
                className="studio-button studio-button-primary"
                onClick={async () => {
                  setSaving(true);
                  setNotice(null);
                  const res = await apiJson<{ token?: string; notice?: string; error?: string }>("/api/settings", {
                    method: "POST",
                    body: JSON.stringify({ action: "rotate_local_api_token" }),
                  }).catch(() => null);
                  setSaving(false);
                  if (res?.ok && res.data.token) {
                    setGeneratedApiToken(res.data.token);
                    setNotice({ tone: "success", text: res.data.notice ?? "已生成本地脚本 API 令牌。" });
                    await reload();
                  } else {
                    setNotice({ tone: "danger", text: res?.data.error ?? "生成令牌失败。" });
                  }
                }}
              >
                {hasLocalApiToken ? "轮换新令牌（旧令牌立即失效）" : "生成本机 API 令牌"}
              </button>
              {hasLocalApiToken && (
                <button
                  type="button"
                  disabled={formDisabled}
                  className="studio-button"
                  onClick={async () => {
                    setSaving(true);
                    setNotice(null);
                    const { error: errText } = await mutate({ action: "revoke_local_api_token" });
                    setSaving(false);
                    if (errText) setNotice({ tone: "danger", text: errText });
                    else {
                      setGeneratedApiToken("");
                      setNotice({ tone: "success", text: "已吊销本机脚本 API 令牌。" });
                      await reload();
                    }
                  }}
                >
                  吊销令牌
                </button>
              )}
            </div>
          </div>
        </details>}
        </>}
      </main>

      {deleteTarget && (
        <StudioDialog title="移除本机连接配置？" eyebrow="不会删除平台稿件" busy={saving}
          fallbackFocusRef={headingRef} onDismiss={() => setDeleteTarget(null)}>
          <div className="studio-note" data-tone="warn">
            <p>将从本机移除「{deleteTarget.name}」及对应连接。之后使用这个连接的操作可能需要重新配置。</p>
          </div>
          {deleteError && <p className="studio-note mt-2" data-tone="danger" role="alert">{deleteError}</p>}
          <div className="studio-dialog-footer">
            <button className="studio-button" type="button" disabled={saving} onClick={() => setDeleteTarget(null)}>取消</button>
            <button className="studio-button studio-button-danger" type="button" disabled={saving} onClick={() => void deleteConnection()}>
              {saving ? "正在移除…" : "确认移除"}
            </button>
          </div>
        </StudioDialog>
      )}
    </div>
  );
}
