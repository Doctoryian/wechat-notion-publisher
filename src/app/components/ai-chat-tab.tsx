"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  Copy,
  Loader2,
  MessageSquare,
  Send,
  Square,
  Trash2,
} from "lucide-react";
import { EmptyState, StudioDialog } from "../workbench-ui";
import { apiJson, apiSseStream } from "@/lib/client-api";
import type { AiChatMessageRecord, AiProviderPublic, LocalDraft } from "@/lib/types";

const MAX_MESSAGE_CHARS = 4000;
const STARTER_PROMPTS = [
  { label: "列文章大纲", text: "请基于当前稿件主题，帮我整理一份结构清晰的公众号文章大纲（含 3~4 个核心小节）。" },
  { label: "优化开头钩子", text: "请帮我写 3 个更抓人的公众号开头钩子（每版 80 字以内，不要套话）。" },
  { label: "提炼 3 条金句", text: "请从当前稿件里提炼 3 条适合做成引用卡片或朋友圈转发的短金句。" },
  { label: "挑出逻辑漏洞", text: "请扮演挑剔的资深主编，指出当前稿件论证最薄弱的 2 个地方并给出补强建议。" },
] as const;

export function AiChatTab({
  activeDraft,
  selectedProvider,
  selectedPersonaId,
  onInsertAtCaret,
  onStatusBanner,
  onSettingsNavigate,
}: {
  activeDraft: LocalDraft;
  selectedProvider?: AiProviderPublic;
  selectedPersonaId: string;
  onInsertAtCaret: (text: string) => boolean;
  onStatusBanner: (banner: { type: "info" | "success" | "error"; text: string }) => void;
  onSettingsNavigate: (event: { preventDefault: () => void }) => void;
}) {
  const [messages, setMessages] = useState<AiChatMessageRecord[]>([]);
  const [historyState, setHistoryState] = useState<"loading" | "error" | "ready">("loading");
  const [clearState, setClearState] = useState<"idle" | "confirm" | "busy">("idle");
  const [input, setInput] = useState("");
  const [contextTarget, setContextTarget] = useState<string | null>(null);
  const includeDraftContext = contextTarget !== null && contextTarget === selectedProvider?.id;
  const [streaming, setStreaming] = useState(false);
  const [pendingUserText, setPendingUserText] = useState("");
  const [streamingReply, setStreamingReply] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const historyRequest = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const followChatRef = useRef(true);

  const loadHistory = useCallback(async () => {
    const request = ++historyRequest.current;
    setHistoryState("loading");
    const response = await apiJson<{ messages?: AiChatMessageRecord[] }>(
      `/api/ai/chat?draftId=${encodeURIComponent(activeDraft.id)}`
    ).catch(() => null);
    if (request !== historyRequest.current) return;
    if (!response?.ok || !Array.isArray(response.data.messages)) {
      setHistoryState("error");
      return;
    }
    setMessages(response.data.messages);
    setHistoryState("ready");
  }, [activeDraft.id]);

  useEffect(() => {
    setStreaming(false);
    setMessages([]);
    setInput("");
    setContextTarget(null);
    setClearState("idle");
    setPendingUserText("");
    setStreamingReply("");
    setErrorMsg("");
    followChatRef.current = true;
    void loadHistory();
    return () => {
      historyRequest.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadHistory]);

  useEffect(() => {
    const list = listRef.current;
    if (list && followChatRef.current && (messages.length || streamingReply || pendingUserText)) {
      list.scrollTop = list.scrollHeight;
    }
  }, [messages.length, streamingReply, pendingUserText]);

  const overLimit = input.trim().length > MAX_MESSAGE_CHARS;
  const canSend = !overLimit && historyState === "ready" && clearState === "idle" && !streaming && !!selectedProvider?.hasApiKey;

  async function handleSend() {
    const trimmed = input.trim();
    if (!canSend || !trimmed || !selectedProvider || abortRef.current) return;

    setErrorMsg("");
    followChatRef.current = true;
    setStreaming(true);
    setPendingUserText(trimmed);
    setStreamingReply("");
    setContextTarget(null);
    setInput("");

    const controller = new AbortController();
    abortRef.current = controller;
    let streamError = "";
    let completed = false;
    let donePair: {
      userMessage?: AiChatMessageRecord;
      assistantMessage?: AiChatMessageRecord;
    } | null = null;

    try {
      await apiSseStream(
        "/api/ai/stream",
        {
          action: "chat",
          draftId: activeDraft.id,
          providerId: selectedProvider.id,
          personaId: selectedPersonaId || undefined,
          message: trimmed,
          includeDraftContext,
        },
        {
          onEvent(event, data) {
            if (abortRef.current !== controller) return;
            const payload = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
            if (event === "delta" && typeof payload.text === "string") {
              setStreamingReply((prev) => prev + payload.text);
            } else if (event === "done") {
              completed = true;
              donePair = {
                userMessage: payload.userMessage as AiChatMessageRecord | undefined,
                assistantMessage: payload.assistantMessage as AiChatMessageRecord | undefined,
              };
            } else if (event === "error") {
              streamError =
                typeof payload.error === "string" ? payload.error : "AI 对话中断，未写入脏记录。";
            }
          },
        },
        controller.signal
      );

      if (abortRef.current !== controller) return;
      if (streamError) {
        setErrorMsg(streamError);
        setInput(trimmed);
        return;
      }

      if (!completed) {
        setErrorMsg("流式连接提前中断，本次对话未写入历史，请重试。");
        setInput(trimmed);
        return;
      }

      const refreshed = await apiJson<{ messages?: AiChatMessageRecord[] }>(
        `/api/ai/chat?draftId=${encodeURIComponent(activeDraft.id)}`
      ).catch(() => null);
      if (abortRef.current !== controller) return;
      if (refreshed?.ok && refreshed.data.messages) {
        setMessages(refreshed.data.messages);
      } else {
        const pair = donePair as {
          userMessage?: AiChatMessageRecord;
          assistantMessage?: AiChatMessageRecord;
        } | null;
        if (pair?.userMessage && pair?.assistantMessage) {
          const uMsg = pair.userMessage;
          const aMsg = pair.assistantMessage;
          setMessages((prev) => [...prev, uMsg, aMsg]);
        }
      }
    } catch (e) {
      if (abortRef.current !== controller) return;
      if ((e as Error).name === "AbortError") {
        setErrorMsg("已停止生成，本次未完成对话未写入历史。");
        setInput(trimmed);
      } else {
        setErrorMsg((e as Error).message || "对话请求失败，未写入历史。");
        setInput(trimmed);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setStreaming(false);
        setPendingUserText("");
        setStreamingReply("");
      }
    }
  }

  async function handleClearHistory() {
    if (streaming || !messages.length || clearState !== "confirm") return;
    const request = ++historyRequest.current;
    setClearState("busy");
    setErrorMsg("");
    const res = await apiJson<{ ok?: boolean; error?: string }>(
      `/api/ai/chat?draftId=${encodeURIComponent(activeDraft.id)}`,
      { method: "DELETE" }
    ).catch(() => null);
    if (request !== historyRequest.current) return;
    setClearState("idle");
    if (!res?.ok) {
      setErrorMsg(res?.data.error ?? "清空对话失败。");
      return;
    }
    setMessages([]);
    onStatusBanner({ type: "info", text: "已清空本篇稿件的 AI 对话记录。" });
  }

  async function handleCopyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      onStatusBanner({ type: "info", text: "已复制 AI 回复内容。" });
    } catch {
      onStatusBanner({ type: "error", text: "无法写入剪贴板，请手动选中复制。" });
    }
  }

  if (!selectedProvider) {
    return (
      <div className="space-y-3" data-testid="ai-chat-tab">
        <EmptyState icon={MessageSquare} title="请先选择可用的文本模型">
          <p className="mb-2">在上方选择已配置 API Key 的模型后，即可围绕本篇稿件进行多轮共创。</p>
          <Link className="studio-button studio-button-small" href="/settings#ai" onNavigate={onSettingsNavigate}>
            前往连接设置
          </Link>
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="space-y-2.5" data-testid="ai-chat-tab">
      <div className="flex items-center justify-between gap-2 text-[11px] studio-muted">
        <span>按当前稿件自动持久化 · 不自动改动正文</span>
        <button
          type="button"
          className="studio-button studio-button-small studio-button-ghost"
          data-testid="ai-chat-clear-btn"
          disabled={streaming || historyState !== "ready" || !messages.length}
          onClick={() => setClearState("confirm")}
        >
          <Trash2 size={12} aria-hidden="true" /> 清空对话
        </button>
      </div>
      {clearState !== "idle" && <StudioDialog title="清空这篇文章的对话？" eyebrow="本机对话记录"
        busy={clearState === "busy"} onDismiss={() => setClearState("idle")}>
        <p className="text-sm">清空后无法恢复。文章正文和其他稿件的对话不受影响。</p>
        <div className="studio-dialog-footer">
          <button type="button" className="studio-button" data-testid="ai-clear-cancel"
            disabled={clearState === "busy"} onClick={() => setClearState("idle")}>取消</button>
          <button type="button" className="studio-button studio-button-danger" data-testid="ai-clear-confirm"
            disabled={clearState === "busy"} onClick={() => void handleClearHistory()}>确认清空</button>
        </div>
      </StudioDialog>}

      <div ref={listRef} className="ai-chat-list" data-testid="ai-chat-messages" aria-live="polite"
        onScroll={(event) => {
          const target = event.currentTarget;
          followChatRef.current = target.scrollHeight - target.scrollTop - target.clientHeight < 32;
        }}>
        {historyState === "error" ? (
          <div role="alert" className="creator-inline text-xs">
            对话记录读取失败，未发送新消息。
            <button type="button" className="studio-button studio-button-small" data-testid="ai-retry-history"
              onClick={() => void loadHistory()}>重新读取对话</button>
          </div>
        ) : historyState === "loading" ? (
          <div className="flex items-center gap-1.5 text-xs studio-muted p-3">
            <Loader2 size={14} className="animate-spin" /> 读取本稿对话记录…
          </div>
        ) : messages.length === 0 && !pendingUserText ? (
          <div className="p-3 space-y-2">
            <p className="text-xs studio-muted">
              选择一个问题或自己输入。需要针对原文给建议时，发送前勾选「附带原稿」。
            </p>
            <div className="flex flex-wrap gap-1.5">
              {STARTER_PROMPTS.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  className="ai-chip-btn"
                  onClick={() => setInput((current) => current.trim() ? current + "\n" + chip.text : chip.text)}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`ai-chat-bubble ${msg.role === "user" ? "is-user" : "is-assistant"}`}
                data-role={msg.role}
              >
                <div className="ai-chat-meta">
                  <span>{msg.role === "user" ? "我" : msg.providerName || "AI 助理"}</span>
                  {msg.modelId && <span className="truncate">{msg.modelId}</span>}
                </div>
                <div className="ai-chat-content">{msg.content}</div>
                {msg.role === "assistant" && (
                  <div className="ai-chat-actions">
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      data-testid="ai-chat-insert-btn"
                      onClick={() => onInsertAtCaret(msg.content)}
                    >
                      <ArrowDownToLine size={12} aria-hidden="true" /> 插入光标处
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-button-small studio-button-ghost"
                      onClick={() => void handleCopyText(msg.content)}
                    >
                      <Copy size={12} aria-hidden="true" /> 复制
                    </button>
                  </div>
                )}
              </div>
            ))}

            {pendingUserText && (
              <div className="ai-chat-bubble is-user" data-role="user">
                <div className="ai-chat-meta">
                  <span>我</span>
                </div>
                <div className="ai-chat-content">{pendingUserText}</div>
              </div>
            )}

            {streaming && (
              <div
                className="ai-chat-bubble is-assistant is-streaming"
                data-role="assistant"
                data-testid="ai-chat-streaming"
              >
                <div className="ai-chat-meta">
                  <span className="inline-flex items-center gap-1">
                    <Loader2 size={11} className="animate-spin" aria-hidden="true" />
                    {selectedProvider.name} 正在流式生成…
                  </span>
                </div>
                <div className="ai-chat-content">{streamingReply || "…"}</div>
              </div>
            )}
          </>
        )}
      </div>

      {errorMsg && (
        <div className="studio-note" data-tone="danger" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="text-xs">{errorMsg}</span>
        </div>
      )}

      <div className="wb-list-surface space-y-2">
        <p className="text-[11px] studio-muted">发送时会带上本稿最近 20 条对话和所选人设。原稿仅在勾选时附带。</p>
        <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            data-testid="ai-chat-include-draft"
            checked={includeDraftContext}
            disabled={streaming}
            onChange={(e) => setContextTarget(e.target.checked ? selectedProvider.id : null)}
          />
          仅本次附带原稿（已保存的标题和 Markdown 前 6000 字）
        </label>
        <textarea
          className="studio-control text-xs"
          data-testid="ai-chat-input"
          rows={3}
          disabled={streaming}
          value={input}
          aria-label="写作问题"
          aria-invalid={overLimit}
          aria-describedby={overLimit ? "ai-chat-limit" : undefined}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder="输入写作问题或共创指令…（Ctrl + Enter 发送）"
        />
        {overLimit && <p id="ai-chat-limit" role="alert" className="studio-note" data-tone="danger">
          单条消息最多 {MAX_MESSAGE_CHARS} 个字符，请缩短后再发送。内容已保留在输入框中。
        </p>}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] studio-muted">
            发送至 {selectedProvider.name}，可能产生费用
          </span>
          {!streaming ? (
            <button
              type="button"
              data-testid="ai-chat-send-btn"
              className="studio-button studio-button-primary studio-button-small"
              disabled={!input.trim() || !canSend}
              onClick={() => void handleSend()}
            >
              <Send size={13} aria-hidden="true" /> 发送
            </button>
          ) : (
            <button
              type="button"
              data-testid="ai-chat-stop-btn"
              className="studio-button studio-button-danger studio-button-small"
              onClick={() => abortRef.current?.abort()}
            >
              <Square size={12} aria-hidden="true" /> 停止生成
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
