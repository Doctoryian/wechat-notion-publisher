"use client";

import Link from "next/link";
import type { RefObject } from "react";
import {
  AlertTriangle,
  ImagePlus,
  Loader2,
  Palette,
  Save,
  ShieldAlert,
  Smartphone,
} from "lucide-react";
import type {
  DraftWarning,
  LocalDraft,
  PublishOperationRecord,
  ThemeId,
  WechatAccountPublic,
} from "@/lib/types";

export interface ThemeSummaryView {
  id: ThemeId;
  name: string;
  description: string;
  defaultPrimaryColor: string;
  defaultFontSize: number;
}

export const OPERATION_LABEL: Record<PublishOperationRecord["status"], string> = {
  pending_confirm: "未确认",
  preparing_assets: "准备素材",
  asset_failed: "素材未通过",
  sending: "正在建稿",
  draft_created: "已建草稿",
  rejected: "建稿被拒",
  pending_verification: "待人工核对",
  completed: "已建草稿",
  writeback_failed: "已建草稿 · 回写未完成",
};

export const WRITEBACK_LABEL: Record<PublishOperationRecord["writebackStatus"], string> = {
  not_applicable: "未启用或不适用",
  pending: "等待回写",
  succeeded: "已回写",
  failed: "回写失败",
  skipped_conflict: "状态有冲突，未回写",
  ambiguous: "回写结果待确认",
};

function computeSrcDocKey(srcDoc: string): string {
  // Lightweight FNV-1a hash + length so remounting the sandboxed iframe on preview update
  // uses initial-load replace semantics instead of pushing subframe entries into window.history.
  let h = 0x811c9dc5;
  for (let i = 0; i < srcDoc.length; i += 1) {
    h ^= srcDoc.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${srcDoc.length}-${h >>> 0}`;
}

/**
 * Permanent desktop phone preview column (A1):
 * Always stays mounted & visible on desktop even when AI Copilot or other tool panels open.
 * Strictly preserves sandbox="" iframe + CSP external-image isolation (R04).
 */
export function PhonePreviewPane({
  activeDraft,
  themeName,
  currentPreview,
  sandboxSrcDoc,
  onOpenThemeDrawer,
}: {
  activeDraft: LocalDraft;
  themeName: string;
  currentPreview: { draftId: string; html: string; warnings: DraftWarning[]; failed: boolean } | null;
  sandboxSrcDoc: string;
  onOpenThemeDrawer: () => void;
}) {
  const iframeKey = computeSrcDocKey(sandboxSrcDoc);
  return (
    <section
      id="editor-preview-pane"
      className="editor-pane editor-pane-preview"
      data-pane="preview"
      aria-label="手机近似预览"
    >
      <div className="preview-col-head">
        <span className="preview-col-title">
          <Smartphone size={14} aria-hidden="true" />
          <span>手机近似预览</span>
        </span>
        <button
          type="button"
          className="editor-chip-btn"
          onClick={onOpenThemeDrawer}
          title={activeDraft.activeMode === "html" ? "查看主题与排版候选" : "调整主题与字号"}
        >
          <Palette size={12} aria-hidden="true" />
          <span>
            {activeDraft.activeMode === "html" ? "HTML 内联样式" : `${themeName} · ${activeDraft.themeFontSize}px`}
          </span>
        </button>
      </div>

      <div className="preview-col-scroll">
        <div className="wb-phone">
          <div className="wb-phone-bar">
            <span>公众号文章预览</span>
            <span>{activeDraft.activeMode === "html" ? "HTML 精修" : "Markdown"}</span>
          </div>
          {currentPreview?.failed ? (
            <div className="p-3">
              <p className="studio-note" data-tone="danger" role="alert">
                预览未能生成。正文未受影响；修改正文或样式后会重新渲染。
              </p>
            </div>
          ) : currentPreview ? (
            <iframe
              key={iframeKey}
              title="微信公众号近似预览"
              sandbox=""
              srcDoc={sandboxSrcDoc}
            />
          ) : (
            <div className="p-4">
              <p className="studio-note" role="status">
                <Loader2 size={15} className="animate-spin" /> 正在渲染当前稿件…
              </p>
            </div>
          )}
        </div>
        <p className="wb-preview-note">本机隔离渲染（不外连）· 实际以公众号草稿箱为准</p>
      </div>
    </section>
  );
}

/**
 * Pre-publish readiness & operation history panel (rendered inside the on-demand tool drawer).
 */
export function PublishCheckPanel({
  activeDraft,
  selectedAccount,
  saveStatus,
  previewStats,
  allWarnings,
  history,
  recentOperations,
  historyActionRef,
  onRefreshOperations,
  onOpenReconcile,
  onRetryWriteback,
  onNavigateSettings,
}: {
  activeDraft: LocalDraft;
  selectedAccount?: WechatAccountPublic;
  saveStatus: string;
  previewStats?: { chars: number; bytes: number } | null;
  allWarnings: Array<[string, DraftWarning]>;
  history: { draftId: string; items: PublishOperationRecord[]; error: string } | null;
  recentOperations: PublishOperationRecord[];
  historyActionRef: RefObject<HTMLButtonElement | null>;
  onRefreshOperations: (draftId: string) => void;
  onOpenReconcile: (op: PublishOperationRecord) => void;
  onRetryWriteback: (operationId: string) => void;
  onNavigateSettings: (event: { preventDefault: () => void }) => void;
}) {
  return (
    <div className="wb-panel-scroll space-y-3" data-testid="publish-check-panel">
      <div className="wb-list-surface">
        <h3>建稿前检查</h3>
        <p className="studio-muted text-xs mt-1">
          这里显示本机提示；点击推送后由服务端再次校验本次快照。
        </p>
        <div className="wb-check-row">
          <Smartphone size={15} aria-hidden="true" />
          <span>
            目标公众号：<strong>{selectedAccount?.name ?? "未选择"}</strong>
            {!selectedAccount && (
              <>
                {" "}
                ·{" "}
                <Link className="underline" href="/settings#wechat" onNavigate={onNavigateSettings}>
                  前往设置
                </Link>
              </>
            )}
          </span>
        </div>
        <div className="wb-check-row">
          <ImagePlus size={15} aria-hidden="true" />
          <span>
            封面：{activeDraft.coverAssetId ? "已选择，待服务端校验" : "未上传，不能创建草稿"}
          </span>
        </div>
        <div className="wb-check-row">
          <Save size={15} aria-hidden="true" />
          <span>
            当前版本：v{activeDraft.revision} · {saveStatus}
          </span>
        </div>
        {previewStats && (
          <div className="wb-check-row">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              正文 HTML：{previewStats.chars.toLocaleString()} / 20,000 字符（
              {(previewStats.bytes / 1024).toFixed(1)} KB / 1 MB）
              {(previewStats.chars >= 20000 || previewStats.bytes >= 1024 * 1024) && (
                <strong> · 已超限，推稿将被阻断</strong>
              )}
            </span>
          </div>
        )}
        {allWarnings.map(([key, warning]) => (
          <div key={key} className="wb-check-row">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              <strong>{warning.blocking ? "阻断提示：" : "内容提示："}</strong>
              {warning.message}
            </span>
          </div>
        ))}
      </div>

      <div className="wb-list-surface space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3>本稿推送记录</h3>
          <button
            ref={historyActionRef}
            type="button"
            className="studio-button studio-button-small"
            onClick={() => onRefreshOperations(activeDraft.id)}
          >
            刷新记录
          </button>
        </div>
        {history?.error ? (
          <div className="studio-note" data-tone="danger" role="alert">
            <span>{history.error}</span>
          </div>
        ) : !history ? (
          <p className="studio-muted text-xs" role="status">
            正在读取本稿记录…
          </p>
        ) : !recentOperations.length ? (
          <p className="studio-muted text-xs">
            还没有推稿记录。微信建稿与 Notion 回写状态将分开显示。
          </p>
        ) : (
          recentOperations.map((op) => (
            <article
              key={op.operationId}
              data-operation-id={op.operationId}
              className="wb-operation-card space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-1">
                <strong>
                  {op.snapshot.accountName} · v{op.draftRevision}
                </strong>
                <span
                  className="studio-badge"
                  data-status={op.status}
                  data-tone={
                    op.status === "pending_verification"
                      ? "warn"
                      : op.wechatDraftId
                        ? "success"
                        : undefined
                  }
                >
                  {OPERATION_LABEL[op.status]}
                </span>
              </div>
              {op.wechatDraftId && <p className="break-all">草稿 ID：{op.wechatDraftId}</p>}
              {op.wechatError && (
                <p className="studio-note" data-tone="warn">
                  {op.wechatError}
                </p>
              )}
              <p className="studio-muted">
                Notion 回写：{WRITEBACK_LABEL[op.writebackStatus]}
                {op.writebackError ? `（${op.writebackError}）` : ""}
              </p>
              {op.reconciliationAction && (
                <div className="studio-note">
                  <div>
                    <strong>已人工核对（原状态保留为未知）</strong>
                    <br />
                    {op.reconciliationAction === "linked_verified_draft"
                      ? "已关联核实草稿"
                      : "已自担重复风险允许另建"}
                    {op.reconciliationNote && <p>{op.reconciliationNote}</p>}
                  </div>
                </div>
              )}
              {op.status === "pending_verification" && !op.reconciliationAction && (
                <button
                  type="button"
                  className="studio-button studio-button-small"
                  onClick={() => onOpenReconcile(op)}
                >
                  <ShieldAlert size={14} aria-hidden="true" /> 人工核对处理（解除待核对阻断）
                </button>
              )}
              {op.wechatDraftId &&
                op.writebackStatus !== "succeeded" &&
                op.writebackStatus !== "not_applicable" && (
                  <button
                    type="button"
                    className="studio-button studio-button-small"
                    onClick={() => onRetryWriteback(op.operationId)}
                  >
                    仅补回写 Notion（不重建草稿）
                  </button>
                )}
            </article>
          ))
        )}
      </div>
    </div>
  );
}
