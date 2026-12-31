"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ClipboardCheck,
  ClipboardCopy,
  Code2,
  Crop,
  FileDown,
  FileSliders,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Maximize2,
  Palette,
  Save,
  ScanText,
  Send,
  Smartphone,
  Sparkles,
  Square,
  Wrench,
  X,
} from "lucide-react";
import { EditorToolDrawer, type EditorToolTab, type PendingQuickRewrite } from "./editor-tool-drawer";
import { ArchiveDialog } from "./draft-safety-dialog";
import { EditorUtilities, WritingStats } from "./editor-utilities";
import { useEditRecovery } from "./use-edit-recovery";
import { useDailyBackup } from "./use-draft-library";
import { getAiTaskAvailability } from "@/lib/ai-presets";
import { preferredAccount, remember } from "@/lib/draft-library";
import type { CreatorPreferences } from "@/lib/creator-preferences";
import { HtmlSourceTools } from "./html-source-tools";
import {
  MarkdownEditorSurface,
  type MarkdownEditorHandle,
  type MarkdownSelectionSnapshot,
  type SlashTriggerState,
} from "./markdown-editor-surface";
import {
  MarkdownToolbar,
  SlashCommandPopover,
  type SlashCommandItem,
} from "./markdown-toolbar";
import {
  OPERATION_LABEL,
  PhonePreviewPane,
  WRITEBACK_LABEL,
  type ThemeSummaryView,
} from "./preview-publish-pane";
import {
  PublishConfirmDialog,
  ReconcileOperationDialog,
  type OnlineWechatDraftItem,
  type PreparedPublishView,
} from "./publish-dialogs";
import { APP_PRIOR_PAGE_SESSION_KEY, StudioShellHeader } from "./studio-shell";
import { EmptyState, Segmented, StudioDialog } from "../workbench-ui";
import { apiJson } from "@/lib/client-api";
import { isMarkdownAiTask } from "@/lib/ai-presets";
import type { RichTextCopyResult } from "@/lib/renderer";
import {
  inspectLocalImageFile,
  isAcceptedLocalImageFile,
  renderCover235Blob,
  uploadCoverBlob,
  type LocalCoverInspection,
} from "@/lib/cover-image-client";
import type {
  AiCandidateRecord,
  AiProviderPublic,
  DraftWarning,
  EditMode,
  HtmlSourceDiagnostic,
  LocalDraft,
  PublishOperationRecord,
  WechatAccountPublic,
} from "@/lib/types";

const SOURCE_LABEL: Record<LocalDraft["sourceType"], string> = {
  local: "本地",
  notion_db: "Notion 数据源",
  notion_page: "Notion 单页",
};

/**
 * Strips external http(s) <img src="..."> in preview HTML so the sandboxed iframe
 * NEVER triggers outbound network requests (R04). Local /api/assets/<id> images remain visible.
 */
function isolatePreviewExternalImages(html: string): string {
  return html
    .replace(/src="asset:\/\/([a-zA-Z0-9_-]+)"/g, 'src="/api/assets/$1"')
    .replace(
      /<img\b[^>]*\bsrc=["']https?:\/\/[^"']+["'][^>]*>/gi,
      '<p style="margin:12px 0;padding:10px 12px;border:1px dashed #64748b;background:#f8fafc;color:#475569;border-radius:6px;font-size:12px;">【外链图片已在隔离预览中阻止自动外连，推稿时经安全校验下载转存】</p>'
    );
}

/**
 * Single authoritative editor, autosave, conflict-protection, preview, AI, and controlled publish
 * workspace mounted exclusively by `/editor/[id]`.
 */
export function DraftEditorWorkspace({ draftId }: { draftId: string }) {
  const router = useRouter();

  const [accounts, setAccounts] = useState<WechatAccountPublic[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [aiProviders, setAiProviders] = useState<AiProviderPublic[]>([]);
  const [canManagePersonas, setCanManagePersonas] = useState(false);
  const [themes, setThemes] = useState<ThemeSummaryView[]>([]);

  const [loadState, setLoadState] = useState<"loading" | "ready" | "not_found" | "error">("loading");
  const [loadErrorMsg, setLoadErrorMsg] = useState("");
  const [activeDraft, setActiveDraft] = useState<LocalDraft | null>(null);
  const [creatingCopy, setCreatingCopy] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const [backupEnabled, setBackupEnabled] = useState(false);
  const backupError = useDailyBackup(backupEnabled && Boolean(activeDraft && activeDraft.revision > 1));
  const { capture, retire, refresh: refreshRecovery, session, pending, warning } = useEditRecovery(draftId);

  // Desktop drawer & narrow viewport pane state
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<EditorToolTab>("proof");
  const hasAi = aiProviders.some((provider) => provider.hasApiKey);
  const canRewrite = aiProviders.some((provider) =>
    provider.hasApiKey && getAiTaskAvailability(provider, "selection_rewrite") !== "incompatible"
  );
  const writingTool = hasAi ? "ai" : "proof";
  const [narrowPane, setNarrowPane] = useState<"editor" | "preview" | "tools">("editor");

  // Trigger refs for Escape focus restoration
  const triggerRefs = useRef<Record<EditorToolTab, HTMLButtonElement | null>>({
    meta: null,
    theme: null,
    check: null,
    proof: null,
    snippets: null,
    ai: null,
  });
  const lastDrawerTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Race-safe autosave, stale-response protection, unmount/nav & browser-back guard
  const mountedRef = useRef<boolean>(true);
  const activeDraftRef = useRef<LocalDraft | null>(null);
  const conflictLatestRef = useRef<LocalDraft | null>(null);
  const editVersionRef = useRef<number>(0);
  const dirtyRef = useRef<boolean>(false);
  const inFlightSaveRef = useRef<Promise<LocalDraft | null> | null>(null);
  const aiApplyInFlightRef = useRef(false);
  const creatingCopyRef = useRef<boolean>(false);
  const guardPushedRef = useRef<boolean>(false);
  const allowBackRef = useRef<boolean>(false);
  const leavingRef = useRef<boolean>(false);
  const hasPriorAppPageRef = useRef<boolean>(false);

  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exportTarget, setExportTarget] = useState<Pick<LocalDraft, "id" | "revision" | "title"> | null>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const copyTextRef = useRef<HTMLTextAreaElement>(null);
  const copyingRef = useRef(false);
  const [copying, setCopying] = useState(false);
  const [manualCopy, setManualCopy] = useState<Pick<RichTextCopyResult,
    "plainText" | "missingImageCount" | "hasCoverReminder"> | null>(null);
  const [conflictLatest, setConflictLatest] = useState<LocalDraft | null>(null);
  const [sourceUnavailable, setSourceUnavailable] = useState(false);
  const [pendingNavHref, setPendingNavHref] = useState<string | null>(null);
  const [pendingBackNav, setPendingBackNav] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{
    type: "info" | "success" | "error";
    text: string;
  } | null>(null);
  const [htmlSwitchPrompt, setHtmlSwitchPrompt] = useState(false);
  const [formattingHtml, setFormattingHtml] = useState(false);
  const [htmlRecovery, setHtmlRecovery] = useState<{
    draftId: string;
    revision: number;
    editVersion: number;
    source: string;
    baseRevision: number | null;
  } | null>(null);

  // Rendered preview
  const [preview, setPreview] = useState<{
    draftId: string;
    html: string;
    rawHtmlChars: number;
    rawHtmlBytes: number;
    warnings: DraftWarning[];
    htmlSource?: string;
    diagnostics?: HtmlSourceDiagnostic[];
    failed: boolean;
  } | null>(null);

  // Publish modal & operations
  const [prepared, setPrepared] = useState<PreparedPublishView | null>(null);
  const [confirmCreateNew, setConfirmCreateNew] = useState(false);
  const [confirmDegraded, setConfirmDegraded] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [operationHistory, setOperationHistory] = useState<{
    draftId: string;
    items: PublishOperationRecord[];
    error: string;
  } | null>(null);
  const historyRequestRef = useRef(0);

  // Manual reconciliation modal for pending_verification operations
  const [reconcileTarget, setReconcileTarget] = useState<PublishOperationRecord | null>(null);
  const [reconcileMode, setReconcileMode] = useState<
    "link_verified_draft" | "acknowledge_risk_allow_new"
  >("link_verified_draft");
  const [reconcileDraftIdInput, setReconcileDraftIdInput] = useState("");
  const [reconcileNoteInput, setReconcileNoteInput] = useState("");
  const [reconcileRiskChecked, setReconcileRiskChecked] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileLookup, setReconcileLookup] = useState<{
    operationId: string;
    items: OnlineWechatDraftItem[];
    error?: string;
  } | null>(null);
  const [reconcileLookupLoading, setReconcileLookupLoading] = useState(false);

  const coverInputRef = useRef<HTMLInputElement>(null);
  const inlineImgInputRef = useRef<HTMLInputElement>(null);
  const markdownEditorRef = useRef<MarkdownEditorHandle>(null);
  const htmlEditorRef = useRef<MarkdownEditorHandle>(null);
  const pushActionRef = useRef<HTMLButtonElement>(null);
  const historyActionRef = useRef<HTMLButtonElement>(null);
  const conflictAlertRef = useRef<HTMLDivElement>(null);
  const titleTextareaRef = useRef<HTMLTextAreaElement>(null);

  // A2: `/` slash command popover, late inline image receipt guard, and pure-local cover crop modal
  const [slashState, setSlashState] = useState<SlashTriggerState | null>(null);
  const [markdownSelection, setMarkdownSelection] = useState<MarkdownSelectionSnapshot | null>(null);
  const [pendingQuickRewrite, setPendingQuickRewrite] = useState<PendingQuickRewrite | null>(null);
  const quickRewriteSeqRef = useRef<number>(0);
  const [pendingLateImage, setPendingLateImage] = useState<{
    draftId: string;
    assetRef: string;
    filename: string;
    label: string;
  } | null>(null);

  interface CoverCropModalState {
    draftId: string;
    inspection: LocalCoverInspection;
    mode: "crop" | "pad" | "original";
    renderedPreviewUrl: string | null;
    renderedBlob: Blob | null;
    rendering: boolean;
    uploading: boolean;
    error: string;
  }
  const [coverCropModal, setCoverCropModal] = useState<CoverCropModalState | null>(null);
  const coverCropModalRef = useRef<CoverCropModalState | null>(null);
  coverCropModalRef.current = coverCropModal;
  const coverRenderSeqRef = useRef<number>(0);

  const dismissCoverCropModal = useCallback(() => {
    coverRenderSeqRef.current += 1;
    const current = coverCropModalRef.current;
    if (current) {
      URL.revokeObjectURL(current.inspection.previewUrl);
      if (current.renderedPreviewUrl) {
        URL.revokeObjectURL(current.renderedPreviewUrl);
      }
    }
    setCoverCropModal(null);
  }, []);

  useEffect(() => {
    return () => {
      const current = coverCropModalRef.current;
      if (current) {
        URL.revokeObjectURL(current.inspection.previewUrl);
        if (current.renderedPreviewUrl) {
          URL.revokeObjectURL(current.renderedPreviewUrl);
        }
      }
    };
  }, []);

  useEffect(() => {
    const draft = activeDraftRef.current;
    if (loadState !== "ready" || draft?.id !== draftId || draft.revision !== 1 ||
        draft.sourceType !== "local" || draft.title || draft.markdown || draft.htmlRefined ||
        window.location.hash || document.activeElement !== document.body) return;
    titleTextareaRef.current?.focus({ preventScroll: true });
  }, [draftId, loadState]);

  // Auto-grow title textarea so long 64-char titles display fully without clipping or scrollbars
  useEffect(() => {
    const el = titleTextareaRef.current;
    if (!el || activeDraft?.title === undefined) return;
    let width = -1;
    const resize = () => {
      if (!el.clientWidth || el.clientWidth === width) return;
      width = el.clientWidth;
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeDraft?.title]);

  const ensureHistoryGuard = useCallback(() => {
    if (typeof window === "undefined" || guardPushedRef.current) return;
    const currentState =
      window.history.state && typeof window.history.state === "object"
        ? (window.history.state as Record<string, unknown>)
        : {};
    window.history.pushState(
      { ...currentState, __a1UnsavedGuard: true, __a1DraftId: draftId },
      "",
      window.location.href
    );
    guardPushedRef.current = true;
  }, [draftId]);

  const setConflictState = useCallback(
    (latest: LocalDraft | null) => {
      conflictLatestRef.current = latest;
      setConflictLatest(latest);
      if (latest) {
        ensureHistoryGuard();
      }
    },
    [ensureHistoryGuard]
  );

  const focusConflictAlert = useCallback(() => {
    setNarrowPane("editor");
    requestAnimationFrame(() => {
      conflictAlertRef.current?.focus({ preventScroll: false });
    });
  }, []);

  const activateSavedDraft = useCallback((draft: LocalDraft) => {
    editVersionRef.current += 1;
    activeDraftRef.current = draft;
    dirtyRef.current = false;
    conflictLatestRef.current = null;
    setActiveDraft(draft);
    setDirty(false);
    setConflictLatest(null);
    setSourceUnavailable(false);
    setPendingNavHref(null);
    setPendingBackNav(false);
    setHtmlSwitchPrompt(false);
    setSlashState(null);
    setMarkdownSelection(null);
    setPendingQuickRewrite(null);
    setExportTarget(null);
    setManualCopy(null);
    setPendingLateImage(null);
  }, []);

  const openToolDrawer = useCallback(
    (tab: EditorToolTab, triggerEl?: HTMLButtonElement | null) => {
      setFocusMode(false);
      if (triggerEl) {
        lastDrawerTriggerRef.current = triggerEl;
      } else if (triggerRefs.current[tab]) {
        lastDrawerTriggerRef.current = triggerRefs.current[tab];
      }
      if (drawerOpen && drawerTab === tab && window.innerWidth >= 960) {
        setDrawerOpen(false);
        setNarrowPane("editor");
        return;
      }
      setDrawerTab(tab);
      setDrawerOpen(true);
      if (typeof window !== "undefined" && window.innerWidth < 960) {
        setNarrowPane("tools");
      }
    },
    [drawerOpen, drawerTab]
  );

  const closeToolDrawer = useCallback(() => {
    setDrawerOpen(false);
    // Window may have been widened after opening the tools on a phone-sized view.
    setNarrowPane("editor");
    const target = lastDrawerTriggerRef.current ?? triggerRefs.current[drawerTab] ?? triggerRefs.current.proof;
    requestAnimationFrame(() => {
      if (target?.isConnected && target.getClientRects().length) target.focus({ preventScroll: true });
      else (markdownEditorRef.current ?? htmlEditorRef.current)?.focus();
    });
  }, [drawerTab]);

  useEffect(() => {
    mountedRef.current = true;
    leavingRef.current = false;
    if (typeof window !== "undefined") {
      let hasSessionEntry = false;
      try {
        hasSessionEntry = window.sessionStorage.getItem(APP_PRIOR_PAGE_SESSION_KEY) === "1";
      } catch {
        hasSessionEntry = false;
      }
      const prior = document.referrer ? new URL(document.referrer) : null;
      hasPriorAppPageRef.current = hasSessionEntry ||
        (prior?.origin === window.location.origin && prior.pathname !== `/editor/${encodeURIComponent(draftId)}`);
    }
    return () => {
      mountedRef.current = false;
    };
  }, [draftId]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!leavingRef.current && (dirtyRef.current || conflictLatestRef.current)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  const loadDraftAndSettings = useCallback(async () => {
    setLoadState("loading");
    setLoadErrorMsg("");
    const [draftRes, settingsRes] = await Promise.all([
      apiJson<{ draft?: LocalDraft; error?: string }>(
        `/api/drafts/${encodeURIComponent(draftId)}`
      ).catch(() => null),
      apiJson<{
        wechatAccounts: WechatAccountPublic[];
        aiProviders: AiProviderPublic[];
        desktopCredentialsOnly: boolean;
        themes: ThemeSummaryView[];
        creatorPreferences?: CreatorPreferences;
      }>("/api/settings").catch(() => null),
    ]);

    setCanManagePersonas(Boolean(settingsRes?.ok && !settingsRes.data.desktopCredentialsOnly));
    if (settingsRes?.ok) {
      setAccounts(settingsRes.data.wechatAccounts);
      setAiProviders(settingsRes.data.aiProviders ?? []);
      setThemes(settingsRes.data.themes);
      setFocusMode(settingsRes.data.creatorPreferences?.focusOnOpen === true);
      setBackupEnabled(settingsRes.data.creatorPreferences?.autoBackup !== false);
      setSelectedAccountId(preferredAccount(settingsRes.data.wechatAccounts)?.id ?? "");
    }

    if (!draftRes) {
      setLoadState("error");
      setLoadErrorMsg("无法读取本机草稿服务，请检查本机服务状态后重试。");
      return;
    }
    if (draftRes.status === 404) {
      setLoadState("not_found");
      setLoadErrorMsg(draftRes.data.error ?? "未找到该草稿，可能已被移除或链接有误。");
      return;
    }
    if (!draftRes.ok || !draftRes.data.draft) {
      setLoadState("error");
      setLoadErrorMsg(draftRes.data.error ?? "加载草稿失败，请重试。");
      return;
    }

    activateSavedDraft(draftRes.data.draft);
    refreshRecovery();
    setLoadState("ready");
    const hash = window.location.hash;
    if (hash === "#publish-history" || hash === "#theme" || hash === "#proofread") {
      setFocusMode(false);
      setDrawerTab(hash === "#theme" ? "theme" : hash === "#proofread" ? "proof" : "check");
      setDrawerOpen(true);
      if (window.innerWidth < 960) setNarrowPane("tools");
    }
  }, [draftId, activateSavedDraft, refreshRecovery]);

  useEffect(() => {
    void loadDraftAndSettings();
  }, [loadDraftAndSettings]);

  const loadOperations = useCallback(async (targetDraftId?: string) => {
    if (!targetDraftId || activeDraftRef.current?.id !== targetDraftId) return;
    const request = ++historyRequestRef.current;
    const res = await apiJson<{ operations: PublishOperationRecord[] }>(
      `/api/publish?draftId=${encodeURIComponent(targetDraftId)}`
    ).catch(() => null);
    if (historyRequestRef.current === request && activeDraftRef.current?.id === targetDraftId) {
      setOperationHistory(
        res?.ok
          ? { draftId: targetDraftId, items: res.data.operations, error: "" }
          : { draftId: targetDraftId, items: [], error: "暂时无法读取推稿记录。" }
      );
    }
  }, []);

  useEffect(() => {
    void loadOperations(activeDraft?.id);
  }, [activeDraft?.id, loadOperations]);

  useEffect(() => {
    if (!activeDraft) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const action =
        activeDraft.activeMode === "html" && activeDraft.htmlRefined !== null
          ? "sanitize_html"
          : "render_markdown";
      const res = await apiJson<{ html: string; warnings: DraftWarning[]; diagnostics?: HtmlSourceDiagnostic[] }>("/api/render", {
        method: "POST",
        body: JSON.stringify({
          action,
          markdown: activeDraft.markdown,
          html: activeDraft.htmlRefined ?? "",
          themeId: activeDraft.themeId,
          primaryColor: activeDraft.themePrimaryColor,
          fontSize: activeDraft.themeFontSize,
          externalLinksAsFootnotes: activeDraft.externalLinksAsFootnotes,
        }),
      }).catch(() => null);
      if (!cancelled) {
        setPreview(
          res?.ok
            ? {
                draftId: activeDraft.id,
                html: isolatePreviewExternalImages(res.data.html),
                rawHtmlChars: res.data.html.length,
                rawHtmlBytes: new TextEncoder().encode(res.data.html).length,
                warnings: res.data.warnings,
                htmlSource: action === "sanitize_html" ? activeDraft.htmlRefined ?? "" : undefined,
                diagnostics: res.data.diagnostics,
                failed: false,
              }
            : {
                draftId: activeDraft.id,
                html: "",
                rawHtmlChars: 0,
                rawHtmlBytes: 0,
                warnings: [],
                htmlSource: action === "sanitize_html" ? activeDraft.htmlRefined ?? "" : undefined,
                failed: true,
              }
        );
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeDraft]);

  const allWarnings = useMemo(() => {
    if (!activeDraft) return [];
    const list: DraftWarning[] = [
      ...activeDraft.warnings,
      ...(preview?.draftId === activeDraft.id ? preview.warnings : []),
    ];
    if (
      activeDraft.htmlRefined !== null &&
      activeDraft.htmlBaseRevision !== null &&
      activeDraft.revision > activeDraft.htmlBaseRevision &&
      activeDraft.activeMode === "markdown"
    ) {
      list.push({
        code: "HTML_DIVERGED",
        message: `已存在基于 v${activeDraft.htmlBaseRevision} 的 HTML 精修稿，当前 Markdown 已演进到 v${activeDraft.revision}，两个版本已分叉。`,
        blocking: false,
      });
    }
    return [
      ...new Map(
        list.map((warning) => [
          JSON.stringify([warning.code, warning.location, warning.message, warning.blocking]),
          warning,
        ])
      ),
    ];
  }, [activeDraft, preview]);

  function patchLocalDraft(patch: Partial<LocalDraft>) {
    const current = activeDraftRef.current;
    if (!current) return;
    const next = { ...current, ...patch };
    editVersionRef.current += 1;
    setManualCopy(null);
    capture(next, editVersionRef.current);
    activeDraftRef.current = next;
    dirtyRef.current = true;
    ensureHistoryGuard();
    setActiveDraft(next);
    setDirty(true);
  }

  async function applyAiCandidate(candidate: AiCandidateRecord, payload: Record<string, unknown>): Promise<boolean> {
    const initial = activeDraftRef.current;
    const getConflict = () => conflictLatestRef.current;
    const isCurrentPage = () =>
      mountedRef.current && !leavingRef.current &&
      window.location.pathname === `/editor/${encodeURIComponent(draftId)}` &&
      activeDraftRef.current?.id === candidate.draftId;
    if (!isCurrentPage()) return false;
    if (!initial || initial.revision !== candidate.baseRevision ||
      dirtyRef.current || getConflict() || inFlightSaveRef.current || aiApplyInFlightRef.current ||
      (isMarkdownAiTask(candidate.taskType) && initial.activeMode !== "markdown")
    ) {
      throw new Error("当前稿件已编辑、变更版本或正在保存。请先处理未保存内容，再决定是否应用候选。");
    }

    const version = editVersionRef.current;
    aiApplyInFlightRef.current = true;
    try {
      const result = await apiJson<{ draft?: LocalDraft; latest?: LocalDraft; error?: string }>("/api/ai/apply", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          draftId: candidate.draftId,
          baseRevision: candidate.baseRevision,
          expectedMode: candidate.targetMode,
          taskType: candidate.taskType,
        }),
      });
      if (!isCurrentPage()) return false;
      const current = activeDraftRef.current;
      if (!current) return false;
      const received = result.ok ? result.data.draft : result.status === 409 ? result.data.latest : undefined;
      if (!received || received.id !== current.id) {
        throw new Error(result.data.error ?? "无法确认 AI 应用结果。当前正文未被覆盖。");
      }
      if (received.revision <= current.revision) {
        if (!result.ok) throw new Error(result.data.error ?? "候选不再适用，当前编辑仍保留。");
        return false;
      }
      if ((getConflict()?.revision ?? 0) > received.revision) {
        return false;
      }
      if (!result.ok || editVersionRef.current !== version || dirtyRef.current ||
        current.revision !== initial.revision || current.activeMode !== initial.activeMode || conflictLatestRef.current
      ) {
        setConflictState(received);
        setStatusBanner({
          type: "info",
          text: "AI 应用期间稿件状态已变化。当前编辑仍保留，可另存本地内容或加载服务器版本。",
        });
        focusConflictAlert();
        return false;
      }
      activateSavedDraft(received);
      if (candidate.taskType === "layout_html" && initial.htmlRefined !== null) {
        setHtmlRecovery({ draftId: initial.id, revision: received.revision, editVersion: editVersionRef.current,
          source: initial.htmlRefined, baseRevision: initial.htmlBaseRevision });
      }
      setStatusBanner({ type: "success", text: `已应用 AI 候选至草稿（当前版本 v${received.revision}）。` });
      return true;
    } finally {
      aiApplyInFlightRef.current = false;
    }
  }

  const handleSave = useCallback(
    async (opts: { silent?: boolean } = {}): Promise<LocalDraft | null> => {
      while (inFlightSaveRef.current) {
        await inFlightSaveRef.current;
      }
      const snapshotToSave = activeDraftRef.current;
      if (!snapshotToSave) return null;
      if (!dirtyRef.current) return snapshotToSave;

      const sentDraftId = snapshotToSave.id;
      const sentEditVersion = editVersionRef.current;

      const run = (async (): Promise<LocalDraft | null> => {
        setSaving(true);
        if (!opts.silent) setStatusBanner(null);

        const res = await apiJson<{
          draft?: LocalDraft;
          conflict?: boolean;
          latest?: LocalDraft;
          error?: string;
        }>(`/api/drafts/${encodeURIComponent(sentDraftId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            expectedRevision: snapshotToSave.revision,
            title: snapshotToSave.title,
            author: snapshotToSave.author,
            digest: snapshotToSave.digest,
            coverAssetId: snapshotToSave.coverAssetId,
            markdown: snapshotToSave.markdown,
            htmlRefined: snapshotToSave.htmlRefined,
            activeMode: snapshotToSave.activeMode,
            htmlBaseRevision: snapshotToSave.htmlBaseRevision,
            themeId: snapshotToSave.themeId,
            themePrimaryColor: snapshotToSave.themePrimaryColor,
            themeFontSize: snapshotToSave.themeFontSize,
            externalLinksAsFootnotes: snapshotToSave.externalLinksAsFootnotes,
          }),
        }).catch(() => null);

        setSaving(false);
        if (!res) {
          if (activeDraftRef.current?.id === sentDraftId) {
            setStatusBanner({
              type: "error",
              text: "未能确认保存结果，当前编辑仍保留。请重试或处理版本冲突。",
            });
          }
          return null;
        }

        if (res.status === 404 && activeDraftRef.current?.id === sentDraftId) {
          setSourceUnavailable(true);
          focusConflictAlert();
          return null;
        }
        if (res.status === 409 && res.data.latest) {
          if (activeDraftRef.current?.id === sentDraftId) setSourceUnavailable(false);
          if (activeDraftRef.current?.id === sentDraftId) {
            setConflictState(res.data.latest);
            setStatusBanner({
              type: "error",
              text: "保存冲突：其他标签页已保存新版本。你当前的未保存修改已保留，请选择加载最新稿或另存为新副本。",
            });
            focusConflictAlert();
          }
          return null;
        }

        if (!res.ok || !res.data.draft) {
          if (activeDraftRef.current?.id === sentDraftId) {
            setStatusBanner({
              type: "error",
              text: res.data.error ?? "保存失败",
            });
          }
          return null;
        }

        const saved = res.data.draft;
        if (activeDraftRef.current?.id === sentDraftId) setSourceUnavailable(false);
        retire(sentDraftId, sentEditVersion);
        const current = activeDraftRef.current;
        if (current?.id === sentDraftId && current.revision < saved.revision) {
          if (editVersionRef.current === sentEditVersion) {
            activeDraftRef.current = saved;
            setActiveDraft(saved);
            setDirty(false);
            dirtyRef.current = false;
            setConflictState(null);
            if (!opts.silent) {
              setStatusBanner({
                type: "success",
                text: `已保存本地草稿 (v${saved.revision})`,
              });
            }
          } else {
            const merged = { ...current, revision: saved.revision, updatedAt: saved.updatedAt };
            activeDraftRef.current = merged;
            setActiveDraft(merged);
            setConflictState(null);
          }
        }
        return saved;
      })();

      inFlightSaveRef.current = run;
      try {
        return await run;
      } finally {
        if (inFlightSaveRef.current === run) {
          inFlightSaveRef.current = null;
        }
      }
    },
    [focusConflictAlert, setConflictState, retire]
  );

  // Debounced autosave (1200ms after edit, paused on conflict or explicit discard-and-leave)
  useEffect(() => {
    if (!dirty || !activeDraft || conflictLatest || sourceUnavailable) return;
    const timer = setTimeout(() => {
      if (
        !leavingRef.current &&
        dirtyRef.current &&
        !inFlightSaveRef.current &&
        !conflictLatestRef.current
      ) {
        void handleSave({ silent: true });
      }
    }, 1200);
    return () => clearTimeout(timer);
  }, [dirty, activeDraft, conflictLatest, sourceUnavailable, handleSave]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector("dialog[open]")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave]);

  const flushBeforeLeavingCurrentDraft = useCallback(async (): Promise<boolean> => {
    if (inFlightSaveRef.current) {
      await inFlightSaveRef.current;
    }
    if (!activeDraftRef.current || !dirtyRef.current) {
      return true;
    }
    if (conflictLatestRef.current) {
      return false;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!dirtyRef.current) return true;
      const saved = await handleSave({ silent: true });
      if (!saved) return false;
    }
    return !dirtyRef.current;
  }, [handleSave]);

  const ensureSavedForAi = useCallback(async (): Promise<LocalDraft | null> => {
    if (conflictLatestRef.current) {
      setStatusBanner({ type: "error", text: "存在版本冲突，请先处理冲突后再发起 AI 操作。" });
      focusConflictAlert();
      return null;
    }
    if (dirtyRef.current || inFlightSaveRef.current) {
      const flushed = await flushBeforeLeavingCurrentDraft();
      if (!flushed || conflictLatestRef.current || dirtyRef.current) {
        setStatusBanner({
          type: "error",
          text: "保存未完成或存在版本冲突，已取消自动发起 AI；请先处理当前草稿状态。",
        });
        focusConflictAlert();
        return null;
      }
    }
    return activeDraftRef.current;
  }, [flushBeforeLeavingCurrentDraft, focusConflictAlert]);

  const handleQuickRewriteTrigger = useCallback(
    async (instruction: string, autoRun: boolean) => {
      const current = activeDraftRef.current;
      if (!current || current.activeMode !== "markdown" || !markdownSelection) return;
      const capturedSelection = { ...markdownSelection };
      const saved = await ensureSavedForAi();
      if (!saved || activeDraftRef.current?.id !== current.id) return;
      if (activeDraftRef.current.activeMode !== "markdown") return;
      setFocusMode(false);
      setDrawerTab("ai");
      setDrawerOpen(true);
      if (typeof window !== "undefined" && window.innerWidth < 960) {
        setNarrowPane("tools");
      }
      quickRewriteSeqRef.current += 1;
      setPendingQuickRewrite({
        id: quickRewriteSeqRef.current,
        instruction,
        autoRun,
        selection: capturedSelection,
      });
    },
    [ensureSavedForAi, markdownSelection]
  );

  const handleInsertAtCaret = useCallback((text: string): boolean => {
    const current = activeDraftRef.current;
    if (!current || current.activeMode !== "markdown" || !markdownEditorRef.current) {
      setStatusBanner({ type: "error", text: "当前不是 Markdown 编辑模式，无法插入正文。" });
      return false;
    }
    markdownEditorRef.current.insertAtCaret(text);
    setStatusBanner({ type: "success", text: "已将 AI 内容插入当前光标位置。" });
    return true;
  }, []);

  function handleInsertPersonaSnippet(position: "start" | "end", snippet: string) {
    const current = activeDraftRef.current;
    const trimmed = snippet.trim();
    if (!current || !trimmed) return;
    if (current.activeMode !== "markdown") {
      setStatusBanner({ type: "error", text: "请先切回 Markdown 模式后再插入人设导语或结尾。" });
      return;
    }
    const sep = current.markdown.includes("\r\n") ? "\r\n" : "\n";
    const normalizedSnippet = trimmed.replace(/\r?\n/g, sep);
    const body = current.markdown;
    const nextMarkdown =
      position === "start"
        ? body.trim()
          ? `${normalizedSnippet}${sep}${sep}${body}`
          : normalizedSnippet
        : body.trim()
          ? `${body.replace(/(?:\r?\n)+$/, "")}${sep}${sep}${normalizedSnippet}`
          : normalizedSnippet;
    patchLocalDraft({ markdown: nextMarkdown });
    setStatusBanner({
      type: "success",
      text: position === "start" ? "已将片段插入正文开头。" : "已将片段插入正文末尾。",
    });
  }

  const handleJumpToMarkdownLine = useCallback((line: number, column: number, length: number) => {
    const current = activeDraftRef.current;
    if (!current || current.activeMode !== "markdown") {
      setStatusBanner({ type: "info", text: "当前为 HTML 精修模式，请切回 Markdown 查看行号定位。" });
      return;
    }
    if (typeof window !== "undefined" && window.innerWidth < 960) {
      setNarrowPane("editor");
      requestAnimationFrame(() => {
        markdownEditorRef.current?.jumpToLine(line, column, length);
      });
      return;
    }
    markdownEditorRef.current?.jumpToLine(line, column, length);
  }, []);

  const navigateAwayFromBack = useCallback(
    (hadGuard: boolean) => {
      leavingRef.current = true;
      allowBackRef.current = true;
      guardPushedRef.current = false;
      const expectedPath = `/editor/${encodeURIComponent(draftId)}`;
      // When opened directly in a fresh tab (no prior in-app page), go straight to `/drafts`
      // instead of calling history.back() which would stall on the sentinel or exit to about:blank.
      if (!hasPriorAppPageRef.current) {
        router.replace("/drafts");
        return;
      }
      if (hadGuard && window.history.length > 2) {
        window.history.go(-2);
      } else if (!hadGuard && window.history.length > 1) {
        window.history.back();
      } else {
        router.replace("/drafts");
        return;
      }
      // Fallback in case browser history stack did not actually leave this route
      window.setTimeout(() => {
        if (mountedRef.current && window.location.pathname === expectedPath) {
          router.replace("/drafts");
        }
      }, 300);
    },
    [draftId, router]
  );

  // Browser Back/Forward protection when draft has unsaved edits or 409 conflict
  useEffect(() => {
    const onPopState = () => {
      if (allowBackRef.current || leavingRef.current) {
        allowBackRef.current = false;
        guardPushedRef.current = false;
        return;
      }

      if (!guardPushedRef.current) return;
      guardPushedRef.current = false;

      if (!dirtyRef.current && !conflictLatestRef.current) {
        // Draft is clean: pass through a single browser Back cleanly
        navigateAwayFromBack(false);
        return;
      }

      // Re-arm sentinel synchronously so repeated Back presses also stay protected
      ensureHistoryGuard();

      if (conflictLatestRef.current) {
        setPendingBackNav(true);
        setStatusBanner({
          type: "error",
          text: "已拦截浏览器后退：当前草稿存在版本冲突或未保存修改，编辑内容已保留。请处理冲突、另存副本或明确放弃修改后再离开。",
        });
        focusConflictAlert();
        return;
      }

      // Dirty without conflict: attempt autosave first; leave only if save succeeds cleanly
      void (async () => {
        const currentId = activeDraftRef.current?.id;
        const flushed = await flushBeforeLeavingCurrentDraft();
        if (!mountedRef.current || activeDraftRef.current?.id !== currentId) return;
        if (flushed && !dirtyRef.current && !conflictLatestRef.current) {
          navigateAwayFromBack(guardPushedRef.current);
        } else {
          setPendingBackNav(true);
          setStatusBanner({
            type: "error",
            text: "已拦截浏览器后退：当前编辑仍未保存或存在版本冲突，修改内容已保留。请处理后再离开。",
          });
          focusConflictAlert();
        }
      })();
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [
    ensureHistoryGuard,
    flushBeforeLeavingCurrentDraft,
    focusConflictAlert,
    navigateAwayFromBack,
  ]);

  async function guardNavigation(event: { preventDefault: () => void }, targetHref: string) {
    if (!dirtyRef.current && !inFlightSaveRef.current && !conflictLatestRef.current) return;
    event.preventDefault();
    const currentId = activeDraftRef.current?.id;
    const flushed = await flushBeforeLeavingCurrentDraft();
    if (!mountedRef.current || activeDraftRef.current?.id !== currentId) return;
    if (flushed) {
      leavingRef.current = true;
      guardPushedRef.current = false;
      router.push(targetHref);
    } else {
      setPendingNavHref(targetHref);
      setStatusBanner({
        type: "error",
        text: "当前编辑仍未保存或存在版本冲突，已留在写作页。请先处理后再离开。",
      });
      focusConflictAlert();
    }
  }

  async function handleSaveAsCopy(source: LocalDraft) {
    if (creatingCopyRef.current) return;
    creatingCopyRef.current = true;
    setCreatingCopy(true);
    const expectedPath = `/editor/${encodeURIComponent(draftId)}`;
    const sentDraftId = source.id;
    const sentEditVersion = editVersionRef.current;
    try {
      const res = await apiJson<{ draft?: LocalDraft; error?: string }>("/api/drafts", {
        method: "POST",
        body: JSON.stringify({
          title: `${source.title}（本地副本）`,
          author: source.author,
          digest: source.digest,
          markdown: source.markdown,
          action: "save_editor_copy",
          sourceDraftId: source.id,
          sourceRevision: source.revision,
          htmlRefined: source.htmlRefined,
          coverAssetId: source.coverAssetId,
          activeMode: source.activeMode,
          themeId: source.themeId,
          themePrimaryColor: source.themePrimaryColor,
          themeFontSize: source.themeFontSize,
          externalLinksAsFootnotes: source.externalLinksAsFootnotes,
        }),
      }).catch(() => null);
      if (!mountedRef.current || window.location.pathname !== expectedPath) {
        return;
      }
      if (!res?.ok || !res.data.draft) {
        setStatusBanner({
          type: "error",
          text: res?.data.error ?? "另存副本失败，当前编辑仍保留。",
        });
        return;
      }
      // If user kept editing while the save-as-copy request was in flight,
      // stay on this page and preserve unsaved edits rather than discarding them!
      if (
        activeDraftRef.current?.id !== sentDraftId ||
        editVersionRef.current !== sentEditVersion
      ) {
        setStatusBanner({
          type: "info",
          text: `已另存旧快照副本「${res.data.draft.title}」（可在文章库打开）；等待期间当前正文有新输入，已留在当前页并保留未保存修改。`,
        });
        return;
      }
      retire(sentDraftId, sentEditVersion);
      leavingRef.current = true;
      dirtyRef.current = false;
      guardPushedRef.current = false;
      setDirty(false);
      setConflictState(null);
      setPendingNavHref(null);
      setPendingBackNav(false);
      router.push(`/editor/${encodeURIComponent(res.data.draft.id)}`);
    } finally {
      creatingCopyRef.current = false;
      if (mountedRef.current) {
        setCreatingCopy(false);
      }
    }
  }

  async function handleSwitchMode(targetMode: EditMode) {
    if (!activeDraft || activeDraft.activeMode === targetMode) return;
    if (targetMode === "markdown") {
      patchLocalDraft({ activeMode: "markdown" });
      return;
    }
    if (activeDraft.htmlRefined !== null) {
      setHtmlSwitchPrompt(true);
      return;
    }
    await regenerateHtmlSnapshot();
  }

  async function regenerateHtmlSnapshot() {
    const source = activeDraftRef.current;
    if (!source) return;
    const sourceEdit = editVersionRef.current;
    const res = await apiJson<{ html: string; source?: string; error?: string }>("/api/render", {
      method: "POST",
      body: JSON.stringify({
        action: "render_markdown",
        formatSource: true,
        markdown: source.markdown,
        themeId: source.themeId,
        primaryColor: source.themePrimaryColor,
        fontSize: source.themeFontSize,
        externalLinksAsFootnotes: source.externalLinksAsFootnotes,
      }),
    }).catch(() => null);
    const current = activeDraftRef.current;
    if (!mountedRef.current || leavingRef.current) return;
    if (current?.id !== source.id || editVersionRef.current !== sourceEdit) {
      setStatusBanner({
        type: "info",
        text: "稿件已编辑或切换，未应用旧的 HTML。需要时可从当前稿重新生成。",
      });
      return;
    }
    if (!res?.ok) {
      setStatusBanner({
        type: "error",
        text: res?.data.error ?? "生成 HTML 失败，现有草稿没有修改。",
      });
      return;
    }
    patchLocalDraft({
      activeMode: "html",
      htmlRefined: res.data.source ?? res.data.html,
      htmlBaseRevision: current.revision,
    });
    setHtmlSwitchPrompt(false);
  }

  async function formatHtmlSource() {
    const original = activeDraftRef.current;
    if (original?.activeMode !== "html" || formattingHtml) return;
    const source = original.htmlRefined ?? "";
    const version = editVersionRef.current;
    setFormattingHtml(true);
    try {
      const res = await apiJson<{ source?: string; error?: string }>("/api/render", {
        method: "POST",
        body: JSON.stringify({ action: "format_html_source", html: source }),
      });
      if (!mountedRef.current || leavingRef.current || activeDraftRef.current?.id !== original.id) return;
      if (editVersionRef.current !== version || activeDraftRef.current.activeMode !== "html") {
        setStatusBanner({ type: "info", text: "源码已更新，未应用旧的格式化结果。" });
        return;
      }
      const formatted = res.data.source;
      if (!res.ok || typeof formatted !== "string") {
        throw new Error(res.data.error ?? "格式化失败。");
      }
      if (formatted === source) {
        setStatusBanner({ type: "info", text: "没有需要调整且能保留渲染效果的块间格式。" });
      } else if (htmlEditorRef.current?.replaceDocument(formatted)) {
        setStatusBanner({ type: "success", text: "源码已格式化，文章渲染不变，可用 Ctrl+Z 撤销。" });
      } else {
        setStatusBanner({ type: "info", text: "正在输入或编辑器已切换，未应用格式化。" });
      }
    } catch (error) {
      if (mountedRef.current) setStatusBanner({ type: "error", text: (error as Error).message });
    } finally {
      if (mountedRef.current) setFormattingHtml(false);
    }
  }

  async function handleSelectCoverFile(file: File) {
    const source = activeDraftRef.current;
    if (!source) return;
    try {
      // Pure local inspection: ZERO uploads until user explicitly confirms!
      const inspection = await inspectLocalImageFile(file);
      if (!mountedRef.current || activeDraftRef.current?.id !== source.id) {
        URL.revokeObjectURL(inspection.previewUrl);
        return;
      }
      dismissCoverCropModal();
      const initialMode: "crop" | "pad" | "original" =
        inspection.aspectMatch === "exact" ? "original" : "crop";
      const renderSeq = ++coverRenderSeqRef.current;
      setCoverCropModal({
        draftId: source.id,
        inspection,
        mode: initialMode,
        renderedPreviewUrl: null,
        renderedBlob: null,
        rendering: initialMode !== "original",
        uploading: false,
        error: "",
      });

      if (initialMode !== "original") {
        try {
          const rendered = await renderCover235Blob(inspection.previewUrl, initialMode);
          if (!mountedRef.current || coverRenderSeqRef.current !== renderSeq) {
            URL.revokeObjectURL(rendered.previewUrl);
            return;
          }
          setCoverCropModal((prev) => {
            if (!prev || prev.inspection.previewUrl !== inspection.previewUrl) {
              URL.revokeObjectURL(rendered.previewUrl);
              return prev;
            }
            if (prev.renderedPreviewUrl) {
              URL.revokeObjectURL(prev.renderedPreviewUrl);
            }
            return {
              ...prev,
              renderedPreviewUrl: rendered.previewUrl,
              renderedBlob: rendered.blob,
              rendering: false,
              error: "",
            };
          });
        } catch (err) {
          if (!mountedRef.current || coverRenderSeqRef.current !== renderSeq) return;
          setCoverCropModal((prev) =>
            prev
              ? {
                  ...prev,
                  rendering: false,
                  error: err instanceof Error ? err.message : "本地生成 2.35:1 预览失败。",
                }
              : prev
          );
        }
      }
    } catch (err) {
      setStatusBanner({
        type: "error",
        text: err instanceof Error ? err.message : "无法读取所选封面图片。",
      });
    }
  }

  async function handleChangeCoverCropMode(mode: "crop" | "pad" | "original") {
    const current = coverCropModalRef.current;
    if (!current || current.uploading) return;
    const renderSeq = ++coverRenderSeqRef.current;

    if (mode === "original") {
      if (current.renderedPreviewUrl) {
        URL.revokeObjectURL(current.renderedPreviewUrl);
      }
      setCoverCropModal({
        ...current,
        mode,
        renderedPreviewUrl: null,
        renderedBlob: null,
        rendering: false,
        error: "",
      });
      return;
    }

    setCoverCropModal({
      ...current,
      mode,
      rendering: true,
      error: "",
    });
    try {
      const rendered = await renderCover235Blob(current.inspection.previewUrl, mode);
      if (!mountedRef.current || coverRenderSeqRef.current !== renderSeq) {
        URL.revokeObjectURL(rendered.previewUrl);
        return;
      }
      setCoverCropModal((prev) => {
        if (!prev || prev.inspection.previewUrl !== current.inspection.previewUrl) {
          URL.revokeObjectURL(rendered.previewUrl);
          return prev;
        }
        if (prev.renderedPreviewUrl) {
          URL.revokeObjectURL(prev.renderedPreviewUrl);
        }
        return {
          ...prev,
          mode,
          renderedPreviewUrl: rendered.previewUrl,
          renderedBlob: rendered.blob,
          rendering: false,
          error: "",
        };
      });
    } catch (err) {
      if (!mountedRef.current || coverRenderSeqRef.current !== renderSeq) return;
      setCoverCropModal((prev) =>
        prev
          ? {
              ...prev,
              rendering: false,
              error: err instanceof Error ? err.message : "本地生成 2.35:1 预览失败。",
            }
          : prev
      );
    }
  }

  async function handleConfirmCoverUpload() {
    const modal = coverCropModalRef.current;
    if (!modal || modal.uploading || modal.rendering) return;
    const expectedPath = `/editor/${encodeURIComponent(draftId)}`;
    const sentDraftId = modal.draftId;
    const blobToUpload =
      modal.mode === "original" ? modal.inspection.file : modal.renderedBlob;
    if (!blobToUpload) {
      setCoverCropModal((prev) =>
        prev ? { ...prev, error: "封面预览尚未就绪，请稍候重试。" } : prev
      );
      return;
    }
    const filename =
      modal.mode === "original"
        ? modal.inspection.file.name || "cover-original.png"
        : `cover-235-${modal.mode}.png`;

    setCoverCropModal((prev) => (prev ? { ...prev, uploading: true, error: "" } : prev));
    try {
      const assetId = await uploadCoverBlob(blobToUpload, filename, sentDraftId);
      if (
        !mountedRef.current ||
        window.location.pathname !== expectedPath ||
        activeDraftRef.current?.id !== sentDraftId
      ) {
        dismissCoverCropModal();
        return;
      }
      dismissCoverCropModal();
      patchLocalDraft({ coverAssetId: assetId });
      setStatusBanner({
        type: "success",
        text:
          modal.mode === "original"
            ? "封面图已保存到本地受控资源目录（原图）"
            : `封面图已按 2.35:1（940×400）${modal.mode === "crop" ? "居中裁切" : "留白适配"}并保存至本机`,
      });
    } catch (err) {
      if (!mountedRef.current) return;
      setCoverCropModal((prev) =>
        prev
          ? {
              ...prev,
              uploading: false,
              error: err instanceof Error ? err.message : "封面上传失败，请重试。",
            }
          : prev
      );
    }
  }

  function insertInlineAsset(mode: EditMode, ref: string, label: string) {
    if (mode === "html") return htmlEditorRef.current?.insertHtmlImage(ref, label) ?? false;
    if (!markdownEditorRef.current) return false;
    markdownEditorRef.current.insertAtCaret(`![${label.replace(/[[\]\\]/g, "\\$&")}](${ref})`);
    return true;
  }

  async function handleUploadInlineImage(file: File, label = "图片") {
    const source = activeDraftRef.current;
    if (!source) return;
    if (!isAcceptedLocalImageFile(file)) {
      setStatusBanner({
        type: "error",
        text: "仅支持本地 PNG / JPEG / GIF / WebP 图片文件。",
      });
      return;
    }

    const expectedPath = `/editor/${encodeURIComponent(draftId)}`;
    const sentDraftId = source.id;
    const sentMode = source.activeMode;
    const sentEditVersion = editVersionRef.current;
    const sourceEditor = sentMode === "markdown" ? markdownEditorRef : htmlEditorRef;
    const sentSelection = sourceEditor.current?.getSelection();

    const form = new FormData();
    form.append("file", file);
    form.append("draftId", sentDraftId);
    const res = await apiJson<{
      asset?: { id: string };
      assetRef?: string;
      error?: string;
    }>("/api/assets", { method: "POST", body: form }).catch(() => null);

    // If user already left this page or switched to another draft, NEVER mutate another draft!
    if (
      !mountedRef.current ||
      window.location.pathname !== expectedPath ||
      activeDraftRef.current?.id !== sentDraftId
    ) {
      return;
    }

    if (!res?.ok || !res.data.asset) {
      setStatusBanner({ type: "error", text: res?.data.error ?? "图片上传失败" });
      return;
    }

    const current = activeDraftRef.current;
    const ref = res.data.assetRef ?? `asset://${res.data.asset.id}`;

    const currentSelection = sourceEditor.current?.getSelection();
    const selectionChangedDuringUpload =
      !sentSelection || !currentSelection ||
      currentSelection.from !== sentSelection.from || currentSelection.to !== sentSelection.to;

    // Late receipt protection: if user edited text OR moved cursor/selection while upload was
    // in flight, NEVER overwrite or replace the new selection — prompt explicit manual insert!
    if (current.activeMode !== sentMode || editVersionRef.current !== sentEditVersion ||
      selectionChangedDuringUpload || !insertInlineAsset(sentMode, ref, label)
    ) {
      setPendingLateImage({
        draftId: sentDraftId,
        assetRef: ref,
        filename: file.name || "本地图片",
        label,
      });
      setStatusBanner({
        type: "info",
        text: `图片已保存到本机 (${ref})，正文、光标已变化或当前位置不适合插图。请选择新位置后插入，或忽略。`,
      });
      return;
    }

    setStatusBanner({ type: "success", text: `已插入本地受控图片 (${ref})` });
  }

  function handleSelectSlashItem(item: SlashCommandItem) {
    const currentSlash = slashState;
    setSlashState(null);
    if (!currentSlash || !markdownEditorRef.current) return;
    if (item.triggerImagePicker) {
      if (markdownEditorRef.current.replaceSlash(currentSlash, "")) inlineImgInputRef.current?.click();
      return;
    }
    if (item.snippet !== undefined) {
      markdownEditorRef.current.replaceSlash(currentSlash, item.snippet, item.cursorOffset);
    }
  }

  async function handleCopyRichText() {
    const source = activeDraftRef.current;
    if (!source || source.id !== draftId || copyingRef.current) return;
    const version = editVersionRef.current;
    const current = (written = false) => {
      if (!mountedRef.current || leavingRef.current || activeDraftRef.current?.id !== source.id ||
          window.location.pathname !== `/editor/${encodeURIComponent(draftId)}`) return false;
      if (editVersionRef.current === version && !document.querySelector("dialog[open]")) return true;
      setStatusBanner({ type: "info", text: written
        ? "复制期间稿件或操作已变化，剪贴板中可能是旧内容。请重新复制。"
        : "稿件或操作已变化，没有写入剪贴板。请重新复制。" });
      return false;
    };

    copyingRef.current = true;
    setCopying(true);
    try {
      const res = await apiJson<RichTextCopyResult & { error?: string }>("/api/render", {
        method: "POST",
        body: JSON.stringify({
          action: "copy_richtext",
          mode: source.activeMode,
          markdown: source.markdown,
          htmlRefined: source.htmlRefined,
          themeId: source.themeId,
          primaryColor: source.themePrimaryColor,
          fontSize: source.themeFontSize,
          externalLinksAsFootnotes: source.externalLinksAsFootnotes,
          hasCover: Boolean(source.coverAssetId),
        }),
      }).catch(() => null);
      if (!current()) return;
      if (!res?.ok) {
        setStatusBanner({ type: "error", text: res?.data.error ?? "生成富文本失败，请重试。" });
        return;
      }
      const { html, plainText, notice, missingImageCount, hasCoverReminder } = res.data;
      try {
        const rich = typeof ClipboardItem !== "undefined" && !!navigator.clipboard?.write;
        if (rich) {
          await navigator.clipboard.write([new ClipboardItem({
            "text/html": new Blob([html], { type: "text/html" }),
            "text/plain": new Blob([plainText], { type: "text/plain" }),
          })]);
        } else {
          await navigator.clipboard.writeText(plainText);
        }
        // Once handed to the OS a write cannot be revoked. Never report a newer edit as copied.
        if (current(true)) setStatusBanner({ type: "info", text: rich
          ? `已复制富文本：${notice}` : "此浏览器仅支持纯文本复制。请在公众号后台手工排版和补图。" });
      } catch {
        if (!current()) return;
        setStatusBanner(null);
        setManualCopy({ plainText, missingImageCount, hasCoverReminder });
      }
    } finally {
      copyingRef.current = false;
      if (mountedRef.current) setCopying(false);
    }
  }

  async function handlePreparePublish() {
    if (!activeDraft || preparing) return;
    if (conflictLatestRef.current) {
      setStatusBanner({ type: "error", text: "存在版本冲突，请先解决冲突后再推稿。" });
      focusConflictAlert();
      return;
    }
    setPreparing(true);
    const flushed = await flushBeforeLeavingCurrentDraft();
    if (!flushed || activeDraftRef.current?.id !== activeDraft.id) {
      setPreparing(false);
      setStatusBanner({
        type: "error",
        text: "推稿前未保存完成，请查看当前稿件后再试。",
      });
      return;
    }
    const current = activeDraftRef.current;
    const preparedEdit = editVersionRef.current;
    if (!selectedAccountId) {
      setPreparing(false);
      setStatusBanner({ type: "error", text: "请先在连接设置页配置并选择目标公众号账号。" });
      return;
    }

    const res = await apiJson<PreparedPublishView & { error?: string }>("/api/publish", {
      method: "POST",
      body: JSON.stringify({
        action: "prepare",
        draftId: current.id,
        expectedRevision: current.revision,
        accountId: selectedAccountId,
      }),
    }).catch(() => null);
    setPreparing(false);
    if (!res?.ok) {
      setStatusBanner({ type: "error", text: res?.data.error ?? "准备推稿快照失败" });
      return;
    }
    if (activeDraftRef.current?.id !== current.id || editVersionRef.current !== preparedEdit) {
      setStatusBanner({
        type: "info",
        text: "准备期间草稿已编辑，请按当前稿件重新确认推稿。",
      });
      return;
    }
    setConfirmCreateNew(false);
    setConfirmDegraded(false);
    setDialogError("");
    setPrepared(res.data);
    void loadOperations(current.id);
  }

  async function handleExecutePublish() {
    if (!prepared) return;
    if (
      dirtyRef.current ||
      activeDraftRef.current?.id !== prepared.operation.draftId ||
      activeDraftRef.current.revision !== prepared.operation.draftRevision ||
      selectedAccountId !== prepared.operation.accountId
    ) {
      setPrepared(null);
      setStatusBanner({ type: "error", text: "当前稿件或目标公众号已变化，请重新确认推稿。" });
      return;
    }
    setPublishing(true);
    setDialogError("");
    const res = await apiJson<{
      operation?: PublishOperationRecord;
      duplicate?: boolean;
      error?: string;
    }>("/api/publish", {
      method: "POST",
      body: JSON.stringify({
        action: "execute",
        operationId: prepared.operation.operationId,
        confirmCreateNewDraft: confirmCreateNew,
        confirmDegradedContent: confirmDegraded,
      }),
    }).catch(() => null);
    setPublishing(false);

    if (!res) {
      setPrepared(null);
      setStatusBanner({
        type: "error",
        text: "未收到建稿回执。请先核对本稿推送记录或原公众号草稿箱，不要重复提交。",
      });
      await loadOperations(prepared.operation.draftId);
      return;
    }
    if (!res.ok || !res.data.operation) {
      setDialogError(res.data.error ?? "执行推稿失败");
      return;
    }

    const op = res.data.operation;
    setPrepared(null);
    setDrawerTab("check");
    setDrawerOpen(true);
    await loadOperations(op.draftId);
    if (op.wechatDraftId) {
      setStatusBanner({
        type: "success",
        text: `微信草稿已创建 (media_id: ${op.wechatDraftId}) · Notion：${WRITEBACK_LABEL[op.writebackStatus]}`,
      });
    } else if (op.status === "pending_verification") {
      setStatusBanner({
        type: "error",
        text: `草稿结果待人工核对（已禁止自动重发）：${op.wechatError ?? ""}`,
      });
    } else {
      setStatusBanner({
        type: "error",
        text: `推稿未完成（${OPERATION_LABEL[op.status]}）：${op.wechatError ?? op.writebackError ?? ""}`,
      });
    }
  }

  async function handleRetryWriteback(operationId: string) {
    const res = await apiJson<{ operation?: PublishOperationRecord; error?: string }>(
      "/api/publish",
      {
        method: "POST",
        body: JSON.stringify({ action: "retry_writeback", operationId }),
      }
    ).catch(() => null);
    if (res?.ok && res.data.operation) {
      await loadOperations(res.data.operation.draftId);
      setStatusBanner({
        type: res.data.operation.writebackStatus === "succeeded" ? "success" : "error",
        text: `补回写结果：${WRITEBACK_LABEL[res.data.operation.writebackStatus]} ${res.data.operation.writebackError ?? ""}`,
      });
    } else {
      setStatusBanner({
        type: "error",
        text: res?.data.error ?? "未能确认补回写结果，请查看本稿记录。",
      });
    }
  }

  async function handleSubmitReconciliation() {
    if (!reconcileTarget) return;
    setReconciling(true);
    setDialogError("");
    const res = await apiJson<{ operation?: PublishOperationRecord; error?: string }>(
      "/api/publish",
      {
        method: "POST",
        body: JSON.stringify({
          action: "reconcile",
          operationId: reconcileTarget.operationId,
          reconcileAction: reconcileMode,
          riskAcknowledged: reconcileRiskChecked,
          verifiedWechatDraftId:
            reconcileMode === "link_verified_draft" ? reconcileDraftIdInput.trim() : undefined,
          note: reconcileNoteInput.trim(),
        }),
      }
    ).catch(() => null);
    setReconciling(false);

    if (!res?.ok || !res.data.operation) {
      setDialogError(res?.data.error ?? "未能确认人工核对结果。");
      return;
    }

    await loadOperations(res.data.operation.draftId);
    setReconcileTarget(null);
    setReconcileDraftIdInput("");
    setReconcileNoteInput("");
    setReconcileRiskChecked(false);
    setStatusBanner({
      type: "success",
      text: "已完成人工核对（原操作仍保留未知状态与核对记录），现可按需补回写或重新推稿。",
    });
  }

  async function loadReconciliationDrafts(operationId: string) {
    setReconcileLookupLoading(true);
    const res = await apiJson<{ items?: OnlineWechatDraftItem[]; error?: string }>(
      `/api/wechat/drafts?operationId=${encodeURIComponent(operationId)}`
    ).catch(() => null);
    setReconcileLookup({
      operationId,
      items: res?.ok ? (res.data.items ?? []) : [],
      error: res?.ok ? undefined : (res?.data.error ?? "读取原公众号草稿箱失败。"),
    });
    setReconcileLookupLoading(false);
  }

  const selectedAccount = accounts.find((account) => account.id === selectedAccountId);
  const currentPreview = preview && preview.draftId === activeDraft?.id ? preview : null;
  const previewHtml = currentPreview?.html ?? "";
  const history =
    operationHistory && operationHistory.draftId === activeDraft?.id ? operationHistory : null;
  const recentOperations =
    history?.items.filter(
      (op, index) => index < 5 || (op.status === "pending_verification" && !op.reconciliationAction) ||
        op.status === "writeback_failed" || op.status === "draft_created" ||
        (op.wechatDraftId && op.writebackStatus !== "succeeded" && op.writebackStatus !== "not_applicable")
    ) ?? [];
  const saveStatus = conflictLatest
    ? "版本冲突"
    : saving
      ? "正在保存…"
      : dirty
        ? "有未保存修改"
        : "已保存到本机";
  const exportReady = !dirty && !saving && !sourceUnavailable && !conflictLatest;
  const currentThemeName =
    themes.find((t) => t.id === activeDraft?.themeId)?.name ?? activeDraft?.themeId ?? "默认主题";

  const sandboxSrcDoc = useMemo(() => {
    const localOrigin =
      typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3000";
    const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src ${localOrigin} data:; script-src 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; font-src 'none';`;
    return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>body{margin:0;padding:16px;background:#fff;}</style></head><body>${previewHtml}</body></html>`;
  }, [previewHtml]);

  const accountSelector = accounts.length ? (
    <label className="studio-target">
      <span>目标公众号</span>
      <select
        aria-label="选择目标公众号"
        className="studio-control"
        value={selectedAccountId}
        onChange={(e) => { remember("wxpub_account", e.target.value); setSelectedAccountId(e.target.value); }}
        disabled={preparing}
      >
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name}（{a.appIdMasked}）
          </option>
        ))}
      </select>
    </label>
  ) : null;

  if (loadState === "loading") {
    return (
      <div className="studio min-h-screen">
        <StudioShellHeader activeNav="editor" rightSlot={accountSelector} />
        <main className="page-main">
          <div className="studio-card p-8 flex items-center justify-center gap-2 studio-muted">
            <Loader2 size={18} className="animate-spin" />
            <span>正在载入草稿…</span>
          </div>
        </main>
      </div>
    );
  }

  if (loadState === "not_found") {
    return (
      <div className="studio min-h-screen">
        <StudioShellHeader activeNav="editor" rightSlot={accountSelector} />
        <main className="page-main" data-testid="editor-not-found">
          <div className="studio-card">
            <EmptyState icon={FolderOpen} title="未找到这篇草稿">
              <p className="mb-4">{loadErrorMsg}</p>
              <div className="flex flex-wrap justify-center gap-2">
                <Link href="/drafts" className="studio-button studio-button-primary">
                  <ArrowLeft size={15} aria-hidden="true" /> 返回文章库
                </Link>
                <Link href="/" className="studio-button">
                  返回工作台
                </Link>
              </div>
            </EmptyState>
          </div>
        </main>
      </div>
    );
  }

  if (loadState === "error" || !activeDraft) {
    return (
      <div className="studio min-h-screen">
        <StudioShellHeader activeNav="editor" rightSlot={accountSelector} />
        <main className="page-main" data-testid="editor-load-error">
          <div className="studio-card">
            <EmptyState icon={AlertTriangle} title="草稿加载失败">
              <p className="mb-4">{loadErrorMsg}</p>
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  className="studio-button studio-button-primary"
                  onClick={() => void loadDraftAndSettings()}
                >
                  重试读取
                </button>
                <Link href="/drafts" className="studio-button">
                  返回文章库
                </Link>
              </div>
            </EmptyState>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="studio editor-shell" data-focus={focusMode}>
      <StudioShellHeader
        activeNav="editor"
        rightSlot={accountSelector}
        onNavigate={(event, href) => void guardNavigation(event, href)}
      />

      {statusBanner && (
        <div
          className="wb-banner studio-note"
          role="status"
          data-tone={statusBanner.type === "error" ? "danger" : statusBanner.type}
        >
          <span>{statusBanner.text}</span>
          {htmlRecovery && htmlRecovery.draftId === activeDraft?.id &&
            htmlRecovery.revision === activeDraft.revision && !dirty && statusBanner.type === "success" && (
              <button type="button" className="studio-button studio-button-small" data-testid="restore-previous-html"
                onClick={() => {
                  if (dirtyRef.current || conflictLatestRef.current ||
                    activeDraftRef.current?.id !== htmlRecovery.draftId ||
                    activeDraftRef.current.revision !== htmlRecovery.revision ||
                    editVersionRef.current !== htmlRecovery.editVersion) return;
                  patchLocalDraft({ htmlRefined: htmlRecovery.source, htmlBaseRevision: htmlRecovery.baseRevision });
                  setHtmlRecovery(null);
                  setStatusBanner({ type: "info", text: "已恢复替换前的 HTML 源码；其他稿件内容未改动。" });
                }}>
                恢复替换前 HTML
              </button>
            )}
          <button
            type="button"
            className="studio-button studio-icon-button studio-button-small"
            aria-label="关闭通知"
            onClick={() => setStatusBanner(null)}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Hidden local file inputs for cover & inline image */}
      <input
        ref={coverInputRef}
        data-testid="cover-file-input"
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleSelectCoverFile(file);
          e.target.value = "";
        }}
      />
      <input
        ref={inlineImgInputRef}
        data-testid="inline-image-file-input"
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void handleUploadInlineImage(file);
          e.target.value = "";
        }}
      />

      {/* Editor Command Bar */}
      <div className="editor-cmdbar" role="toolbar" aria-label="写作操作栏">
        <div className="editor-cmdbar-group">
          <Link
            href="/drafts"
            className="studio-button studio-button-small studio-button-ghost"
            onNavigate={(event) => void guardNavigation(event, "/drafts")}
          >
            <ArrowLeft size={14} aria-hidden="true" /> 文章库
          </Link>
          <span className="editor-cmdbar-divider" aria-hidden="true" />
          <Segmented
            label="正文编辑模式"
            current={activeDraft.activeMode}
            onSelect={(mode) => void handleSwitchMode(mode)}
            items={[
              { id: "markdown", label: "Markdown" },
              { id: "html", label: "HTML 精修", icon: Code2 },
            ]}
          />
          <button
            type="button"
            className="studio-button studio-button-small"
            onClick={() => inlineImgInputRef.current?.click()}
          >
            <ImagePlus size={14} aria-hidden="true" /> 插图
          </button>
          <span
            className="studio-badge"
            role="status"
            data-testid="save-status"
            data-tone={conflictLatest || dirty ? "warn" : saving ? undefined : "success"}
          >
            v{activeDraft.revision} · {saveStatus}
          </span>
          <button
            type="button"
            data-testid="save-draft-btn"
            className="studio-button studio-button-small"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            <Save size={14} aria-hidden="true" /> 保存
          </button>
        </div>

        <div className="editor-cmdbar-group">
          <div className="editor-cmdbar-group editor-cmdbar-tools">
            <button
              ref={(el) => {
                triggerRefs.current.meta = el;
              }}
              type="button"
              data-testid="tool-trigger-meta"
              aria-expanded={drawerOpen && drawerTab === "meta"}
              className={`studio-button studio-button-small ${drawerOpen && drawerTab === "meta" ? "studio-button-active" : ""}`}
              onClick={(e) => openToolDrawer("meta", e.currentTarget)}
            >
              <FileSliders size={14} aria-hidden="true" /> 文章信息
            </button>
            <button
              ref={(el) => {
                triggerRefs.current.theme = el;
              }}
              type="button"
              data-testid="tool-trigger-theme"
              aria-expanded={drawerOpen && drawerTab === "theme"}
              className={`studio-button studio-button-small ${drawerOpen && drawerTab === "theme" ? "studio-button-active" : ""}`}
              onClick={(e) => openToolDrawer("theme", e.currentTarget)}
            >
              <Palette size={14} aria-hidden="true" /> 主题
            </button>
            <button
              ref={(el) => {
                triggerRefs.current.check = el;
              }}
              type="button"
              data-testid="tool-trigger-check"
              aria-expanded={drawerOpen && drawerTab === "check"}
              className={`studio-button studio-button-small ${drawerOpen && drawerTab === "check" ? "studio-button-active" : ""}`}
              onClick={(e) => openToolDrawer("check", e.currentTarget)}
            >
              <ClipboardCheck size={14} aria-hidden="true" /> 推稿检查
              {allWarnings.length > 0 && (
                <span className="studio-counter">{allWarnings.length}</span>
              )}
            </button>
            <button
              ref={(el) => {
                triggerRefs.current[writingTool] = el;
              }}
              type="button"
              data-testid={hasAi ? "tool-trigger-ai" : "tool-trigger-proof"}
              aria-expanded={drawerOpen && drawerTab === writingTool}
              className={`studio-button studio-button-small ${drawerOpen && drawerTab === writingTool ? "studio-button-active" : ""}`}
              onClick={(e) => openToolDrawer(writingTool, e.currentTarget)}
            >
              {hasAi ? <><Sparkles size={14} aria-hidden="true" /> AI 副驾驶</>
                : <><ScanText size={14} aria-hidden="true" /> 文字体检</>}
            </button>
            <span className="editor-cmdbar-divider" aria-hidden="true" />
          </div>

          <button
            type="button"
            className="studio-button studio-button-small"
            ref={copyButtonRef}
            disabled={copying}
            aria-busy={copying}
            aria-label="复制富文本（手工补图）"
            onClick={() => void handleCopyRichText()}
          >
            {copying ? <Loader2 size={14} aria-hidden="true" className="animate-spin" /> : <ClipboardCopy size={14} aria-hidden="true" />}
            {copying ? "正在复制…" : "复制富文本"}
          </button>
          <button
            type="button"
            data-testid="export-current-draft"
            className={`studio-button studio-button-small${accounts.length ? "" : " studio-button-primary"}`}
            disabled={!exportReady}
            title={exportReady ? "导出已保存的稿件包或 Markdown" : "请先保存当前稿件并解决版本冲突"}
            onClick={() => {
              if (dirtyRef.current || inFlightSaveRef.current || conflictLatestRef.current || !exportReady) return;
              setExportTarget({ id: activeDraft.id, revision: activeDraft.revision, title: activeDraft.title });
            }}
          >
            <FileDown size={14} aria-hidden="true" /> {accounts.length ? "导出" : "导出稿件"}
          </button>
          {accounts.length > 0 && (
            <button
              ref={pushActionRef}
              type="button"
              data-testid="publish-draft-btn"
              className="studio-button studio-button-primary studio-button-small"
              disabled={preparing}
              onClick={() => void handlePreparePublish()}
            >
              {preparing ? (
                <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <Send size={14} aria-hidden="true" />
              )}
              {preparing ? "检查中…" : "推送草稿箱"}
            </button>
          )}
        </div>
      </div>

      {exportTarget?.id === activeDraft.id && exportTarget.revision === activeDraft.revision && exportReady && (
        <ArchiveDialog exportDraft={exportTarget} onClose={() => setExportTarget(null)} />
      )}
      {manualCopy && <StudioDialog title="自动复制未完成" eyebrow="手动复制" returnFocusRef={copyButtonRef}
        onDismiss={() => setManualCopy(null)}>
        <div className="creator-stack">
          <p>点「全选文字」后按 Ctrl+C，或使用右键菜单复制。这里只提供纯文字；需要保留排版时，请检查剪贴板权限后重试。</p>
          {(manualCopy.missingImageCount > 0 || manualCopy.hasCoverReminder) && <p className="studio-muted">
            {manualCopy.missingImageCount > 0 && `正文有 ${manualCopy.missingImageCount} 张图片，请在粘贴后按编号手动补图。`}
            {manualCopy.hasCoverReminder && "封面需单独上传。"}
          </p>}
          <textarea className="studio-control" aria-label="待手动复制的纯文字" readOnly rows={7} ref={copyTextRef}
            value={manualCopy.plainText} onFocus={(event) => event.currentTarget.select()} />
          <div className="studio-dialog-footer">
            <button type="button" className="studio-button" onClick={() => setManualCopy(null)}>返回写作</button>
            <button type="button" className="studio-button studio-button-primary"
              onClick={() => copyTextRef.current?.select()}>全选文字</button>
          </div>
        </div>
      </StudioDialog>}

      {/* Narrow viewport switcher (<= 959px): CSS-hides panes without unmounting editor */}
      <nav className="editor-narrow-nav" aria-label="窄窗编辑分区切换">
        <Segmented
          label="写作工作区切换"
          current={narrowPane}
          onSelect={(pane) => {
            setNarrowPane(pane);
            if (pane === "tools") setDrawerOpen(true);
          }}
          items={[
            {
              id: "editor",
              label: "编辑",
              icon: FileText,
              controls: "editor-write-pane",
              testId: "narrow-tab-editor",
            },
            {
              id: "preview",
              label: "手机预览",
              icon: Smartphone,
              controls: "editor-preview-pane",
              testId: "narrow-tab-preview",
            },
            {
              id: "tools",
              label: "工具面板",
              icon: Wrench,
              controls: "editor-tool-pane",
              count: allWarnings.length,
              testId: "narrow-tab-tools",
            },
          ]}
        />
      </nav>

      {/* Main Split Stage: Editor + Permanent Phone Preview (+ Optional Side Tool/AI Drawer) */}
      <main
        className="editor-stage"
        data-drawer-open={drawerOpen ? "true" : "false"}
        data-narrow-pane={narrowPane}
      >
        {/* Left: Writing Canvas (Title + Body immediately visible) */}
        <section
          id="editor-write-pane"
          className="editor-pane editor-pane-write"
          data-pane="editor"
          aria-label="正文编辑区"
        >
          <EditorUtilities
            draft={activeDraft}
            editor={activeDraft.activeMode === "markdown" ? markdownEditorRef : htmlEditorRef}
            focus={focusMode}
            toggleFocus={() => { setNarrowPane("editor"); setDrawerOpen(false); setFocusMode((value) => !value); }}
            onInsert={(ref) => activeDraftRef.current?.id === draftId &&
              insertInlineAsset(activeDraft.activeMode, ref, "本机素材")}
            session={session} pending={pending} warning={warning || backupError}
            onCopy={() => {
              refreshRecovery();
              setStatusBanner({ type: "success", text: "已恢复为本地副本，可在文章库打开。当前稿件没有改动。" });
            }}
          />
          <div className="editor-write-scroll">
            {(sourceUnavailable || conflictLatest || pendingNavHref || pendingBackNav) && (
              <div
                ref={conflictAlertRef}
                tabIndex={-1}
                data-testid="conflict-alert"
                className="studio-note"
                data-tone="warn"
                role="alert"
              >
                <AlertTriangle size={17} aria-hidden="true" />
                <div>
                  <p className="font-semibold">
                    {sourceUnavailable
                      ? "原稿可能已在其他窗口移入回收站。输入仍在本页，请另存本地副本，或先在文章库恢复原稿再保存。"
                      : conflictLatest
                      ? `修订号冲突（本地 v${activeDraft.revision}，最新 v${conflictLatest.revision}）${pendingBackNav ? " · 已拦截浏览器后退并保留当前编辑" : ""}`
                      : pendingBackNav
                        ? "已拦截浏览器后退：当前稿件存在未保存修改，编辑内容已保留。"
                        : "当前稿件存在未保存修改或保存失败，已阻止离开写作页。"}
                  </p>
                  <div className="flex flex-wrap gap-2 mt-2">
                    {!sourceUnavailable && conflictLatest && (
                      <button
                        type="button"
                        className="studio-button studio-button-small"
                        onClick={() => { retire(draftId, editVersionRef.current); activateSavedDraft(conflictLatest); }}
                      >
                        加载最新版本（放弃本页未保存修改）
                      </button>
                    )}
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      disabled={creatingCopy}
                      onClick={() => void handleSaveAsCopy(activeDraft)}
                    >
                      另存当前内容为新本地副本
                    </button>
                    {(pendingNavHref || pendingBackNav) && (
                      <button
                        type="button"
                        className="studio-button studio-button-small"
                        onClick={() => {
                          // Never clear React dirty/conflict UI state before leaving so unsaved text
                          // is never falsely labeled "已保存到本机" if navigation takes a tick.
                          retire(draftId, editVersionRef.current);
                          leavingRef.current = true;
                          const dest = pendingNavHref;
                          const wasBack = pendingBackNav;
                          setPendingNavHref(null);
                          setPendingBackNav(false);
                          if (dest) {
                            guardPushedRef.current = false;
                            router.push(dest);
                          } else if (wasBack) {
                            navigateAwayFromBack(guardPushedRef.current);
                          }
                        }}
                      >
                        放弃未保存修改并离开
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {htmlSwitchPrompt && (
              <div className="studio-note">
                <Code2 size={16} aria-hidden="true" />
                <div>
                  <p>这篇稿件已有 HTML 精修稿。要继续使用它，还是从当前 Markdown 重新生成？</p>
                  <div className="flex flex-wrap gap-2 mt-2">
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      onClick={() => {
                        patchLocalDraft({ activeMode: "html" });
                        setHtmlSwitchPrompt(false);
                      }}
                    >
                      保留已有精修稿
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      onClick={() => void regenerateHtmlSnapshot()}
                    >
                      从当前 Markdown 重新生成（覆盖）
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      onClick={() => setHtmlSwitchPrompt(false)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="editor-title-row">
              <textarea
                ref={titleTextareaRef}
                aria-label="文章标题"
                className="editor-title-input"
                rows={1}
                value={activeDraft.title}
                onChange={(e) =>
                  patchLocalDraft({ title: e.target.value.replace(/[\r\n]+/g, " ") })
                }
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  e.preventDefault();
                  (markdownEditorRef.current ?? htmlEditorRef.current)?.focus();
                }}
                placeholder="输入文章标题（最多 64 字）"
              />
              <div className="editor-title-subrow">
                <div className="editor-meta-chips">
                  <button
                    type="button"
                    className="editor-chip-btn"
                    data-tone={activeDraft.coverAssetId ? "success" : selectedAccount ? "warn" : undefined}
                    onClick={(e) => openToolDrawer("meta", e.currentTarget)}
                  >
                    <ImageIcon size={12} aria-hidden="true" />
                    {activeDraft.coverAssetId ? "已设封面" : selectedAccount ? "未设封面（建稿必需）" : "添加封面（可选）"}
                  </button>
                  <button
                    type="button"
                    className="editor-chip-btn"
                    onClick={(e) => openToolDrawer("meta", e.currentTarget)}
                  >
                    {activeDraft.author ? `作者：${activeDraft.author}` : "设置作者与摘要"}
                  </button>
                </div>
                <span className={activeDraft.title.trim().length > 64 ? "text-red-700 font-semibold" : ""}>
                  标题 {activeDraft.title.trim().length} / 64 字
                </span>
              </div>
            </div>

            {pendingLateImage && pendingLateImage.draftId === activeDraft.id && (
              <div
                className="studio-note"
                data-tone="info"
                data-testid="late-image-notice"
                role="status"
              >
                <ImagePlus size={16} aria-hidden="true" />
                <div>
                  <p>
                    图片「{pendingLateImage.filename}」已保存至本机（<code>{pendingLateImage.assetRef}</code>），等待选择合适位置，不覆盖已有正文。
                  </p>
                  <div className="flex flex-wrap gap-2 mt-2">
                    <button
                      type="button"
                      data-testid="late-image-insert-btn"
                      className="studio-button studio-button-small studio-button-primary"
                      onClick={() => {
                        const ref = pendingLateImage.assetRef;
                        if (!insertInlineAsset(activeDraft.activeMode, ref, pendingLateImage.label)) {
                          setStatusBanner({ type: "info", text: "请选择正文中的安全位置，不要把图片插到标签、属性或代码里。" });
                          return;
                        }
                        setPendingLateImage(null);
                        setStatusBanner({ type: "success", text: `已在当前光标处插入图片 (${ref})` });
                      }}
                    >
                      在当前光标处插入
                    </button>
                    <button
                      type="button"
                      data-testid="late-image-dismiss-btn"
                      className="studio-button studio-button-small"
                      onClick={() => setPendingLateImage(null)}
                    >
                      忽略
                    </button>
                  </div>
                </div>
              </div>
            )}

            <div className="editor-body-wrap">
              {activeDraft.activeMode === "markdown" ? (
                <>
                  <MarkdownToolbar
                    onFormat={(action) => markdownEditorRef.current?.applyFormat(action)}
                    onInsertImageClick={() => inlineImgInputRef.current?.click()}
                  />
                  <MarkdownEditorSurface
                    key={activeDraft.id}
                    ref={markdownEditorRef}
                    value={activeDraft.markdown}
                    onChange={(next) => patchLocalDraft({ markdown: next })}
                    placeholder="在这里编写或粘贴 Markdown 正文…（输入 / 唤起快捷块，拖入或粘贴本机图片）"
                    onSlashStateChange={setSlashState}
                    onSelectionChange={setMarkdownSelection}
                    onLocalImageFile={(file) => void handleUploadInlineImage(file)}
                    onRejectedDropOrPaste={(msg) =>
                      setStatusBanner({ type: "error", text: msg })
                    }
                  />
                  {slashState && (
                    <SlashCommandPopover
                      key={slashState.query}
                      state={slashState}
                      onSelect={handleSelectSlashItem}
                      onClose={() => {
                        setSlashState(null);
                        markdownEditorRef.current?.focus();
                      }}
                    />
                  )}
                </>
              ) : (
                <>
                  <HtmlSourceTools
                    checking={preview?.draftId !== activeDraft.id || preview.htmlSource !== (activeDraft.htmlRefined ?? "")}
                    diagnostics={preview?.draftId === activeDraft.id && preview.htmlSource === (activeDraft.htmlRefined ?? "") ? preview.diagnostics ?? [] : []}
                    checkFailed={preview?.draftId === activeDraft.id && preview.htmlSource === (activeDraft.htmlRefined ?? "") && preview.failed}
                    formatting={formattingHtml}
                    onFormat={() => void formatHtmlSource()}
                    onInsertImage={() => inlineImgInputRef.current?.click()}
                    onJump={(issue) => htmlEditorRef.current?.jumpToLine(issue.line, issue.column, issue.to - issue.from)}
                  />
                  <MarkdownEditorSurface
                    key={`${activeDraft.id}:html`}
                    mode="html"
                    ref={htmlEditorRef}
                    value={activeDraft.htmlRefined ?? ""}
                    onChange={(htmlRefined) => patchLocalDraft({ htmlRefined })}
                    placeholder="编写 HTML 源码…"
                    onLocalImageFile={(file) => void handleUploadInlineImage(file)}
                    onRejectedDropOrPaste={(text) => setStatusBanner({ type: "error", text })}
                  />
                </>
              )}
            </div>
          </div>

          {canRewrite && activeDraft.activeMode === "markdown" && markdownSelection && (
            <div
              className="ai-selection-bar"
              data-testid="ai-selection-bar"
              role="toolbar"
              aria-label="划词 AI 快捷改写"
            >
              <span className="ai-selection-count">
                <Sparkles size={13} aria-hidden="true" />
                已选 {markdownSelection.text.trim().length} 字
              </span>
              <div className="ai-selection-actions">
                <button
                  type="button"
                  className="ai-selection-btn"
                  data-testid="ai-selection-deai"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() =>
                    void handleQuickRewriteTrigger(
                      "去 AI 味，消除模板套话，保留原意与事实，表达更像真人编辑口吻",
                      true
                    )
                  }
                >
                  去 AI 味
                </button>
                <button
                  type="button"
                  className="ai-selection-btn"
                  data-testid="ai-selection-expand"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() =>
                    void handleQuickRewriteTrigger(
                      "补充具体细节、论据或场景示例，扩写得更扎实丰满，保持原观点不变",
                      true
                    )
                  }
                >
                  扩写丰富
                </button>
                <button
                  type="button"
                  className="ai-selection-btn"
                  data-testid="ai-selection-condense"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() =>
                    void handleQuickRewriteTrigger(
                      "删除冗余词句，精简凝练，保留核心信息与关键数据",
                      true
                    )
                  }
                >
                  精简凝练
                </button>
                <button
                  type="button"
                  className="ai-selection-btn"
                  data-testid="ai-selection-casual"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() =>
                    void handleQuickRewriteTrigger(
                      "改写成更自然口语化的公众号表达，顺口好读但不失专业度",
                      true
                    )
                  }
                >
                  更口语
                </button>
                <button
                  type="button"
                  className="ai-selection-btn ai-selection-btn-custom"
                  data-testid="ai-selection-custom"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void handleQuickRewriteTrigger("", false)}
                >
                  自定义改写
                </button>
              </div>
            </div>
          )}

          <div className="wb-editor-foot">
            <span>{SOURCE_LABEL[activeDraft.sourceType]} · <WritingStats draft={activeDraft} /></span>
            <span>
              <kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>S</kbd> 保存
            </span>
          </div>
        </section>

        {/* Center/Right: Permanent Desktop Phone Preview (never replaced by AI) */}
        <PhonePreviewPane
          activeDraft={activeDraft}
          themeName={currentThemeName}
          currentPreview={currentPreview}
          sandboxSrcDoc={sandboxSrcDoc}
          onOpenThemeDrawer={() => openToolDrawer("theme")}
        />

        {/* Right: On-demand Tool & AI Copilot Side Panel (stays mounted on narrow viewport when selected) */}
        {(drawerOpen || narrowPane === "tools") && (
          <EditorToolDrawer
            isOpen={drawerOpen}
            activeTab={drawerTab}
            onSelectTab={(tab) => {
              setDrawerTab(tab);
              setDrawerOpen(true);
            }}
            onClose={closeToolDrawer}
            activeDraft={activeDraft}
            dirty={dirty}
            themes={themes}
            aiProviders={aiProviders}
            canManagePersonas={canManagePersonas}
            selectedAccount={selectedAccount}
            saveStatus={saveStatus}
            previewStats={
              currentPreview && !currentPreview.failed
                ? {
                    chars: currentPreview.rawHtmlChars,
                    bytes: currentPreview.rawHtmlBytes,
                  }
                : null
            }
            allWarnings={allWarnings}
            history={history}
            recentOperations={recentOperations}
            coverInputRef={coverInputRef}
            historyActionRef={historyActionRef}
            onPatchDraft={patchLocalDraft}
            onApplyAiCandidate={applyAiCandidate}
            markdownSelection={markdownSelection}
            pendingQuickRewrite={pendingQuickRewrite}
            onClearPendingQuickRewrite={() => setPendingQuickRewrite(null)}
            onEnsureSavedForAi={ensureSavedForAi}
            onInsertAtCaret={handleInsertAtCaret}
            onInsertPersonaSnippet={handleInsertPersonaSnippet}
            onJumpToMarkdownLine={handleJumpToMarkdownLine}
            onInsertMotif={(file, label) => void handleUploadInlineImage(file, label)}
            onStatusBanner={setStatusBanner}
            onRefreshOperations={(id) => void loadOperations(id)}
            onOpenReconcile={(op) => {
              setDialogError("");
              setReconcileTarget(op);
              setReconcileLookup(null);
              setReconcileMode("link_verified_draft");
              setReconcileDraftIdInput("");
              setReconcileNoteInput("");
              setReconcileRiskChecked(false);
            }}
            onRetryWriteback={(opId) => void handleRetryWriteback(opId)}
            onNavigateSettings={(event) => void guardNavigation(event, drawerTab === "check" ? "/settings#wechat" : "/settings#ai")}
          />
        )}
      </main>

      {coverCropModal && (
        <StudioDialog
          eyebrow="封面图本地裁切与适配"
          title="确认公众号 2.35:1 封面图"
          busy={coverCropModal.uploading}
          onDismiss={() => {
            if (!coverCropModal.uploading) dismissCoverCropModal();
          }}
        >
          <div className="space-y-3" data-testid="cover-crop-dialog">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs studio-muted">
              <span>
                原图尺寸：{coverCropModal.inspection.width} × {coverCropModal.inspection.height}（约{" "}
                {coverCropModal.inspection.aspectRatio}:1）
              </span>
              <span
                className="studio-badge"
                data-tone={
                  coverCropModal.inspection.aspectMatch === "exact" ? "success" : "warn"
                }
              >
                {coverCropModal.mode === "original"
                  ? "使用原图"
                  : "输出 940 × 400 (2.35:1)"}
              </span>
            </div>

            <p className="text-xs studio-muted">{coverCropModal.inspection.guidance}</p>

            <div className="cover-crop-preview">
              {coverCropModal.rendering ? (
                <div className="flex items-center gap-2 text-xs studio-muted p-6">
                  <Loader2 size={15} className="animate-spin" aria-hidden="true" />
                  <span>正在本机生成 2.35:1 预览（尚未上传）…</span>
                </div>
              ) : (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={
                    coverCropModal.mode === "original"
                      ? coverCropModal.inspection.previewUrl
                      : coverCropModal.renderedPreviewUrl ?? coverCropModal.inspection.previewUrl
                  }
                  alt="待确认的公众号封面图本地预览"
                />
              )}
            </div>

            <fieldset className="flex flex-wrap gap-2" aria-label="封面裁切模式">
              <button
                type="button"
                data-testid="cover-mode-crop"
                aria-pressed={coverCropModal.mode === "crop"}
                className={`studio-button studio-button-small ${coverCropModal.mode === "crop" ? "studio-button-active" : ""}`}
                disabled={coverCropModal.uploading}
                onClick={() => void handleChangeCoverCropMode("crop")}
              >
                <Crop size={13} aria-hidden="true" /> 居中裁切 2.35:1
              </button>
              <button
                type="button"
                data-testid="cover-mode-pad"
                aria-pressed={coverCropModal.mode === "pad"}
                className={`studio-button studio-button-small ${coverCropModal.mode === "pad" ? "studio-button-active" : ""}`}
                disabled={coverCropModal.uploading}
                onClick={() => void handleChangeCoverCropMode("pad")}
              >
                <Maximize2 size={13} aria-hidden="true" /> 留白适配 2.35:1
              </button>
              <button
                type="button"
                data-testid="cover-mode-original"
                aria-pressed={coverCropModal.mode === "original"}
                className={`studio-button studio-button-small ${coverCropModal.mode === "original" ? "studio-button-active" : ""}`}
                disabled={coverCropModal.uploading}
                onClick={() => void handleChangeCoverCropMode("original")}
              >
                <Square size={13} aria-hidden="true" /> 保留原图
              </button>
            </fieldset>

            {coverCropModal.error && (
              <div className="studio-note" data-tone="danger" role="alert">
                {coverCropModal.error}
              </div>
            )}

            <p className="text-[11px] studio-muted">
              当前所有预览与裁切均在本机浏览器完成，尚未上传文件；取消将不写入任何资源或草稿。
            </p>

            <div className="studio-dialog-footer">
              <button
                type="button"
                data-testid="cover-crop-cancel-btn"
                className="studio-button"
                disabled={coverCropModal.uploading}
                onClick={dismissCoverCropModal}
              >
                取消
              </button>
              <button
                type="button"
                data-testid="cover-crop-confirm-btn"
                className="studio-button studio-button-primary"
                disabled={coverCropModal.uploading || coverCropModal.rendering}
                onClick={() => void handleConfirmCoverUpload()}
              >
                {coverCropModal.uploading ? (
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                ) : (
                  <ImageIcon size={14} aria-hidden="true" />
                )}
                {coverCropModal.uploading ? "正在保存…" : "确认设为封面"}
              </button>
            </div>
          </div>
        </StudioDialog>
      )}

      {prepared && (
        <PublishConfirmDialog
          prepared={prepared}
          publishing={publishing}
          confirmDegraded={confirmDegraded}
          onConfirmDegradedChange={setConfirmDegraded}
          confirmCreateNew={confirmCreateNew}
          onConfirmCreateNewChange={setConfirmCreateNew}
          dialogError={dialogError}
          returnFocusRef={pushActionRef}
          onDismiss={() => setPrepared(null)}
          onExecute={() => void handleExecutePublish()}
        />
      )}

      {reconcileTarget && (
        <ReconcileOperationDialog
          target={reconcileTarget}
          reconciling={reconciling}
          mode={reconcileMode}
          onModeChange={setReconcileMode}
          draftIdInput={reconcileDraftIdInput}
          onDraftIdInputChange={setReconcileDraftIdInput}
          noteInput={reconcileNoteInput}
          onNoteInputChange={setReconcileNoteInput}
          riskChecked={reconcileRiskChecked}
          onRiskCheckedChange={setReconcileRiskChecked}
          lookup={reconcileLookup}
          lookupLoading={reconcileLookupLoading}
          onLookup={(opId) => void loadReconciliationDrafts(opId)}
          dialogError={dialogError}
          fallbackFocusRef={historyActionRef}
          onDismiss={() => setReconcileTarget(null)}
          onSubmit={() => void handleSubmitReconciliation()}
        />
      )}
    </div>
  );
}
