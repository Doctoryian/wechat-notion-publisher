"use client";

import type { RefObject } from "react";
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react";
import { StudioDialog, StudioField } from "../workbench-ui";
import type { PublishOperationRecord } from "@/lib/types";

export interface OnlineWechatDraftItem {
  media_id: string;
  update_time: number;
  content?: {
    news_item?: Array<{
      title?: string;
      author?: string;
      digest?: string;
    }>;
  };
}

export interface PreparedPublishView {
  operation: PublishOperationRecord;
  requiresRepublishConfirm: boolean;
  priorDraftIds: string[];
  validationErrors: string[];
  degradedWarnings: string[];
}

export function PublishConfirmDialog({
  prepared,
  publishing,
  confirmDegraded,
  onConfirmDegradedChange,
  confirmCreateNew,
  onConfirmCreateNewChange,
  dialogError,
  returnFocusRef,
  onDismiss,
  onExecute,
}: {
  prepared: PreparedPublishView;
  publishing: boolean;
  confirmDegraded: boolean;
  onConfirmDegradedChange: (checked: boolean) => void;
  confirmCreateNew: boolean;
  onConfirmCreateNewChange: (checked: boolean) => void;
  dialogError: string;
  returnFocusRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  onExecute: () => void;
}) {
  return (
    <StudioDialog
      title="确认推送到微信公众号草稿箱"
      eyebrow="仅创建草稿 · 不发布"
      busy={publishing}
      returnFocusRef={returnFocusRef}
      onDismiss={onDismiss}
    >
      <div className="space-y-3">
        <dl className="wb-list-surface break-words text-sm space-y-1.5">
          <div>
            <dt className="inline studio-muted">目标公众号：</dt>
            <dd className="inline font-semibold">{prepared.operation.snapshot.accountName}</dd>
          </div>
          <div>
            <dt className="inline studio-muted">文章标题：</dt>
            <dd className="inline">{prepared.operation.snapshot.title || "（未填写）"}</dd>
          </div>
          <div>
            <dt className="inline studio-muted">锁定版本：</dt>
            <dd className="inline">
              v{prepared.operation.draftRevision} · {prepared.operation.snapshot.activeMode.toUpperCase()}
            </dd>
          </div>
          <div>
            <dt className="inline studio-muted">素材：</dt>
            <dd className="inline">
              封面{prepared.operation.snapshot.coverAssetId ? "已选" : "未选"} · 正文图片{" "}
              {prepared.operation.snapshot.inlineImageRefs.length} 张
            </dd>
          </div>
          <div>
            <dt className="inline studio-muted">Notion 状态回写：</dt>
            <dd className="inline">
              {prepared.operation.snapshot.writebackTarget.enabled
                ? `已启用 → ${prepared.operation.snapshot.writebackTarget.targetStatusValue}（预检只读，未验证写权限）`
                : "不适用 / 未启用"}
            </dd>
          </div>
        </dl>

        {prepared.validationErrors.length > 0 && (
          <div className="studio-note" data-tone="danger" role="alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <div>
              <strong>以下问题阻断建稿，请修正后再试：</strong>
              <ul className="list-disc pl-4">
                {[...new Set(prepared.validationErrors)].map((error) => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {prepared.degradedWarnings.length > 0 && (
          <div className="studio-note" data-tone="warn">
            <div>
              <strong>非图片内容提示</strong>
              <ul className="list-disc pl-4">
                {[...new Set(prepared.degradedWarnings)].map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
              <label className="flex items-start gap-2 mt-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={confirmDegraded}
                  disabled={publishing}
                  onChange={(e) => onConfirmDegradedChange(e.target.checked)}
                />
                <span>我已知晓以上内容可能降级，确认继续建稿。</span>
              </label>
            </div>
          </div>
        )}

        {prepared.requiresRepublishConfirm && (
          <label className="studio-note" data-tone="warn">
            <input
              type="checkbox"
              className="mt-1"
              checked={confirmCreateNew}
              disabled={publishing}
              onChange={(e) => onConfirmCreateNewChange(e.target.checked)}
            />
            <span>
              此稿曾推送到该公众号（历史草稿 ID：{prepared.priorDraftIds[0]}）。我确认本次
              <strong>另建草稿</strong>，不更新原草稿。
            </span>
          </label>
        )}

        {dialogError && (
          <p className="studio-note" data-tone="danger" role="alert">
            {dialogError}
          </p>
        )}
      </div>

      <div className="studio-dialog-footer">
        <button type="button" className="studio-button" disabled={publishing} onClick={onDismiss}>
          取消
        </button>
        <button
          type="button"
          className="studio-button studio-button-primary"
          disabled={
            publishing ||
            prepared.validationErrors.length > 0 ||
            (prepared.requiresRepublishConfirm && !confirmCreateNew) ||
            (prepared.degradedWarnings.length > 0 && !confirmDegraded)
          }
          onClick={onExecute}
        >
          {publishing ? (
            <Loader2 size={16} className="animate-spin" aria-hidden="true" />
          ) : (
            <CheckCircle2 size={16} aria-hidden="true" />
          )}
          {publishing ? "正在上传素材并建稿…" : "确认创建微信草稿"}
        </button>
      </div>
    </StudioDialog>
  );
}

export function ReconcileOperationDialog({
  target,
  reconciling,
  mode,
  onModeChange,
  draftIdInput,
  onDraftIdInputChange,
  noteInput,
  onNoteInputChange,
  riskChecked,
  onRiskCheckedChange,
  lookup,
  lookupLoading,
  onLookup,
  dialogError,
  fallbackFocusRef,
  onDismiss,
  onSubmit,
}: {
  target: PublishOperationRecord;
  reconciling: boolean;
  mode: "link_verified_draft" | "acknowledge_risk_allow_new";
  onModeChange: (mode: "link_verified_draft" | "acknowledge_risk_allow_new") => void;
  draftIdInput: string;
  onDraftIdInputChange: (val: string) => void;
  noteInput: string;
  onNoteInputChange: (val: string) => void;
  riskChecked: boolean;
  onRiskCheckedChange: (checked: boolean) => void;
  lookup: { operationId: string; items: OnlineWechatDraftItem[]; error?: string } | null;
  lookupLoading: boolean;
  onLookup: (operationId: string) => void;
  dialogError: string;
  fallbackFocusRef: RefObject<HTMLElement | null>;
  onDismiss: () => void;
  onSubmit: () => void;
}) {
  return (
    <StudioDialog
      title="人工核对草稿结果"
      eyebrow="不确定是否建稿 · 不会自动重发"
      busy={reconciling}
      fallbackFocusRef={fallbackFocusRef}
      onDismiss={onDismiss}
    >
      <div className="space-y-3">
        <div className="studio-note" data-tone="warn">
          <AlertTriangle size={17} aria-hidden="true" />
          <div className="space-y-2 min-w-0">
            <p>
              原公众号：<strong>{target.snapshot.accountName}</strong> · {target.snapshot.title}
            </p>
            <p>{target.wechatError}</p>
            <button
              type="button"
              className="studio-button studio-button-small"
              disabled={lookupLoading || reconciling}
              onClick={() => onLookup(target.operationId)}
            >
              {lookupLoading ? "正在查询…" : "只读查询原公众号最近草稿"}
            </button>
            {lookup?.operationId === target.operationId &&
              (lookup.error ? (
                <p role="alert">{lookup.error}</p>
              ) : (
                <div className="max-h-32 overflow-auto">
                  <p>这里只显示最近草稿。没有找到不代表未创建，请在原公众号后台继续核对。</p>
                  <ul className="list-disc pl-4">
                    {lookup.items.map((item) => (
                      <li key={item.media_id} className="break-all">
                        {item.content?.news_item?.[0]?.title ?? "无标题草稿"} · {item.media_id}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
          </div>
        </div>

        <fieldset className="wb-list-surface space-y-2 text-sm" disabled={reconciling}>
          <legend className="font-semibold">核对方式</legend>
          <label className="flex items-start gap-2">
            <input
              className="mt-1"
              type="radio"
              name="reconcileMode"
              checked={mode === "link_verified_draft"}
              onChange={() => onModeChange("link_verified_draft")}
            />
            <span>已在公众号草稿箱找到对应草稿，关联其 media_id。</span>
          </label>
          {mode === "link_verified_draft" && (
            <StudioField label="核实后的微信草稿 media_id">
              <input
                className="studio-control"
                value={draftIdInput}
                onChange={(e) => onDraftIdInputChange(e.target.value)}
              />
            </StudioField>
          )}
          <label className="flex items-start gap-2">
            <input
              className="mt-1"
              type="radio"
              name="reconcileMode"
              checked={mode === "acknowledge_risk_allow_new"}
              onChange={() => onModeChange("acknowledge_risk_allow_new")}
            />
            <span>未找到对应草稿，保留原操作为未知，允许另建。</span>
          </label>
          {mode === "acknowledge_risk_allow_new" && (
            <label className="studio-note" data-tone="warn">
              <input
                className="mt-1"
                type="checkbox"
                checked={riskChecked}
                onChange={(e) => onRiskCheckedChange(e.target.checked)}
              />
              <span>我已核对原公众号后台，知晓未找到不等于未创建，自愿承担重复建稿风险。</span>
            </label>
          )}
          <StudioField label="人工核对说明" help="必填；时间与结果会留在本机记录中。">
            <textarea
              className="studio-control"
              rows={2}
              value={noteInput}
              onChange={(e) => onNoteInputChange(e.target.value)}
            />
          </StudioField>
        </fieldset>

        {dialogError && (
          <p className="studio-note" data-tone="danger" role="alert">
            {dialogError}
          </p>
        )}
      </div>

      <div className="studio-dialog-footer">
        <button type="button" className="studio-button" disabled={reconciling} onClick={onDismiss}>
          取消
        </button>
        <button
          type="button"
          className="studio-button studio-button-primary"
          disabled={
            reconciling ||
            !noteInput.trim() ||
            (mode === "link_verified_draft" ? !draftIdInput.trim() : !riskChecked)
          }
          onClick={onSubmit}
        >
          {reconciling ? "提交中…" : "保存人工核对记录"}
        </button>
      </div>
    </StudioDialog>
  );
}
