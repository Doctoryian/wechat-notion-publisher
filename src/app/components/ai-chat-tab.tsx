"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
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
import { EmptyState } from "../workbench-ui";
import { apiJson, apiSseStream } from "@/lib/client-api";
import type { AiChatMessageRecord, AiProviderPublic, LocalDraft } from "@/lib/types";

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
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [input, setInput] = useState("");
  const [includeDraftContext, setIncludeDraftContext] = useState(true);
  const [streaming, setStreaming] = useState(false);
  const [pendingUserText, setPendingUserText] = useState("");
  const [streamingReply, setStreamingReply] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const listEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setPendingUserText("");
    setStreamingReply("");
    setErrorMsg("");
    setLoadingHistory(true);

    void apiJson<{ messages?: AiChatMessageRecord[]; error?: string }>(
      `/api/ai/chat?draftId=${encodeURIComponent(activeDraft.id)}`
    )
      .then((res) => {
        if (!active) return;
        if (res.ok && res.data.messages) {
          setMessages(res.data.messages);
        } else {
          setMessages([]);
          if (res.data.error) setErrorMsg(res.data.error);
        }
      })
      .catch(() => {
        if (active) setMessages([]);
      })
      .finally(() => {
        if (active) setLoadingHistory(false);
      });

    return () => {
      active = false;
      abortRef.current?.abort();
    };
  }, [activeDraft.id]);

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ block: "nearest" });
  }, [messages.length, streamingReply]);

  async function handleSend() {
    const trimmed = input.trim();
    if (!trimmed || streaming || !selectedProvider?.hasApiKey) return;

    setErrorMsg("");
    setStreaming(true);
    setPendingUserText(trimmed);
    setStreamingReply("");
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
      if ((e as Error).name === "AbortError") {
        setErrorMsg("已停止生成，本次未完成对话未写入历史。");
        setInput(trimmed);
      } else {
        setErrorMsg((e as Error).message || "对话请求失败，未写入历史。");
        setInput(trimmed);
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
      setPendingUserText("");
      setStreamingReply("");
    }
  }

  async function handleClearHistory() {
    if (streaming || !messages.length) return;
    setErrorMsg("");
    const res = await apiJson<{ ok?: boolean; error?: string }>(
      `/api/ai/chat?draftId=${encodeURIComponent(activeDraft.id)}`,
      { method: "DELETE" }
    ).catch(() => null);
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
          <Link className="studio-button studio-button-small" href="/settings" onNavigate={onSettingsNavigate}>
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
          disabled={streaming || messages.length === 0}
          onClick={() => void handleClearHistory()}
        >
          <Trash2 size={12} aria-hidden="true" /> 清空对话
        </button>
      </div>

      <div className="ai-chat-list" data-testid="ai-chat-messages" aria-live="polite">
        {loadingHistory ? (
          <div className="flex items-center gap-1.5 text-xs studio-muted p-3">
            <Loader2 size={14} className="animate-spin" /> 读取本稿对话记录…
          </div>
        ) : messages.length === 0 && !pendingUserText ? (
          <div className="p-3 space-y-2">
            <p className="text-xs studio-muted">
              围绕当前稿件自由提问、头脑风暴大纲或打磨金句，回复可一键插入光标处：
            </p>
            <div className="flex flex-wrap gap-1.5">
              {STARTER_PROMPTS.map((chip) => (
                <button
                  key={chip.label}
                  type="button"
                  className="ai-chip-btn"
                  onClick={() => setInput(chip.text)}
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
        <div ref={listEndRef} />
      </div>

      {errorMsg && (
        <div className="studio-note" data-tone="danger" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="text-xs">{errorMsg}</span>
        </div>
      )}

      <div className="wb-list-surface space-y-2">
        <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={includeDraftContext}
            disabled={streaming}
            onChange={(e) => setIncludeDraftContext(e.target.checked)}
          />
          附带当前稿件标题与正文作为上下文（最多前 6000 字）
        </label>
        <textarea
          className="studio-control text-xs"
          data-testid="ai-chat-input"
          rows={3}
          disabled={streaming}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              void handleSend();
            }
          }}
          placeholder="输入写作问题或共创指令…（Ctrl + Enter 发送）"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] studio-muted">
            发送至 {selectedProvider.name}，可能产生费用
          </span>
          {!streaming ? (
            <button
              type="button"
              data-testid="ai-chat-send-btn"
              className="studio-button studio-button-primary studio-button-small"
              disabled={!input.trim() || !selectedProvider.hasApiKey}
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
