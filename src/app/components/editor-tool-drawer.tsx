"use client";

import Link from "next/link";
import type { RefObject } from "react";
import { useEffect, useState } from "react";
import {
  ClipboardCheck,
  FileSliders,
  Image as ImageIcon,
  Palette,
  ScanText,
  Sparkles,
  TextQuote,
  Upload,
  X,
} from "lucide-react";
import { getAiTaskAvailability } from "@/lib/ai-presets";
import { LocalArticleAudit } from "./ai-audit-tab";
import { StudioField } from "../workbench-ui";
import { AiCopilotPane } from "./ai-copilot-pane";
import { AiLayoutComposer } from "./ai-layout-composer";
import { WritingPersonaPicker } from "./ai-persona-dialog";
import type { MarkdownSelectionSnapshot } from "./markdown-editor-surface";
import { PublishCheckPanel, type ThemeSummaryView } from "./preview-publish-pane";
import { ThemeCardGallery } from "./theme-card-gallery";
import type {
  AiCandidateRecord,
  AiProviderPublic,
  DraftWarning,
  LocalDraft,
  PublishOperationRecord,
  WechatAccountPublic,
} from "@/lib/types";

export type EditorToolTab = "meta" | "theme" | "check" | "proof" | "snippets" | "ai";

export interface PendingQuickRewrite {
  id: number;
  instruction: string;
  autoRun: boolean;
  selection: MarkdownSelectionSnapshot;
}

const TAB_META: Array<{ id: EditorToolTab; label: string; icon: typeof FileSliders }> = [
  { id: "meta", label: "文章信息", icon: FileSliders },
  { id: "theme", label: "主题", icon: Palette },
  { id: "proof", label: "文字体检", icon: ScanText },
  { id: "check", label: "推稿检查", icon: ClipboardCheck },
  { id: "snippets", label: "常用片段", icon: TextQuote },
  { id: "ai", label: "AI 副驾驶", icon: Sparkles },
];

/**
 * On-demand side tool panel for `/editor/[id]`:
 * - Desktop: docks cleanly beside the permanent PhonePreviewPane (AI & Preview side-by-side).
 * - Narrow viewport (390x844): acts as the 3rd pane without unmounting the editor.
 * - Supports Escape key to close and restore focus to the triggering button.
 */
export function EditorToolDrawer({
  isOpen,
  activeTab: requestedTab,
  onSelectTab,
  onClose,
  activeDraft,
  dirty,
  themes,
  aiProviders,
  canManagePersonas,
  selectedAccount,
  saveStatus,
  previewStats,
  allWarnings,
  history,
  recentOperations,
  coverInputRef,
  historyActionRef,
  onPatchDraft,
  onApplyAiCandidate,
  markdownSelection,
  pendingQuickRewrite,
  onClearPendingQuickRewrite,
  onEnsureSavedForAi,
  onInsertAtCaret,
  onInsertPersonaSnippet,
  onJumpToMarkdownLine,
  onInsertMotif,
  onStatusBanner,
  onRefreshOperations,
  onOpenReconcile,
  onRetryWriteback,
  onNavigateSettings,
}: {
  isOpen: boolean;
  activeTab: EditorToolTab;
  onSelectTab: (tab: EditorToolTab) => void;
  onClose: () => void;
  activeDraft: LocalDraft;
  dirty: boolean;
  themes: ThemeSummaryView[];
  aiProviders: AiProviderPublic[];
  canManagePersonas: boolean;
  selectedAccount?: WechatAccountPublic;
  saveStatus: string;
  previewStats?: { chars: number; bytes: number } | null;
  allWarnings: Array<[string, DraftWarning]>;
  history: { draftId: string; items: PublishOperationRecord[]; error: string } | null;
  recentOperations: PublishOperationRecord[];
  coverInputRef: RefObject<HTMLInputElement | null>;
  historyActionRef: RefObject<HTMLButtonElement | null>;
  onPatchDraft: (patch: Partial<LocalDraft>) => void;
  onApplyAiCandidate: (candidate: AiCandidateRecord, payload: Record<string, unknown>) => Promise<boolean>;
  markdownSelection: MarkdownSelectionSnapshot | null;
  pendingQuickRewrite: PendingQuickRewrite | null;
  onClearPendingQuickRewrite: () => void;
  onEnsureSavedForAi: () => Promise<LocalDraft | null>;
  onInsertAtCaret: (text: string) => boolean;
  onInsertPersonaSnippet: (position: "start" | "end", snippet: string) => void;
  onJumpToMarkdownLine: (line: number, column: number, length: number) => void;
  onInsertMotif: (file: File, label: string) => void;
  onStatusBanner: (banner: { type: "info" | "success" | "error"; text: string }) => void;
  onRefreshOperations: (draftId: string) => void;
  onOpenReconcile: (op: PublishOperationRecord) => void;
  onRetryWriteback: (operationId: string) => void;
  onNavigateSettings: (event: { preventDefault: () => void }) => void;
}) {
  const hasAi = aiProviders.some((provider) => provider.hasApiKey);
  const canLayout = aiProviders.some((provider) =>
    provider.hasApiKey && getAiTaskAvailability(provider, "layout_html") !== "incompatible"
  );
  const tabs = TAB_META.filter(({ id }) => {
    if (id === "ai") return hasAi;
    if (id === "snippets") return !hasAi && canManagePersonas;
    return true;
  });
  const activeTab = tabs.some(({ id }) => id === requestedTab) ? requestedTab : "proof";
  const [snippetId, setSnippetId] = useState("");
  const [aiLayout, setAiLayout] = useState(false);

  useEffect(() => {
    if (pendingQuickRewrite) {
      setAiLayout(false);
    }
  }, [pendingQuickRewrite]);
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Do not intercept Escape if a modal <dialog open> is currently displayed on top
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  const activeHeading = tabs.find((t) => t.id === activeTab)?.label ?? "工具面板";

  return (
    <aside
      id="editor-tool-pane"
      className="editor-pane editor-pane-drawer"
      data-pane="tools"
      data-testid={isOpen ? "editor-tool-drawer" : undefined}
      aria-label="写作工具面板"
    >
      <div className="drawer-head">
        <strong className="text-sm font-bold">{activeHeading}</strong>
        {isOpen && (
          <button
            type="button"
            className="studio-button studio-icon-button studio-button-ghost"
            aria-label="关闭工具面板（Escape）"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="drawer-tabs" role="tablist" aria-label="工具切换">
        {tabs.map(({ id, label, icon: Icon }, index) => (
          <button
            key={id}
            type="button"
            role="tab"
            className="drawer-tab-btn"
            data-testid={id === "snippets" ? "tool-tab-snippets" : undefined}
            aria-selected={activeTab === id}
            tabIndex={activeTab === id ? 0 : -1}
            onKeyDown={(event) => {
              const next = event.key === "ArrowRight" ? (index + 1) % tabs.length
                : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
                : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
              if (next < 0) return;
              event.preventDefault();
              event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
              onSelectTab(tabs[next].id);
            }}
            onClick={() => onSelectTab(id)}
          >
            <Icon size={13} aria-hidden="true" />
            <span>{label}</span>
            {id === "check" && allWarnings.length > 0 && (
              <span className="studio-counter">{allWarnings.length}</span>
            )}
          </button>
        ))}
      </div>

      {activeTab === "meta" && (
        <div className="wb-panel-scroll space-y-4" data-testid="article-meta-panel">
          <div className="wb-list-surface space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3>封面图（2.35:1）</h3>
              <span
                className="studio-badge"
                data-tone={activeDraft.coverAssetId ? "success" : "warn"}
              >
                {activeDraft.coverAssetId ? "已设封面" : "建稿必需"}
              </span>
            </div>

            <div className="cover-preview-box">
              {activeDraft.coverAssetId ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  src={`/api/assets/${encodeURIComponent(activeDraft.coverAssetId)}`}
                  alt="当前文章封面图预览"
                />
              ) : (
                <div className="flex flex-col items-center gap-1.5 text-xs studio-muted p-4">
                  <ImageIcon size={20} aria-hidden="true" />
                  <span>尚未上传封面图</span>
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="studio-button studio-button-small"
                onClick={() => coverInputRef.current?.click()}
              >
                <Upload size={14} aria-hidden="true" />
                {activeDraft.coverAssetId ? "更换封面图" : "上传封面图"}
              </button>
            </div>
          </div>

          <div className="wb-list-surface space-y-3">
            <h3>元信息</h3>
            <StudioField
              label={`作者（${activeDraft.author.trim().length} / 16 字）`}
              help="留空时使用目标公众号默认作者；超出 16 字将在推稿前阻断，不静默截断。"
            >
              <input
                className="studio-control"
                value={activeDraft.author}
                onChange={(e) => onPatchDraft({ author: e.target.value })}
                placeholder="留空使用公众号默认作者（最多 16 字）"
              />
            </StudioField>
            <StudioField
              label={`文章摘要（${activeDraft.digest.trim().length} / 120 字）`}
              help="超出 120 字将在推稿前阻断，不静默截断。"
            >
              <textarea
                className="studio-control"
                rows={4}
                value={activeDraft.digest}
                onChange={(e) => onPatchDraft({ digest: e.target.value })}
                placeholder="填写文章摘要（最多 120 字）"
              />
            </StudioField>
          </div>
        </div>
      )}

      {activeTab === "theme" && (
        <ThemeCardGallery
          activeDraft={activeDraft}
          themes={themes}
          onPatchDraft={onPatchDraft}
          onOpenLayout={canLayout ? () => { setAiLayout(true); onSelectTab("ai"); } : undefined}
          onInsertMotif={onInsertMotif}
        />
      )}

      {activeTab === "proof" && (
        <div className="wb-panel-scroll space-y-3" data-testid="local-writing-tools">
          <LocalArticleAudit key={activeDraft.id} activeDraft={activeDraft} onJumpToMarkdownLine={onJumpToMarkdownLine} />
          <div className="creator-inline">
            <button type="button" className="studio-button studio-button-small" onClick={() => onSelectTab("theme")}>
              <Palette size={14} aria-hidden="true" /> 主题与图案
            </button>
            <button type="button" className="studio-button studio-button-small" onClick={() => onSelectTab("check")}>
              <ClipboardCheck size={14} aria-hidden="true" /> 推稿检查
            </button>
          </div>
          {!hasAi && <p className="studio-muted text-xs">
            写作、排版和体检都不需要 AI。<Link className="underline" href="/settings#ai" onNavigate={onNavigateSettings}>可选：配置 AI</Link>
          </p>}
        </div>
      )}

      {activeTab === "snippets" && (
        <div className="wb-panel-scroll space-y-3" data-testid="local-snippets">
          <p className="studio-muted text-xs">片段保存在本机。选择或保存不会改稿，点击插入后才会修改正文。</p>
          <div className="wb-list-surface">
            <WritingPersonaPicker
              localOnly
              selectedId={snippetId}
              onSelect={setSnippetId}
              onInsert={onInsertPersonaSnippet}
              canInsert={activeDraft.activeMode === "markdown"}
            />
          </div>
        </div>
      )}

      {activeTab === "check" && (
        <PublishCheckPanel
          activeDraft={activeDraft}
          selectedAccount={selectedAccount}
          saveStatus={saveStatus}
          previewStats={previewStats}
          allWarnings={allWarnings}
          history={history}
          recentOperations={recentOperations}
          historyActionRef={historyActionRef}
          onRefreshOperations={onRefreshOperations}
          onOpenReconcile={onOpenReconcile}
          onRetryWriteback={onRetryWriteback}
          onNavigateSettings={onNavigateSettings}
        />
      )}

      {activeTab === "ai" && hasAi && (
        <>
          {canLayout && <div className="flex gap-2 px-3 py-2 border-b border-slate-200">
            <button type="button" className="studio-button studio-button-small" aria-pressed={!aiLayout}
              onClick={() => setAiLayout(false)}>单项任务</button>
            <button type="button" className="studio-button studio-button-small" aria-pressed={aiLayout}
              onClick={() => setAiLayout(true)}>排版方案</button>
          </div>}
          {canLayout && aiLayout ? (
            <AiLayoutComposer draft={activeDraft} dirty={dirty} providers={aiProviders}
              onApply={onApplyAiCandidate} onNavigateSettings={onNavigateSettings} />
          ) : (
            <AiCopilotPane
              key={activeDraft.id}
              activeDraft={activeDraft}
              dirty={dirty}
              aiProviders={aiProviders}
              markdownSelection={markdownSelection}
              pendingQuickRewrite={pendingQuickRewrite}
              onClearPendingQuickRewrite={onClearPendingQuickRewrite}
              onEnsureSavedForAi={onEnsureSavedForAi}
              onInsertAtCaret={onInsertAtCaret}
              onInsertPersonaSnippet={onInsertPersonaSnippet}
              onJumpToMarkdownLine={onJumpToMarkdownLine}
              onApplyCandidate={onApplyAiCandidate}
              onStatusBanner={onStatusBanner}
              onSettingsNavigate={onNavigateSettings}
            />
          )}
        </>
      )}
    </aside>
  );
}
