"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpToLine,
  CheckCircle2,
  Crop,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  MessageSquare,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Wand2,
  X,
} from "lucide-react";
import { EmptyState, StudioField } from "../workbench-ui";
import { AiAuditTab } from "./ai-audit-tab";
import { AiChatTab } from "./ai-chat-tab";
import { AiPersonaDialog } from "./ai-persona-dialog";
import type { PendingQuickRewrite } from "./editor-tool-drawer";
import type { MarkdownSelectionSnapshot } from "./markdown-editor-surface";
import { apiJson, apiSseStream } from "@/lib/client-api";
import { getAiTaskAvailability, isMarkdownAiTask } from "@/lib/ai-presets";
import { runLocalComplianceAudit } from "@/lib/compliance-check";
import { transformCoverTo235 } from "@/lib/cover-image-client";
import type {
  AiCandidateRecord,
  AiPersonaRecord,
  AiProviderPublic,
  AiTaskType,
  LocalDraft,
} from "@/lib/types";

type CopilotSubTab = "quick" | "chat" | "audit";

const TASK_LABELS: Record<AiTaskType, { label: string; scope: string; isImage: boolean }> = {
  selection_rewrite: {
    label: "划词改写（仅替换选中段）",
    scope: "当前选中的正文片段及前后少量上下文",
    isImage: false,
  },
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

function findAssignedProviderId(providers: AiProviderPublic[], task: AiTaskType): string {
  return (
    providers.find(
      (provider) => provider.hasApiKey && getAiTaskAvailability(provider, task) === "assigned"
    )?.id ?? ""
  );
}

export function AiCopilotPane({
  activeDraft,
  dirty,
  aiProviders,
  markdownSelection,
  pendingQuickRewrite,
  onClearPendingQuickRewrite,
  onEnsureSavedForAi,
  onInsertAtCaret,
  onInsertPersonaSnippet,
  onJumpToMarkdownLine,
  onApplyCandidate,
  onStatusBanner,
  onSettingsNavigate,
}: {
  activeDraft: LocalDraft;
  dirty: boolean;
  aiProviders: AiProviderPublic[];
  markdownSelection: MarkdownSelectionSnapshot | null;
  pendingQuickRewrite: PendingQuickRewrite | null;
  onClearPendingQuickRewrite: () => void;
  onEnsureSavedForAi: () => Promise<LocalDraft | null>;
  onInsertAtCaret: (text: string) => boolean;
  onInsertPersonaSnippet: (position: "start" | "end", snippet: string) => void;
  onJumpToMarkdownLine: (line: number, column: number, length: number) => void;
  onApplyCandidate: (candidate: AiCandidateRecord, payload: Record<string, unknown>) => Promise<boolean>;
  onStatusBanner: (banner: { type: "info" | "success" | "error"; text: string }) => void;
  onSettingsNavigate: (event: { preventDefault: () => void }) => void;
}) {
  const [subTab, setSubTab] = useState<CopilotSubTab>("quick");
  const [taskType, setTaskType] = useState<AiTaskType>("polish");
  const [selectedProviderId, setSelectedProviderId] = useState(() =>
    findAssignedProviderId(aiProviders, "polish")
  );
  const [instruction, setInstruction] = useState("");
  const [paragraphIndex, setParagraphIndex] = useState(0);
  const [requestedSize, setRequestedSize] = useState("");
  const [lockedSelection, setLockedSelection] = useState<MarkdownSelectionSnapshot | null>(null);
  const [candidateOriginalSelection, setCandidateOriginalSelection] = useState<string>("");
  const [running, setRunning] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [applying, setApplying] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [candidate, setCandidate] = useState<AiCandidateRecord | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Personas
  const [personas, setPersonas] = useState<AiPersonaRecord[]>([]);
  const [selectedPersonaId, setSelectedPersonaId] = useState("");
  const [personaDialogOpen, setPersonaDialogOpen] = useState(false);

  useEffect(() => {
    let active = true;
    void apiJson<{ personas?: AiPersonaRecord[] }>("/api/ai/personas")
      .then((res) => {
        if (!active || !res.ok || !res.data.personas) return;
        setPersonas(res.data.personas);
        const defaultCustom = res.data.personas.find((p) => !p.builtin && p.isDefault);
        if (defaultCustom) {
          setSelectedPersonaId((prev) => prev || defaultCustom.id);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Keep live selection synced into lockedSelection when user selects text in editor
  useEffect(() => {
    if (markdownSelection) {
      setLockedSelection(markdownSelection);
    }
  }, [markdownSelection]);

  // Clear stale locked selection when switching draft & abort on unmount
  useEffect(() => {
    setLockedSelection(null);
    setStreamingText("");
    setErrorMsg("");
  }, [activeDraft.id]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const effectiveProviderTask: AiTaskType = subTab === "quick" ? taskType : "polish";

  const eligibleProviders = useMemo(
    () => aiProviders.filter((p) => getAiTaskAvailability(p, effectiveProviderTask) !== "incompatible"),
    [aiProviders, effectiveProviderTask]
  );
  const selectedProvider = eligibleProviders.find((p) => p.id === selectedProviderId);

  // Auto-select an assigned provider when none of the currently eligible providers is selected
  useEffect(() => {
    if (selectedProvider) return;
    const assigned = findAssignedProviderId(aiProviders, effectiveProviderTask);
    if (assigned) setSelectedProviderId(assigned);
  }, [aiProviders, effectiveProviderTask, selectedProvider]);
  const selectedPersona = personas.find((p) => p.id === selectedPersonaId) ?? null;

  const paragraphs = useMemo(
    () => splitParagraphPreviews(activeDraft.markdown),
    [activeDraft.markdown]
  );

  const localAuditCount = useMemo(
    () =>
      runLocalComplianceAudit({
        title: activeDraft.title,
        digest: activeDraft.digest,
        markdown: activeDraft.markdown,
      }).length,
    [activeDraft.title, activeDraft.digest, activeDraft.markdown]
  );

  const effectiveSelection = markdownSelection ?? lockedSelection;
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
    if (
      candidate.taskType === "selection_rewrite" &&
      candidate.selectionAnchor &&
      candidateOriginalSelection &&
      activeDraft.markdown.slice(
        candidate.selectionAnchor.from,
        candidate.selectionAnchor.to
      ) !== candidateOriginalSelection
    ) {
      return "原选中段落内容已变动，禁止自动覆盖；请重新划词生成。";
    }
    return "";
  }, [
    candidate,
    candidateOriginalSelection,
    dirty,
    activeDraft.id,
    activeDraft.revision,
    activeDraft.activeMode,
    activeDraft.markdown,
  ]);

  const executeQuickTask = useCallback(
    async (opts?: {
      taskType?: AiTaskType;
      provider?: AiProviderPublic;
      instruction?: string;
      selection?: MarkdownSelectionSnapshot | null;
      draftOverride?: LocalDraft;
    }) => {
      const targetTask = opts?.taskType ?? taskType;
      const targetProvider = opts?.provider ?? selectedProvider;
      const targetInstruction = (opts?.instruction ?? instruction).trim();
      const targetSelection = opts?.selection !== undefined ? opts.selection : effectiveSelection;

      if (running || applying) return;
      if (!targetProvider?.hasApiKey) {
        setErrorMsg("请先在上方选择一个已配置 API Key 的可用模型。");
        return;
      }

      const draft = opts?.draftOverride ?? (dirty ? await onEnsureSavedForAi() : activeDraft);
      if (!draft) return;

      if (draft.activeMode === "html" && isMarkdownAiTask(targetTask)) {
        setErrorMsg("此任务仅用于 Markdown；请切回 Markdown 模式。");
        return;
      }

      if (targetTask === "selection_rewrite") {
        if (!targetSelection || targetSelection.text.trim().length < 2) {
          setErrorMsg("请先在左侧 Markdown 编辑器中选中至少 2 个字的片段，再执行划词改写。");
          return;
        }
      }

      setErrorMsg("");
      setStreamingText("");
      setRunning(true);
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        if (targetTask === "selection_rewrite" || targetTask === "polish") {
          let receivedCandidate: AiCandidateRecord | null = null;
          let streamErr = "";
          await apiSseStream(
            "/api/ai/stream",
            {
              action: targetTask,
              draftId: draft.id,
              expectedRevision: draft.revision,
              providerId: targetProvider.id,
              personaId: selectedPersonaId || undefined,
              instruction: targetInstruction || undefined,
              selection:
                targetTask === "selection_rewrite" && targetSelection
                  ? {
                      from: targetSelection.from,
                      to: targetSelection.to,
                      selectedText: targetSelection.text,
                    }
                  : undefined,
            },
            {
              onEvent(event, data) {
                const payload = (data && typeof data === "object" ? data : {}) as Record<
                  string,
                  unknown
                >;
                if (event === "delta" && typeof payload.text === "string") {
                  setStreamingText((prev) => prev + payload.text);
                } else if (event === "candidate" && payload.candidate) {
                  receivedCandidate = payload.candidate as AiCandidateRecord;
                  setCandidateOriginalSelection(
                    targetTask === "selection_rewrite" && targetSelection
                      ? targetSelection.text
                      : ""
                  );
                  setCandidate(receivedCandidate);
                } else if (event === "error") {
                  streamErr =
                    typeof payload.error === "string"
                      ? payload.error
                      : "AI 流式任务失败，原文未作任何改动。";
                }
              },
            },
            controller.signal
          );

          if (streamErr) {
            setErrorMsg(streamErr);
            return;
          }
          if (!receivedCandidate) {
            setErrorMsg("流式连接意外中断，未收到完整候选，原文未作任何改动。");
            return;
          }
          const finalCandidate = receivedCandidate as AiCandidateRecord;
          onStatusBanner({
            type: "info",
            text: `已生成 AI 候选（基线 v${finalCandidate.baseRevision}），请预览确认后再决定是否应用。`,
          });
        } else {
          const res = await apiJson<{ candidate?: AiCandidateRecord; error?: string }>("/api/ai", {
            method: "POST",
            signal: controller.signal,
            body: JSON.stringify({
              draftId: draft.id,
              expectedRevision: draft.revision,
              providerId: targetProvider.id,
              personaId: selectedPersonaId || undefined,
              taskType: targetTask,
              instruction: targetInstruction || undefined,
              paragraphIndex: targetTask === "generate_inline_image" ? paragraphIndex : undefined,
              requestedSize:
                TASK_LABELS[targetTask].isImage && requestedSize.trim()
                  ? requestedSize.trim()
                  : undefined,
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
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") {
          setErrorMsg("已取消本次 AI 请求，原文未作任何改动。");
        } else {
          setErrorMsg((e as Error).message || "AI 请求中断，原文未作任何改动。");
        }
      } finally {
        abortRef.current = null;
        setRunning(false);
        setStreamingText("");
      }
    },
    [
      activeDraft,
      applying,
      dirty,
      effectiveSelection,
      instruction,
      onEnsureSavedForAi,
      onStatusBanner,
      paragraphIndex,
      requestedSize,
      running,
      selectedPersonaId,
      selectedProvider,
      taskType,
    ]
  );

  // Respond to quick-rewrite actions triggered from the editor's selection bar
  const handledQuickRewriteIdRef = useRef<number>(0);
  useEffect(() => {
    if (!pendingQuickRewrite || pendingQuickRewrite.id === handledQuickRewriteIdRef.current) return;
    handledQuickRewriteIdRef.current = pendingQuickRewrite.id;
    const req = pendingQuickRewrite;
    onClearPendingQuickRewrite();

    setSubTab("quick");
    setTaskType("selection_rewrite");
    setLockedSelection(req.selection);
    setInstruction(req.instruction);
    setErrorMsg("");

    if (req.autoRun) {
      const candidateProvider =
        selectedProvider &&
        selectedProvider.hasApiKey &&
        getAiTaskAvailability(selectedProvider, "selection_rewrite") !== "incompatible"
          ? selectedProvider
          : aiProviders.find(
              (p) => p.hasApiKey && getAiTaskAvailability(p, "selection_rewrite") === "assigned"
            );
      if (candidateProvider) {
        setSelectedProviderId(candidateProvider.id);
        void executeQuickTask({
          taskType: "selection_rewrite",
          provider: candidateProvider,
          instruction: req.instruction,
          selection: req.selection,
        });
      } else {
        setErrorMsg("请先在上方选择已配置密钥的文本模型，再点击生成划词改写。");
      }
    }
  }, [
    aiProviders,
    executeQuickTask,
    onClearPendingQuickRewrite,
    pendingQuickRewrite,
    selectedProvider,
  ]);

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
        if (candidate.taskType === "selection_rewrite") {
          setLockedSelection(null);
        }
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

  return (
    <div className="wb-panel-scroll space-y-3" data-testid="ai-copilot-pane">
      {/* 3 Sub-Tabs: Quick Rewrite / Multi-turn Chat / Pre-publish Audit */}
      <div className="ai-subtabs" role="tablist" aria-label="AI 写作助理功能切换">
        <button
          type="button"
          role="tab"
          data-testid="ai-tab-quick"
          className="ai-subtab-btn"
          aria-selected={subTab === "quick"}
          onClick={() => setSubTab("quick")}
        >
          <Wand2 size={13} aria-hidden="true" />
          <span>快捷改写</span>
        </button>
        <button
          type="button"
          role="tab"
          data-testid="ai-tab-chat"
          className="ai-subtab-btn"
          aria-selected={subTab === "chat"}
          onClick={() => setSubTab("chat")}
        >
          <MessageSquare size={13} aria-hidden="true" />
          <span>多轮对话</span>
        </button>
        <button
          type="button"
          role="tab"
          data-testid="ai-tab-audit"
          className="ai-subtab-btn"
          aria-selected={subTab === "audit"}
          onClick={() => setSubTab("audit")}
        >
          <ShieldCheck size={13} aria-hidden="true" />
          <span>发前体检</span>
          {localAuditCount > 0 && <span className="studio-counter">{localAuditCount}</span>}
        </button>
      </div>

      {/* Shared Model & Writing Persona Bar */}
      {(aiProviders.length > 0 || subTab === "audit") && (
        <div className="wb-list-surface space-y-2">
          {aiProviders.length > 0 && (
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
                    {p.name}（{p.modelId || "未填模型"} · {p.hasApiKey ? "有密钥" : "缺密钥"}
                    {getAiTaskAvailability(p, effectiveProviderTask) === "legacy_unassigned"
                      ? " · 旧配置，需手选"
                      : ""}
                    ）
                  </option>
                ))}
              </select>
            </StudioField>
          )}

          {aiProviders.length > 0 && !eligibleProviders.some((provider) => provider.hasApiKey) && (
            <p className="studio-muted text-xs" role="status">
              没有已配置密钥且适用于此任务的模型。
              <Link href="/settings" onNavigate={onSettingsNavigate}>
                前往连接设置分配任务
              </Link>
            </p>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="ai-persona-select" className="text-xs font-semibold text-slate-700">
                写作人设（风格与文首/文末）
              </label>
              <button
                type="button"
                data-testid="ai-persona-manage-btn"
                className="studio-button studio-button-small studio-button-ghost"
                onClick={() => setPersonaDialogOpen(true)}
              >
                <SlidersHorizontal size={12} aria-hidden="true" /> 管理人设
              </button>
            </div>
            <select
              id="ai-persona-select"
              data-testid="ai-persona-select"
              aria-label="选择写作人设"
              className="studio-control"
              value={selectedPersonaId}
              disabled={running || applying}
              onChange={(e) => setSelectedPersonaId(e.target.value)}
            >
              <option value="">不叠加人设（按默认编辑口吻）</option>
              {personas.map((persona) => (
                <option key={persona.id} value={persona.id}>
                  {persona.name}
                  {persona.builtin ? "（内置）" : persona.isDefault ? "（默认）" : "（自定义）"}
                </option>
              ))}
            </select>
            {selectedPersona &&
              (selectedPersona.headerSnippet.trim() || selectedPersona.footerSnippet.trim()) && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {selectedPersona.headerSnippet.trim() && (
                    <button
                      type="button"
                      data-testid="ai-insert-header-snippet"
                      className="studio-button studio-button-small"
                      onClick={() =>
                        onInsertPersonaSnippet("start", selectedPersona.headerSnippet)
                      }
                    >
                      <ArrowUpToLine size={12} aria-hidden="true" /> 插文首
                    </button>
                  )}
                  {selectedPersona.footerSnippet.trim() && (
                    <button
                      type="button"
                      data-testid="ai-insert-footer-snippet"
                      className="studio-button studio-button-small"
                      onClick={() =>
                        onInsertPersonaSnippet("end", selectedPersona.footerSnippet)
                      }
                    >
                      <ArrowDownToLine size={12} aria-hidden="true" /> 插文末
                    </button>
                  )}
                </div>
              )}
          </div>
        </div>
      )}

      {/* Sub-tab 1: Quick Rewrite & Classic Tasks */}
      {subTab === "quick" &&
        (!aiProviders.length ? (
          <EmptyState icon={Sparkles} title="尚未配置 AI Provider">
            <p className="mb-2">
              配置 DeepSeek / Gemini / OpenAI 等兼容服务后，可按需触发划词改写、流式润色、多轮对话与配图；本地发前体检无需配置即可直接使用。
            </p>
            <Link className="studio-button" href="/settings" onNavigate={onSettingsNavigate}>
              前往连接设置添加模型
            </Link>
          </EmptyState>
        ) : (
          <>
            {/* Explicit external data & cost disclosure */}
            <div className="studio-note" data-tone="warn">
              <AlertTriangle size={16} aria-hidden="true" />
              <div className="text-xs">
                <strong>外部模型数据与费用提示</strong>
                <p className="mt-0.5">
                  仅在你主动点击执行时，将「{taskMeta.scope}」发送至所选 Provider（
                  {selectedProvider?.name ?? "未选"} · {selectedProvider?.modelId || "未填模型"}），可能产生 API
                  调用费用；不自动发送全库资料或凭据，随时可取消。
                </p>
              </div>
            </div>

            {/* Task Controls */}
            <div className="wb-list-surface space-y-2.5">
              <StudioField label="AI 任务">
                <select
                  className="studio-control"
                  aria-label="选择 AI 任务"
                  value={taskType}
                  disabled={running || applying}
                  onChange={(e) => {
                    const nextTask = e.target.value as AiTaskType;
                    if (
                      !selectedProvider ||
                      getAiTaskAvailability(selectedProvider, nextTask) === "incompatible"
                    ) {
                      setSelectedProviderId(findAssignedProviderId(aiProviders, nextTask));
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

              {taskType === "selection_rewrite" && (
                <div className="wb-operation-card space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-700">当前锁定选区</span>
                    {effectiveSelection && (
                      <span className="studio-badge">{effectiveSelection.text.trim().length} 字</span>
                    )}
                  </div>
                  {effectiveSelection ? (
                    <p className="studio-muted break-words line-clamp-3">
                      {effectiveSelection.text}
                    </p>
                  ) : (
                    <p className="studio-muted">
                      请在左侧 Markdown 编辑器中拖拽选中至少 2 个字的片段，或直接点击编辑器上方的快捷改写按钮。
                    </p>
                  )}
                </div>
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
                      : "例：口语化去 AI 味 / 保留数据但缩短一半字数"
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
                    disabled={
                      !selectedProvider?.hasApiKey ||
                      dirty ||
                      applying ||
                      wrongMode ||
                      (taskType === "selection_rewrite" && !effectiveSelection)
                    }
                    onClick={() => void executeQuickTask()}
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
              {wrongMode && (
                <p className="studio-muted text-xs">
                  此任务仅用于 Markdown；请切换为 Markdown，或选择 HTML 排版、标题摘要、封面。
                </p>
              )}
            </div>

            {running && (
              <div className="wb-list-surface space-y-2" role="status">
                <p className="flex items-center gap-1.5 text-xs font-medium text-slate-700">
                  <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                  正在流式请求 {selectedProvider?.name}，可随时点击取消…
                </p>
                {streamingText && (
                  <pre
                    data-testid="ai-stream-preview"
                    className="ai-stream-preview"
                  >
                    {streamingText}
                  </pre>
                )}
              </div>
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
                  <div
                    className="studio-note"
                    data-tone="warn"
                    role="alert"
                    data-testid="ai-stale-alert"
                  >
                    <AlertTriangle size={16} aria-hidden="true" />
                    <div className="text-xs space-y-1.5">
                      <p>{staleReason}</p>
                      <button
                        type="button"
                        className="studio-button studio-button-small"
                        disabled={running || dirty || wrongMode || !selectedProvider?.hasApiKey}
                        onClick={() => void executeQuickTask()}
                      >
                        <RotateCcw size={13} aria-hidden="true" /> 基于当前新版本重新生成
                      </button>
                    </div>
                  </div>
                )}

                {candidate.taskType === "selection_rewrite" &&
                  candidate.rewrittenSelection &&
                  candidate.selectionAnchor && (
                    <div className="space-y-2">
                      <div className="text-xs studio-muted">
                        原文选区{" "}
                        {candidateOriginalSelection
                          ? candidateOriginalSelection.length
                          : candidate.selectionAnchor.to - candidate.selectionAnchor.from}{" "}
                        字 → 改写 {candidate.rewrittenSelection.length} 字
                      </div>
                      <div className="wb-operation-card text-xs space-y-1">
                        <span className="font-semibold text-slate-600">原选中片段</span>
                        <p className="studio-muted whitespace-pre-wrap break-words">
                          {candidateOriginalSelection || candidate.selectionAnchor.excerpt}
                        </p>
                      </div>
                      <textarea
                        readOnly
                        aria-label="AI 划词改写候选预览"
                        className="studio-control font-mono text-xs"
                        rows={5}
                        value={candidate.rewrittenSelection}
                      />
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          data-testid="ai-apply-selection-btn"
                          className="studio-button studio-button-primary studio-button-small"
                          disabled={Boolean(staleReason) || applying}
                          onClick={() =>
                            void handleApplyCandidate({
                              rewrittenSelection: candidate.rewrittenSelection,
                              selectionAnchor: candidate.selectionAnchor,
                            })
                          }
                        >
                          <CheckCircle2 size={14} aria-hidden="true" /> 替换选中段落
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
                      <div
                        key={i}
                        className="wb-operation-card flex items-start justify-between gap-2"
                      >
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
                            disabled={
                              Boolean(staleReason) || applying || !candidate.digest.withinLimit
                            }
                            onClick={() =>
                              void handleApplyCandidate({ digest: candidate.digest?.text })
                            }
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
                      <p className="studio-note text-xs" data-tone="warn">
                        确认应用会替换现有 HTML 精修稿，原 Markdown 不变。
                      </p>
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
                        <CheckCircle2 size={14} aria-hidden="true" />{" "}
                        {activeDraft.htmlRefined === null
                          ? "应用为 HTML 精修稿"
                          : "确认替换 HTML 精修稿"}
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
          </>
        ))}

      {/* Sub-tab 2: Draft-scoped Multi-turn Streaming Chat */}
      {subTab === "chat" && (
        <AiChatTab
          activeDraft={activeDraft}
          selectedProvider={selectedProvider}
          selectedPersonaId={selectedPersonaId}
          onInsertAtCaret={onInsertAtCaret}
          onStatusBanner={onStatusBanner}
          onSettingsNavigate={onSettingsNavigate}
        />
      )}

      {/* Sub-tab 3: Two-Stage Pre-publish Compliance & AI-Cliche Audit */}
      {subTab === "audit" && (
        <AiAuditTab
          activeDraft={activeDraft}
          dirty={dirty}
          selectedProvider={selectedProvider}
          selectedPersonaId={selectedPersonaId}
          onEnsureSavedForAi={onEnsureSavedForAi}
          onJumpToMarkdownLine={onJumpToMarkdownLine}
          onStatusBanner={onStatusBanner}
        />
      )}

      {personaDialogOpen && (
        <AiPersonaDialog
          personas={personas}
          selectedPersonaId={selectedPersonaId}
          onSelectPersona={setSelectedPersonaId}
          onPersonasChange={setPersonas}
          onClose={() => setPersonaDialogOpen(false)}
        />
      )}
    </div>
  );
}
