"use client";

import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Crop,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  RotateCcw,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { EmptyState, StudioField } from "../workbench-ui";
import { apiJson } from "@/lib/client-api";
import { getAiTaskAvailability, isMarkdownAiTask } from "@/lib/ai-presets";
import { transformCoverTo235 } from "@/lib/cover-image-client";
import type {
  AiCandidateRecord,
  AiProviderPublic,
  AiTaskType,
  LocalDraft,
} from "@/lib/types";

const TASK_LABELS: Record<AiTaskType, { label: string; scope: string; isImage: boolean }> = {
  polish: {
    label: "润色正文（去 AI 味）",
    scope: "当前稿件标题与 Markdown 正文",
    isImage: false,
  },
  title_digest: {
    label: "5 个备选标题与摘要",
    scope: "当前稿件标题与前 6000 字正文",
    isImage: false,
  },
  layout_html: {
    label: "自然语言改排版（HTML）",
    scope: "当前稿件渲染后的 HTML 与你的排版指令",
    isImage: false,
  },
  generate_cover: {
    label: "生成 2.35:1 封面图",
    scope: "你填写的封面画面描述（或文章标题）",
    isImage: true,
  },
  generate_inline_image: {
    label: "生成正文段落插图",
    scope: "选中段落的摘要与你填写的配图描述",
    isImage: true,
  },
};

function splitParagraphPreviews(markdown: string): Array<{ index: number; excerpt: string }> {
  return (markdown || "")
    .replace(/\r\n/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .map((block, index) => ({
      index,
      excerpt: block.replace(/\s+/g, " ").slice(0, 44),
    }));
}

export function buildIsolatedSnippetSrcDoc(html: string): string {
  const localOrigin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3000";
  const safeHtml = html
    .replace(/src="asset:\/\/([a-zA-Z0-9_-]+)"/g, 'src="/api/assets/$1"')
    .replace(
      /<img\b[^>]*\bsrc=["']https?:\/\/[^"']+["'][^>]*>/gi,
      '<p style="padding:8px;border:1px dashed #64748b;font-size:12px;">【外链图片已在预览中隔离】</p>'
    );
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src ${localOrigin} data:; script-src 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; font-src 'none';`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>body{margin:0;padding:12px;background:#fff;}</style></head><body>${safeHtml}</body></html>`;
}

export function AiCopilotPane({
  activeDraft,
  dirty,
  aiProviders,
  onApplyCandidate,
  onStatusBanner,
  onSettingsNavigate,
}: {
  activeDraft: LocalDraft;
  dirty: boolean;
  aiProviders: AiProviderPublic[];
  onApplyCandidate: (candidate: AiCandidateRecord, payload: Record<string, unknown>) => Promise<boolean>;
  onStatusBanner: (banner: { type: "info" | "success" | "error"; text: string }) => void;
  onSettingsNavigate: (event: { preventDefault: () => void }) => void;
}) {
  const [taskType, setTaskType] = useState<AiTaskType>("polish");
  const [selectedProviderId, setSelectedProviderId] = useState(
    () => aiProviders.find((provider) => provider.hasApiKey && getAiTaskAvailability(provider, "polish") === "assigned")?.id ?? ""
  );
  const [instruction, setInstruction] = useState("");
  const [paragraphIndex, setParagraphIndex] = useState(0);
  const [requestedSize, setRequestedSize] = useState("");
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [candidate, setCandidate] = useState<AiCandidateRecord | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const eligibleProviders = aiProviders.filter((p) => getAiTaskAvailability(p, taskType) !== "incompatible");
  const selectedProvider = eligibleProviders.find((p) => p.id === selectedProviderId);

  const paragraphs = useMemo(
    () => splitParagraphPreviews(activeDraft.markdown),
    [activeDraft.markdown]
  );

  const taskMeta = TASK_LABELS[taskType];
  const wrongMode = activeDraft.activeMode === "html" && isMarkdownAiTask(taskType);

  // R05 Client-side stale/unsaved check (backed by server-side enforcement in /api/ai/apply)
  const staleReason = useMemo(() => {
    if (!candidate) return "";
    if (dirty) {
      return "当前草稿存在未保存改动，请先保存或放弃未保存修改后再决定是否应用（禁止自动覆盖）。";
    }
    if (candidate.draftId !== activeDraft.id) {
      return "当前已切换到另一篇稿件，该候选绑定的是原稿件，不能直接应用。";
    }
    if (candidate.baseRevision !== activeDraft.revision) {
      return `基线版本已变化（候选基于 v${candidate.baseRevision}，当前已为 v${activeDraft.revision}），禁止自动覆盖；候选已保留供对比，请手工合并或重新生成。`;
    }
    if (
      isMarkdownAiTask(candidate.taskType) &&
      activeDraft.activeMode !== "markdown"
    ) {
      return "当前已切换为 HTML 精修模式，Markdown 候选不能直接应用。";
    }
    return "";
  }, [candidate, dirty, activeDraft.id, activeDraft.revision, activeDraft.activeMode]);

  async function handleRunTask() {
    if (!selectedProvider?.hasApiKey || running || applying || wrongMode) return;
    if (dirty) {
      setErrorMsg("请先保存当前未保存修改，再基于已保存版本发起 AI 请求。");
      return;
    }
    setErrorMsg("");
    setRunning(true);
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await apiJson<{ candidate?: AiCandidateRecord; error?: string }>("/api/ai", {
        method: "POST",
        signal: controller.signal,
        body: JSON.stringify({
          draftId: activeDraft.id,
          expectedRevision: activeDraft.revision,
          providerId: selectedProvider.id,
          taskType,
          instruction: instruction.trim() || undefined,
          paragraphIndex: taskType === "generate_inline_image" ? paragraphIndex : undefined,
          requestedSize: taskMeta.isImage && requestedSize.trim() ? requestedSize.trim() : undefined,
        }),
      });
      if (!res.ok || !res.data.candidate) {
        setErrorMsg(res.data.error ?? "AI 任务失败，原文未作任何改动。");
        return;
      }
      setCandidate(res.data.candidate);
      onStatusBanner({
        type: "info",
        text: `已生成 AI 候选（基线 v${res.data.candidate.baseRevision}），请预览确认后再决定是否应用。`,
      });
    } catch (e) {
      if ((e as Error).name === "AbortError") {
        setErrorMsg("已取消本次 AI 请求，原文未作任何改动。");
      } else {
        setErrorMsg((e as Error).message || "AI 请求中断，原文未作任何改动。");
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  }

  function handleCancelRun() {
    abortRef.current?.abort();
  }

  async function handleApplyCandidate(overridePayload: Record<string, unknown>) {
    if (!candidate || applying || staleReason) return;
    setApplying(true);
    setErrorMsg("");
    try {
      const applied = await onApplyCandidate(candidate, overridePayload);
      if (applied && candidate.taskType !== "title_digest") {
        setCandidate(null);
      }
    } catch (error) {
      setErrorMsg((error as Error).message || "无法确认应用结果，当前正文仍保留。");
    } finally {
      setApplying(false);
    }
  }

  async function handleApplyAdjustedCover(mode: "crop" | "pad") {
    if (!candidate?.assetId || applying || staleReason) return;
    setApplying(true);
    setErrorMsg("");
    try {
      const adjustedAssetId = await transformCoverTo235(
        candidate.assetId,
        mode,
        candidate.draftId
      );
      setApplying(false);
      await handleApplyCandidate({ assetId: adjustedAssetId });
    } catch (e) {
      setApplying(false);
      setErrorMsg((e as Error).message || "调整 2.35:1 封面比例失败。");
    }
  }

  if (!aiProviders.length) {
    return (
      <div className="wb-panel-scroll">
        <EmptyState icon={Sparkles} title="尚未配置 AI Provider">
          <p className="mb-2">
            配置 DeepSeek / Gemini / OpenAI 等兼容服务后，可按需触发润色、标题摘要、排版建议与配图。
          </p>
          <Link className="studio-button" href="/settings" onNavigate={onSettingsNavigate}>
            前往连接设置添加模型
          </Link>
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="wb-panel-scroll space-y-3" data-testid="ai-copilot-pane">
      {/* Explicit external data & cost disclosure (Section 9 & 10.1) */}
      <div className="studio-note" data-tone="warn">
        <AlertTriangle size={16} aria-hidden="true" />
        <div className="text-xs">
          <strong>外部模型数据与费用提示</strong>
          <p className="mt-0.5">
            仅在你主动点击执行时，将「{taskMeta.scope}」发送至所选 Provider（
            {selectedProvider?.name} · {selectedProvider?.modelId || "未填模型"}），可能产生 API
            调用费用；不自动发送全库资料或凭据，随时可取消。
          </p>
        </div>
      </div>

      {/* Task & Provider Controls */}
      <div className="wb-list-surface space-y-2.5">
        <StudioField label="AI 任务">
          <select
            className="studio-control"
            aria-label="选择 AI 任务"
            value={taskType}
            disabled={running || applying}
            onChange={(e) => {
              const nextTask = e.target.value as AiTaskType;
              if (!selectedProvider || getAiTaskAvailability(selectedProvider, nextTask) === "incompatible") {
                setSelectedProviderId("");
              }
              setTaskType(nextTask);
            }}
          >
            {(Object.keys(TASK_LABELS) as AiTaskType[]).map((key) => (
              <option key={key} value={key}>
                {TASK_LABELS[key].label}
              </option>
            ))}
          </select>
        </StudioField>

        <StudioField label="执行模型（按任务自选 Provider）">
          <select
            className="studio-control"
            aria-label="选择 AI Provider"
            value={selectedProvider?.id ?? ""}
            disabled={running || applying}
            onChange={(e) => setSelectedProviderId(e.target.value)}
          >
            <option value="">请选择当前任务的模型</option>
            {eligibleProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}（{p.modelId || "未填模型"} · {p.hasApiKey ? "有密钥" : "缺密钥"}{getAiTaskAvailability(p, taskType) === "legacy_unassigned" ? " · 旧配置，需手选" : ""}）
              </option>
            ))}
          </select>
        </StudioField>
        {!eligibleProviders.some((provider) => provider.hasApiKey) && (
          <p className="studio-muted text-xs" role="status">
            没有已配置密钥且适用于此任务的模型。<Link href="/settings" onNavigate={onSettingsNavigate}>前往连接设置分配任务</Link>
          </p>
        )}

        {taskType === "generate_inline_image" && (
          <StudioField label="锚定插入段落（绑定当前版本段落哈希）">
            <select
              className="studio-control"
              aria-label="选择插入段落"
              value={paragraphIndex}
              disabled={running || !paragraphs.length}
              onChange={(e) => setParagraphIndex(Number(e.target.value))}
            >
              {paragraphs.map((p) => (
                <option key={p.index} value={p.index}>
                  第 {p.index + 1} 段：{p.excerpt}
                </option>
              ))}
            </select>
          </StudioField>
        )}

        <StudioField
          label={taskMeta.isImage ? "画面描述提示词（可选）" : "风格 / 修改指令（可选）"}
        >
          <textarea
            className="studio-control"
            rows={2}
            disabled={running}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder={
              taskMeta.isImage
                ? "例：极简编辑部扁平插画风格，柔和绿白配色，无文字"
                : "例：口语化去 AI 味 / 把第二段重点做成引用卡片"
            }
          />
        </StudioField>

        {taskMeta.isImage && (
          <StudioField
            label="请求尺寸（可选，依账号与模型支持）"
            help="封面目标比例 2.35:1；若模型不支持，生成后可居中裁剪或留白适配。"
          >
            <input
              className="studio-control"
              disabled={running}
              value={requestedSize}
              onChange={(e) => setRequestedSize(e.target.value)}
              placeholder="留空用模型默认，或填如 1536x1024"
            />
          </StudioField>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          {!running ? (
            <button
              type="button"
              className="studio-button studio-button-primary flex-1"
              disabled={!selectedProvider?.hasApiKey || dirty || applying || wrongMode}
              onClick={() => void handleRunTask()}
            >
              <Sparkles size={15} aria-hidden="true" />
              生成候选（基线 v{activeDraft.revision}）
            </button>
          ) : (
            <button
              type="button"
              className="studio-button studio-button-danger flex-1"
              onClick={handleCancelRun}
            >
              <Square size={14} aria-hidden="true" />
              取消本次 AI 请求
            </button>
          )}
        </div>
        {dirty && (
          <p className="studio-muted text-xs">当前有未保存修改，请先保存后再发起 AI 任务。</p>
        )}
        {wrongMode && <p className="studio-muted text-xs">此任务仅用于 Markdown；请切换为 Markdown，或选择 HTML 排版、标题摘要、封面。</p>}
      </div>

      {running && (
        <p className="studio-note" role="status">
          <Loader2 size={15} className="animate-spin" /> 正在请求 {selectedProvider?.name}，可随时点击取消…
        </p>
      )}

      {errorMsg && (
        <div className="studio-note" data-tone="danger" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Candidate Preview & Explicit Apply / Discard */}
      {candidate && (
        <div className="wb-list-surface space-y-2.5" data-testid="ai-candidate-card">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3>AI 候选结果（预览后决定）</h3>
              <p className="studio-muted text-xs">
                基线 v{candidate.baseRevision} · {candidate.providerName} ({candidate.modelId})
              </p>
            </div>
            <button
              type="button"
              className="studio-button studio-icon-button studio-button-small"
              aria-label="放弃 AI 候选"
              onClick={() => setCandidate(null)}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>

          {staleReason && (
            <div className="studio-note" data-tone="warn" role="alert" data-testid="ai-stale-alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <div className="text-xs space-y-1.5">
                <p>{staleReason}</p>
                <button
                  type="button"
                  className="studio-button studio-button-small"
                  disabled={running || dirty || wrongMode || !selectedProvider?.hasApiKey}
                  onClick={() => void handleRunTask()}
                >
                  <RotateCcw size={13} aria-hidden="true" /> 基于当前新版本重新生成
                </button>
              </div>
            </div>
          )}

          {candidate.taskType === "polish" && candidate.polishedMarkdown && (
            <div className="space-y-2">
              <div className="text-xs studio-muted">
                原文 {activeDraft.markdown.length} 字 → 候选 {candidate.polishedMarkdown.length} 字
              </div>
              <textarea
                readOnly
                aria-label="AI 润色候选预览"
                className="studio-control font-mono text-xs"
                rows={7}
                value={candidate.polishedMarkdown}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="studio-button studio-button-primary studio-button-small"
                  disabled={Boolean(staleReason) || applying}
                  onClick={() =>
                    void handleApplyCandidate({ polishedMarkdown: candidate.polishedMarkdown })
                  }
                >
                  <CheckCircle2 size={14} aria-hidden="true" /> 应用到 Markdown 正文
                </button>
                <button
                  type="button"
                  className="studio-button studio-button-small"
                  onClick={() => setCandidate(null)}
                >
                  放弃
                </button>
              </div>
            </div>
          )}

          {candidate.taskType === "title_digest" && (
            <div className="space-y-2 text-xs">
              <div className="font-semibold">备选标题（微信上限 64 字）</div>
              {(candidate.titles ?? []).map((t, i) => (
                <div key={i} className="wb-operation-card flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium break-words">{t.text}</div>
                    <span
                      className="studio-badge mt-1"
                      data-tone={t.withinLimit ? "success" : "danger"}
                    >
                      {t.length} / 64 字{t.withinLimit ? "" : "（超长，不自动截断）"}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="studio-button studio-button-small shrink-0"
                    disabled={Boolean(staleReason) || applying || !t.withinLimit}
                    onClick={() => void handleApplyCandidate({ title: t.text })}
                  >
                    选用
                  </button>
                </div>
              ))}

              {candidate.digest && (
                <div className="wb-operation-card space-y-1.5">
                  <div className="font-semibold">备选摘要（微信上限 120 字）</div>
                  <p className="break-words">{candidate.digest.text}</p>
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="studio-badge"
                      data-tone={candidate.digest.withinLimit ? "success" : "danger"}
                    >
                      {candidate.digest.length} / 120 字
                    </span>
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      disabled={Boolean(staleReason) || applying || !candidate.digest.withinLimit}
                      onClick={() => void handleApplyCandidate({ digest: candidate.digest?.text })}
                    >
                      应用摘要
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {candidate.taskType === "layout_html" && candidate.suggestedHtml && (
            <div className="space-y-2">
              <p className="text-xs studio-muted">{candidate.summaryNote}</p>
              {activeDraft.htmlRefined !== null && (
                <p className="studio-note text-xs" data-tone="warn">确认应用会替换现有 HTML 精修稿，原 Markdown 不变。</p>
              )}
              <iframe
                title="AI HTML 排版候选隔离预览"
                sandbox=""
                srcDoc={buildIsolatedSnippetSrcDoc(candidate.suggestedHtml)}
                className="w-full h-56 rounded border border-slate-300 bg-white"
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="studio-button studio-button-primary studio-button-small"
                  disabled={Boolean(staleReason) || applying}
                  onClick={() =>
                    void handleApplyCandidate({
                      suggestedHtml: candidate.suggestedHtml,
                      replaceExistingHtml: activeDraft.htmlRefined !== null,
                    })
                  }
                >
                  <CheckCircle2 size={14} aria-hidden="true" /> {activeDraft.htmlRefined === null ? "应用为 HTML 精修稿" : "确认替换 HTML 精修稿"}
                </button>
                <button
                  type="button"
                  className="studio-button studio-button-small"
                  onClick={() => setCandidate(null)}
                >
                  放弃
                </button>
              </div>
            </div>
          )}

          {candidate.taskType === "generate_cover" && candidate.assetId && (
            <div className="space-y-2 text-xs">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/assets/${encodeURIComponent(candidate.assetId)}`}
                alt="AI 生成封面候选"
                className="w-full rounded border border-slate-200 bg-slate-50"
              />
              <div className="flex flex-wrap gap-1.5 items-center">
                <span className="studio-badge">
                  <ImageIcon size={12} aria-hidden="true" /> {candidate.width ?? "?"}×
                  {candidate.height ?? "?"}（{candidate.aspectRatio ?? "?"}:1）
                </span>
                <span
                  className="studio-badge"
                  data-tone={candidate.aspectMatch === "exact" ? "success" : "warn"}
                >
                  {candidate.aspectMatch === "exact"
                    ? "符合 2.35:1 封面比例"
                    : "非 2.35:1 原生比例"}
                </span>
              </div>
              {candidate.aspectGuidance && (
                <p className="studio-note" data-tone="warn">
                  {candidate.aspectGuidance}
                </p>
              )}
              <div className="flex flex-wrap gap-1.5">
                {candidate.aspectMatch !== "exact" && (
                  <>
                    <button
                      type="button"
                      className="studio-button studio-button-primary studio-button-small"
                      disabled={Boolean(staleReason) || applying}
                      onClick={() => void handleApplyAdjustedCover("crop")}
                    >
                      <Crop size={13} aria-hidden="true" /> 居中裁剪 2.35:1 并设为封面
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      disabled={Boolean(staleReason) || applying}
                      onClick={() => void handleApplyAdjustedCover("pad")}
                    >
                      <Maximize2 size={13} aria-hidden="true" /> 留白适配 2.35:1 并设为封面
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="studio-button studio-button-small"
                  disabled={Boolean(staleReason) || applying}
                  onClick={() => void handleApplyCandidate({ assetId: candidate.assetId })}
                >
                  按原图设为封面
                </button>
                <button
                  type="button"
                  className="studio-button studio-button-small"
                  onClick={() => setCandidate(null)}
                >
                  放弃
                </button>
              </div>
            </div>
          )}

          {candidate.taskType === "generate_inline_image" && candidate.assetId && (
            <div className="space-y-2 text-xs">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/api/assets/${encodeURIComponent(candidate.assetId)}`}
                alt="AI 生成段落插图候选"
                className="w-full rounded border border-slate-200 bg-slate-50"
              />
              {candidate.paragraphAnchor && (
                <p className="studio-muted">
                  锚定位置：第 {candidate.paragraphAnchor.index + 1} 段下方（
                  {candidate.paragraphAnchor.excerpt}）
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="studio-button studio-button-primary studio-button-small"
                  disabled={Boolean(staleReason) || applying}
                  onClick={() =>
                    void handleApplyCandidate({
                      assetId: candidate.assetId,
                      paragraphAnchor: candidate.paragraphAnchor,
                    })
                  }
                >
                  <CheckCircle2 size={14} aria-hidden="true" /> 插入锚定段落下方
                </button>
                <button
                  type="button"
                  className="studio-button studio-button-small"
                  onClick={() => setCandidate(null)}
                >
                  放弃
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
