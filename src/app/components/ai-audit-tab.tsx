"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Crosshair,
  Loader2,
  ShieldCheck,
  Sparkles,
  Square,
} from "lucide-react";
import { apiJson } from "@/lib/client-api";
import { runLocalComplianceAudit } from "@/lib/compliance-check";
import type {
  AiProviderPublic,
  ComplianceIssue,
  ComplianceIssueCategory,
  LocalDraft,
} from "@/lib/types";

const CATEGORY_LABEL: Record<ComplianceIssueCategory, string> = {
  wechat_policy: "微信规范",
  ad_law: "广告法风险",
  ai_cliche: "AI 腔",
  structure: "可读性结构",
  logic_fact: "逻辑与事实",
};

const SEVERITY_META: Record<
  ComplianceIssue["severity"],
  { label: string; tone: "danger" | "warn" | undefined }
> = {
  high: { label: "高风险", tone: "danger" },
  medium: { label: "建议优化", tone: "warn" },
  info: { label: "轻度提示", tone: undefined },
};

/** One source for the tab count, the rule list, and the no-model tools. */
export function useLocalArticleIssues({ title, digest, activeMode, markdown }: LocalDraft) {
  const body = activeMode === "html" ? "" : markdown;
  return useMemo(() => runLocalComplianceAudit({ title, digest, markdown: body }), [title, digest, body]);
}

type LocalAuditProps = {
  activeDraft: LocalDraft;
  onJumpToMarkdownLine: (line: number, column: number, length: number) => void;
};

export function LocalArticleAudit(props: LocalAuditProps) {
  const localIssues = useLocalArticleIssues(props.activeDraft);
  return <LocalIssueList {...props} localIssues={localIssues} />;
}

function LocalIssueList({ activeDraft, localIssues, onJumpToMarkdownLine }: LocalAuditProps & {
  localIssues: ComplianceIssue[];
}) {
  const [limit, setLimit] = useState(12);
  const isHtml = activeDraft.activeMode === "html";

  const counts = useMemo(() => {
    let high = 0;
    let optimize = 0;
    let aiCliche = 0;
    for (const item of localIssues) {
      if (item.severity === "high") high += 1;
      else optimize += 1;
      if (item.category === "ai_cliche") aiCliche += 1;
    }
    return { high, optimize, aiCliche };
  }, [localIssues]);

  return (
    <div className="wb-list-surface space-y-2.5" data-testid="local-article-audit">
      <div className="flex items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-xs font-bold">
          <ShieldCheck size={14} aria-hidden="true" />
          本地即时体检
        </h3>
        <span className="studio-badge" data-tone={localIssues.length === 0 ? "success" : undefined}>
          共 {localIssues.length} 项
        </span>
      </div>

      <p className="studio-muted text-xs">
        {isHtml ? "HTML 精修模式只检查标题和摘要。正文的公众号兼容问题请在源码上方查看。"
          : "在本机检查标题、摘要和正文，不上传内容，不自动改稿。"}
      </p>
      <div className="grid grid-cols-3 gap-1.5 text-center" data-testid="ai-audit-summary">
        <div className="ai-audit-stat">
          <strong className={counts.high > 0 ? "text-red-700" : "text-slate-700"}>
            {counts.high}
          </strong>
          <span>高风险</span>
        </div>
        <div className="ai-audit-stat">
          <strong className={counts.optimize > 0 ? "text-amber-700" : "text-slate-700"}>
            {counts.optimize}
          </strong>
          <span>建议优化</span>
        </div>
        <div className="ai-audit-stat">
          <strong className={counts.aiCliche > 0 ? "text-emerald-700" : "text-slate-700"}>
            {counts.aiCliche}
          </strong>
          <span>AI 腔</span>
        </div>
      </div>

      {localIssues.length === 0 ? (
        <div className="studio-note" data-tone="success">
          <CheckCircle2 size={15} aria-hidden="true" />
          <span className="text-xs">
            {isHtml ? "标题和摘要未命中本地规则。" : "未命中本地规则。请自行核对事实及引用。"}
          </span>
        </div>
      ) : (
        <div className="space-y-2">
          {localIssues.slice(0, limit).map((issue) => {
            const sev = SEVERITY_META[issue.severity];
            return (
              <div
                key={issue.id}
                className="ai-audit-card"
                data-testid="ai-audit-local-issue"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="studio-badge" data-tone={sev.tone}>
                      {sev.label}
                    </span>
                    <span className="studio-badge">{CATEGORY_LABEL[issue.category]}</span>
                  </div>
                  {issue.line > 0 && (
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      data-testid="ai-audit-jump-btn"
                      onClick={() =>
                        onJumpToMarkdownLine(
                          issue.line,
                          issue.column || 1,
                          Math.max(1, issue.length || 1)
                        )
                      }
                    >
                      <Crosshair size={12} aria-hidden="true" /> 定位到第 {issue.line} 行
                    </button>
                  )}
                </div>
                <p className="text-xs font-medium text-slate-800 break-words">{issue.message}</p>
                {issue.matchedText && (
                  <code className="ai-audit-excerpt">{issue.matchedText}</code>
                )}
                <p className="text-[11px] studio-muted break-words">{issue.suggestion}</p>
              </div>
            );
          })}
          {limit < localIssues.length && (
            <button type="button" className="studio-button studio-button-small" onClick={() => setLimit(limit + 12)}>
              显示更多（剩余 {localIssues.length - limit} 项）
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function AiAuditTab({
  activeDraft,
  localIssues,
  dirty,
  selectedProvider,
  selectedPersonaId,
  onEnsureSavedForAi,
  onJumpToMarkdownLine,
  onStatusBanner,
}: {
  activeDraft: LocalDraft;
  localIssues: ComplianceIssue[];
  dirty: boolean;
  selectedProvider?: AiProviderPublic;
  selectedPersonaId: string;
  onEnsureSavedForAi: () => Promise<LocalDraft | null>;
  onJumpToMarkdownLine: (line: number, column: number, length: number) => void;
  onStatusBanner: (banner: { type: "info" | "success" | "error"; text: string }) => void;
}) {
  const [runningAi, setRunningAi] = useState(false);
  const [aiError, setAiError] = useState("");
  const [aiResult, setAiResult] = useState<{
    summary: string;
    aiIssues: ComplianceIssue[];
    providerName: string;
    modelId: string;
  } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const auditDraftId = useRef<string | null>(activeDraft.id);

  useEffect(() => {
    auditDraftId.current = activeDraft.id;
    setRunningAi(false);
    setAiError("");
    setAiResult(null);
    return () => {
      auditDraftId.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [activeDraft.id]);

  async function handleRunAiDeepAudit() {
    if (runningAi || !selectedProvider?.hasApiKey) return;
    const draft = dirty ? await onEnsureSavedForAi() : activeDraft;
    if (!draft || auditDraftId.current !== draft.id || abortRef.current) return;

    setRunningAi(true);
    setAiError("");
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await apiJson<{
        aiIssues?: ComplianceIssue[];
        summary?: string;
        providerName?: string;
        modelId?: string;
        error?: string;
      }>("/api/ai/audit", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({
          draftId: draft.id,
          providerId: selectedProvider.id,
          personaId: selectedPersonaId || undefined,
        }),
      });
      if (abortRef.current !== controller) return;
      if (!res.ok) {
        setAiError(res.data.error ?? "AI 语义深审失败。");
        return;
      }
      setAiResult({
        summary: res.data.summary ?? "已完成 AI 语义深审。",
        aiIssues: res.data.aiIssues ?? [],
        providerName: res.data.providerName ?? selectedProvider.name,
        modelId: res.data.modelId ?? selectedProvider.modelId,
      });
      onStatusBanner({
        type: "info",
        text: `AI 语义深审完成，共返回 ${(res.data.aiIssues ?? []).length} 条深度建议。`,
      });
    } catch (e) {
      if (abortRef.current !== controller) return;
      if ((e as Error).name === "AbortError") {
        setAiError("已取消本次 AI 语义深审。");
      } else {
        setAiError((e as Error).message || "AI 语义深审失败。");
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setRunningAi(false);
      }
    }
  }

  return (
    <div className="space-y-3" data-testid="ai-audit-tab">
      <LocalIssueList key={activeDraft.id} activeDraft={activeDraft} localIssues={localIssues} onJumpToMarkdownLine={onJumpToMarkdownLine} />

      {/* Stage 2: Optional manual AI deep semantic review */}
      <div className="wb-list-surface space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="inline-flex items-center gap-1.5 text-xs font-bold">
            <Sparkles size={14} aria-hidden="true" />
            AI 语义深审（按需触发）
          </h3>
        </div>
        <p className="text-[11px] studio-muted">
          仅在你主动点击时，将当前标题、摘要与前 6000 字正文发给所选模型进行语境级事实、逻辑与合规审查，可能产生 API 费用。
        </p>

        <div className="flex gap-2">
          {!runningAi ? (
            <button
              type="button"
              data-testid="ai-audit-deep-btn"
              className="studio-button studio-button-primary studio-button-small flex-1"
              disabled={!selectedProvider?.hasApiKey}
              onClick={() => void handleRunAiDeepAudit()}
            >
              <Sparkles size={13} aria-hidden="true" /> 运行 AI 语义深审
            </button>
          ) : (
            <button
              type="button"
              className="studio-button studio-button-danger studio-button-small flex-1"
              onClick={() => abortRef.current?.abort()}
            >
              <Square size={12} aria-hidden="true" /> 取消深审
            </button>
          )}
        </div>

        {runningAi && (
          <p className="studio-note text-xs" role="status">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            正在调用 {selectedProvider?.name} 做语义深审…
          </p>
        )}

        {aiError && (
          <div className="studio-note" data-tone="danger" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span className="text-xs">{aiError}</span>
          </div>
        )}

        {aiResult && (
          <div className="space-y-2" data-testid="ai-audit-deep-result">
            <div className="studio-note" data-tone="info">
              <div className="text-xs space-y-0.5">
                <strong>
                  {aiResult.providerName}（{aiResult.modelId}）评审摘要
                </strong>
                <p>{aiResult.summary}</p>
              </div>
            </div>
            {aiResult.aiIssues.length === 0 ? (
              <p className="text-xs studio-muted">AI 语义深审未发现额外风险项。</p>
            ) : (
              aiResult.aiIssues.map((issue) => {
                const sev = SEVERITY_META[issue.severity];
                return (
                  <div
                    key={issue.id}
                    className="ai-audit-card"
                    data-testid="ai-audit-ai-issue"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="studio-badge" data-tone={sev.tone}>
                          {sev.label}
                        </span>
                        <span className="studio-badge">{CATEGORY_LABEL[issue.category]}</span>
                        <span className="studio-badge">AI 深审</span>
                      </div>
                      {issue.line > 0 && (
                        <button
                          type="button"
                          className="studio-button studio-button-small"
                          onClick={() =>
                            onJumpToMarkdownLine(
                              issue.line,
                              issue.column || 1,
                              Math.max(1, issue.length || 1)
                            )
                          }
                        >
                          <Crosshair size={12} aria-hidden="true" /> 定位到第 {issue.line} 行
                        </button>
                      )}
                    </div>
                    <p className="text-xs font-medium text-slate-800 break-words">
                      {issue.message}
                    </p>
                    {issue.matchedText && (
                      <code className="ai-audit-excerpt">{issue.matchedText}</code>
                    )}
                    <p className="text-[11px] studio-muted break-words">{issue.suggestion}</p>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </div>
  );
}
