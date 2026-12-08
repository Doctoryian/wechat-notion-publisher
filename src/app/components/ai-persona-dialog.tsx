"use client";

import { useState } from "react";
import { Check, Copy, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { StudioDialog, StudioField } from "../workbench-ui";
import { apiJson } from "@/lib/client-api";
import type { AiPersonaRecord } from "@/lib/types";

interface PersonaFormState {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  headerSnippet: string;
  footerSnippet: string;
  isDefault: boolean;
}

const EMPTY_FORM: PersonaFormState = {
  id: "",
  name: "",
  description: "",
  systemPrompt: "",
  headerSnippet: "",
  footerSnippet: "",
  isDefault: false,
};

export function AiPersonaDialog({
  personas,
  selectedPersonaId,
  onSelectPersona,
  onPersonasChange,
  onClose,
}: {
  personas: AiPersonaRecord[];
  selectedPersonaId: string;
  onSelectPersona: (id: string) => void;
  onPersonasChange: (personas: AiPersonaRecord[]) => void;
  onClose: () => void;
}) {
  const [form, setForm] = useState<PersonaFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [noticeMsg, setNoticeMsg] = useState("");

  const builtinList = personas.filter((p) => p.builtin);
  const customList = personas.filter((p) => !p.builtin);

  function startEdit(persona: AiPersonaRecord) {
    setErrorMsg("");
    setNoticeMsg("");
    setForm({
      id: persona.id,
      name: persona.name,
      description: persona.description,
      systemPrompt: persona.systemPrompt,
      headerSnippet: persona.headerSnippet,
      footerSnippet: persona.footerSnippet,
      isDefault: persona.isDefault,
    });
  }

  function startDuplicate(persona: AiPersonaRecord) {
    setErrorMsg("");
    setNoticeMsg(`已基于「${persona.name}」填入草稿，可修改后保存为自定义人设。`);
    setForm({
      id: "",
      name: `${persona.name}（自定义）`,
      description: persona.description,
      systemPrompt: persona.systemPrompt,
      headerSnippet: persona.headerSnippet,
      footerSnippet: persona.footerSnippet,
      isDefault: false,
    });
  }

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    if (!form.name.trim()) {
      setErrorMsg("请填写人设名称。");
      return;
    }
    if (!form.systemPrompt.trim()) {
      setErrorMsg("请填写风格系统提示词。");
      return;
    }

    setSaving(true);
    setErrorMsg("");
    setNoticeMsg("");
    try {
      const res = await apiJson<{
        persona?: AiPersonaRecord;
        personas?: AiPersonaRecord[];
        error?: string;
      }>("/api/ai/personas", {
        method: "POST",
        body: JSON.stringify({
          action: "upsert",
          id: form.id || undefined,
          name: form.name.trim(),
          description: form.description.trim(),
          systemPrompt: form.systemPrompt.trim(),
          headerSnippet: form.headerSnippet,
          footerSnippet: form.footerSnippet,
          isDefault: form.isDefault,
        }),
      });
      if (!res.ok || !res.data.personas || !res.data.persona) {
        setErrorMsg(res.data.error ?? "保存人设失败。");
        return;
      }
      onPersonasChange(res.data.personas);
      onSelectPersona(res.data.persona.id);
      setForm(EMPTY_FORM);
      setNoticeMsg(`已保存自定义人设「${res.data.persona.name}」并设为当前选用。`);
    } catch (e) {
      setErrorMsg((e as Error).message || "保存人设失败。");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(persona: AiPersonaRecord) {
    if (saving || persona.builtin) return;
    setSaving(true);
    setErrorMsg("");
    setNoticeMsg("");
    try {
      const res = await apiJson<{ personas?: AiPersonaRecord[]; error?: string }>(
        "/api/ai/personas",
        {
          method: "POST",
          body: JSON.stringify({ action: "delete", id: persona.id }),
        }
      );
      if (!res.ok || !res.data.personas) {
        setErrorMsg(res.data.error ?? "删除人设失败。");
        return;
      }
      onPersonasChange(res.data.personas);
      if (selectedPersonaId === persona.id) {
        onSelectPersona("");
      }
      if (form.id === persona.id) {
        setForm(EMPTY_FORM);
      }
      setNoticeMsg(`已删除自定义人设「${persona.name}」。`);
    } catch (e) {
      setErrorMsg((e as Error).message || "删除人设失败。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <StudioDialog
      eyebrow="AI 写作风格与文首/文末片段"
      title="管理写作人设"
      busy={saving}
      onDismiss={onClose}
    >
      <div className="space-y-4" data-testid="ai-persona-dialog">
        {errorMsg && (
          <div className="studio-note" data-tone="danger" role="alert">
            {errorMsg}
          </div>
        )}
        {noticeMsg && (
          <div className="studio-note" data-tone="success" role="status">
            {noticeMsg}
          </div>
        )}

        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-slate-700">
              自定义人设（{customList.length}）
            </h3>
            {form.id && (
              <button
                type="button"
                className="studio-button studio-button-small"
                onClick={() => setForm(EMPTY_FORM)}
              >
                <Plus size={12} aria-hidden="true" /> 切换为新建
              </button>
            )}
          </div>
          {customList.length === 0 ? (
            <p className="text-xs studio-muted">
              暂无自定义人设。你可以在下方新建，或从内置模板复制修改。
            </p>
          ) : (
            <div className="space-y-2">
              {customList.map((persona) => (
                <div
                  key={persona.id}
                  className="wb-operation-card flex items-start justify-between gap-2"
                  data-testid={`persona-item-${persona.id}`}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
                      <span>{persona.name}</span>
                      {persona.isDefault && (
                        <span className="studio-badge" data-tone="success">
                          <Star size={11} aria-hidden="true" /> 默认
                        </span>
                      )}
                      {selectedPersonaId === persona.id && (
                        <span className="studio-badge">当前选用</span>
                      )}
                    </div>
                    {persona.description && (
                      <p className="text-[11px] studio-muted break-words">{persona.description}</p>
                    )}
                    <p className="text-[11px] studio-muted">
                      {persona.headerSnippet ? "含文首导语" : "无文首"} ·{" "}
                      {persona.footerSnippet ? "含文末引导" : "无文末"}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 shrink-0">
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      disabled={saving}
                      onClick={() => onSelectPersona(persona.id)}
                    >
                      <Check size={12} aria-hidden="true" /> 选用
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      disabled={saving}
                      onClick={() => startEdit(persona)}
                    >
                      <Pencil size={12} aria-hidden="true" /> 编辑
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-button-small studio-button-danger"
                      aria-label={`删除人设 ${persona.name}`}
                      disabled={saving}
                      onClick={() => void handleDelete(persona)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-2">
          <h3 className="text-xs font-bold text-slate-700">
            内置风格模板（只读 · {builtinList.length}）
          </h3>
          <div className="space-y-2">
            {builtinList.map((persona) => (
              <div
                key={persona.id}
                className="wb-operation-card flex items-start justify-between gap-2"
                data-testid={`persona-item-${persona.id}`}
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
                    <span>{persona.name}</span>
                    <span className="studio-badge">内置只读</span>
                    {selectedPersonaId === persona.id && (
                      <span className="studio-badge" data-tone="success">
                        当前选用
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] studio-muted break-words">{persona.description}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1 shrink-0">
                  <button
                    type="button"
                    className="studio-button studio-button-small"
                    disabled={saving}
                    onClick={() => onSelectPersona(persona.id)}
                  >
                    选用
                  </button>
                  <button
                    type="button"
                    className="studio-button studio-button-small"
                    disabled={saving}
                    onClick={() => startDuplicate(persona)}
                  >
                    <Copy size={12} aria-hidden="true" /> 复制为自定义
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        <form className="wb-list-surface space-y-2.5" onSubmit={(e) => void handleSave(e)}>
          <h3 className="text-xs font-bold text-slate-800">
            {form.id ? "编辑自定义人设" : "新建自定义人设"}
          </h3>
          <StudioField label="人设名称">
            <input
              className="studio-control"
              data-testid="persona-name-input"
              value={form.name}
              disabled={saving}
              onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
              placeholder="例如：我的产品复盘专栏"
            />
          </StudioField>
          <StudioField label="一句话简介（可选）">
            <input
              className="studio-control"
              value={form.description}
              disabled={saving}
              onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
              placeholder="例如：面向 B 端产品经理的克制复盘口吻"
            />
          </StudioField>
          <StudioField
            label="风格系统提示词"
            help="发起改写、润色、对话或语义深审时，会作为写作风格要求自动注入。"
          >
            <textarea
              className="studio-control"
              data-testid="persona-prompt-input"
              rows={3}
              value={form.systemPrompt}
              disabled={saving}
              onChange={(e) => setForm((prev) => ({ ...prev, systemPrompt: e.target.value }))}
              placeholder="描述句式节奏、目标读者、语气风格与禁用套话…"
            />
          </StudioField>
          <StudioField
            label="文首导语片段（可选）"
            help="仅在你手动点击「插文首」时插入正文开头，不会自动改动原文。"
          >
            <textarea
              className="studio-control"
              data-testid="persona-header-input"
              rows={2}
              value={form.headerSnippet}
              disabled={saving}
              onChange={(e) => setForm((prev) => ({ ...prev, headerSnippet: e.target.value }))}
              placeholder="例如：> 导读：本文拆解一线实战经验，约需 4 分钟。"
            />
          </StudioField>
          <StudioField
            label="文末引导片段（可选）"
            help="仅在你手动点击「插文末」时插入正文结尾，不会自动改动原文。"
          >
            <textarea
              className="studio-control"
              data-testid="persona-footer-input"
              rows={2}
              value={form.footerSnippet}
              disabled={saving}
              onChange={(e) => setForm((prev) => ({ ...prev, footerSnippet: e.target.value }))}
              placeholder="例如：---&#10;如果这篇内容对你有帮助，欢迎在评论区聊聊你的实践。"
            />
          </StudioField>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={form.isDefault}
              disabled={saving}
              onChange={(e) => setForm((prev) => ({ ...prev, isDefault: e.target.checked }))}
            />
            设为新建会话的默认写作人设
          </label>
          <div className="studio-dialog-footer">
            <button
              type="button"
              className="studio-button studio-button-small"
              disabled={saving}
              onClick={onClose}
            >
              关闭
            </button>
            <button
              type="submit"
              data-testid="persona-save-btn"
              className="studio-button studio-button-primary studio-button-small"
              disabled={saving}
            >
              {saving ? "保存中…" : form.id ? "更新人设" : "保存自定义人设"}
            </button>
          </div>
        </form>
      </div>
    </StudioDialog>
  );
}
