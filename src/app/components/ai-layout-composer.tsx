"use client";

import Link from "next/link";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { StudioField } from "../workbench-ui";
import { apiJson } from "@/lib/client-api";
import { getAiTaskAvailability } from "@/lib/ai-presets";
import { transformCoverTo235 } from "@/lib/cover-image-client";
import type { AiCandidateRecord, AiProviderPublic, LocalDraft } from "@/lib/types";
import { buildIsolatedSnippetSrcDoc } from "./ai-copilot-pane";

type Placement = "none" | "cover" | "body_start";

async function generate(
  draft: LocalDraft, taskType: "layout_html" | "generate_cover",
  providerId: string, instruction: string, signal: AbortSignal
) {
  const res = await apiJson<{ candidate?: AiCandidateRecord; error?: string }>("/api/ai", {
    method: "POST",
    signal,
    body: JSON.stringify({
      draftId: draft.id, expectedRevision: draft.revision, taskType, providerId,
      instruction: instruction.trim() || undefined,
    }),
  });
  if (!res.ok || !res.data.candidate) throw new Error(res.data.error ?? "模型未返回可用候选。");
  return res.data.candidate;
}

const styleIdeas = [
  ["深度阅读", "留白清晰，标题分级，深绿细线与引语。保留原文、图片和链接，不改写事实。", "克制的纸张与钢笔静物，暖白纸纹、墨绿点缀，不含文字"],
  ["实用教程", "步骤编号清晰，代码与操作提示分区。保留每个步骤、代码、链接和图片。", "明亮书桌上的工具与笔记本，等距插画，留出裁切空间，不含文字"],
  ["生活随笔", "采用温暖杂志版式，少量小标题与引语，避免过多装饰，保留全部原文和图片。", "午后的窗边和一杯茶，暖色水彩，柔和留白，不含文字"],
];

export function AiLayoutComposer({ draft, dirty, providers, onApply, onNavigateSettings }: {
  draft: LocalDraft;
  dirty: boolean;
  providers: AiProviderPublic[];
  onApply: (candidate: AiCandidateRecord, payload: Record<string, unknown>) => Promise<boolean>;
  onNavigateSettings: (event: { preventDefault: () => void }) => void;
}) {
  const layoutModels = providers.filter((p) => p.hasApiKey && getAiTaskAvailability(p, "layout_html") !== "incompatible");
  const imageModels = providers.filter((p) => p.hasApiKey && getAiTaskAvailability(p, "generate_cover") !== "incompatible");
  const [layoutId, setLayoutId] = useState(() => layoutModels.find((p) => getAiTaskAvailability(p, "layout_html") === "assigned")?.id ?? "");
  const [imageId, setImageId] = useState("");
  const [layoutPrompt, setLayoutPrompt] = useState("");
  const [imagePrompt, setImagePrompt] = useState("");
  const [running, setRunning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [notice, setNotice] = useState("");
  const [layout, setLayout] = useState<AiCandidateRecord | null>(null);
  const [image, setImage] = useState<AiCandidateRecord | null>(null);
  const [wantLayout, setWantLayout] = useState(false);
  const [placement, setPlacement] = useState<Placement>("none");
  const abortRef = useRef<AbortController | null>(null);
  const currentRef = useRef({ draft, dirty });
  currentRef.current = { draft, dirty };
  useEffect(() => () => abortRef.current?.abort(), []);

  const layoutModel = layoutModels.find((p) => p.id === layoutId);
  const imageModel = imageModels.find((p) => p.id === imageId);
  const stale = layout !== null && (dirty || layout.draftId !== draft.id || layout.baseRevision !== draft.revision);

  function clearCandidates() {
    setLayout(null);
    setImage(null);
    setWantLayout(false);
    setPlacement("none");
  }

  async function generatePackage() {
    if (!layoutModel || (imageId && !imageModel) || dirty || abortRef.current || applying) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setNotice("");
    clearCandidates();
    try {
      const proposedLayout = await generate(draft, "layout_html", layoutModel.id, layoutPrompt, controller.signal);
      if (controller.signal.aborted) return;
      setLayout(proposedLayout);
      const current = currentRef.current;
      if (imageModel && (current.dirty || current.draft.id !== draft.id || current.draft.revision !== draft.revision)) {
        setNotice("稿件已变化，未请求配图。旧排版候选可参考但不能覆盖新版本。");
        return;
      }
      if (imageModel) {
        const proposedImage = await generate(draft, "generate_cover", imageModel.id, imagePrompt, controller.signal);
        if (!controller.signal.aborted) setImage(proposedImage);
      }
    } catch (err) {
      setNotice(controller.signal.aborted ? "已取消，稿件未改动。" : `${(err as Error).message} 已得到的候选仍可预览。`);
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  }

  async function applyPackage() {
    if (!layout || stale || applying || running || (!wantLayout && placement === "none")) return;
    setApplying(true);
    setNotice("");
    try {
      let assetId = placement !== "none" ? image?.assetId : undefined;
      if (assetId && placement === "cover" && image?.aspectMatch !== "exact") {
        assetId = await transformCoverTo235(assetId, "crop", layout.draftId);
      }
      if (placement !== "none" && !assetId) throw new Error("未找到有效的配图候选。");
      const applied = wantLayout ? await onApply(layout, {
        suggestedHtml: layout.suggestedHtml,
        replaceExistingHtml: draft.htmlRefined !== null,
        ...(assetId && { visual: { assetId, placement } }),
      }) : placement === "cover" && image ? await onApply(image, { assetId }) : false;
      if (applied) clearCandidates();
    } catch (err) {
      setNotice((err as Error).message || "无法确认应用结果，当前编辑仍保留。");
    } finally {
      setApplying(false);
    }
  }

  return (
    <div className="wb-panel-scroll space-y-3" data-testid="ai-layout-composer">
      <div className="studio-note" data-tone="warn">
        <div className="text-xs">
          <strong>生成前确认发送范围</strong>
          <p>点击生成时，排版模型收到当前正文的 HTML 与排版指令。仅选了题图模型才会另发一次生图请求（画面描述或文章标题）。两次请求各自可能计费，候选不会自动覆盖草稿。</p>
        </div>
      </div>
      <fieldset className="wb-list-surface space-y-2.5" disabled={running || applying}>
        <StudioField label="排版模型">
          <select className="studio-control" aria-label="排版方案的排版模型" value={layoutModel?.id ?? ""}
            onChange={(e) => setLayoutId(e.target.value)}>
            <option value="">请选择排版模型</option>
            {layoutModels.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.modelId}{p.taskRoles.length === 0 ? "（旧配置）" : ""}</option>)}
          </select>
        </StudioField>
        <fieldset className="creator-inline" aria-label="填入风格建议">
          {styleIdeas.map(([name, prompt, imageIdea]) => <button key={name} type="button"
            className="studio-button studio-button-small"
            onClick={() => {
              const customized = (layoutPrompt || imagePrompt) && !styleIdeas.some(([, style, image]) => style === layoutPrompt && image === imagePrompt);
              if (customized && !window.confirm("要用这套风格替换你已填写的排版与题图描述吗？")) return;
              setLayoutPrompt(prompt);
              setImagePrompt(imageIdea);
            }}>{name}</button>)}
        </fieldset>
        <p className="studio-muted text-xs">点选只填入建议，不调用模型。可在生成前修改。</p>
        <StudioField label="排版风格">
          <textarea className="studio-control" rows={2} value={layoutPrompt}
            onChange={(e) => setLayoutPrompt(e.target.value)} placeholder="例如：杂志风，保留原文，把重点做成浅色卡片" />
        </StudioField>
        <StudioField label="题图模型（可选）">
          <select className="studio-control" aria-label="排版方案的题图模型" value={imageModel?.id ?? ""}
            onChange={(e) => setImageId(e.target.value)}>
            <option value="">只排版，不生图</option>
            {imageModels.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.modelId}{p.taskRoles.length === 0 ? "（旧配置）" : ""}</option>)}
          </select>
        </StudioField>
        {imageModel && <StudioField label="插画描述（可选）">
          <input className="studio-control" value={imagePrompt}
            onChange={(e) => setImagePrompt(e.target.value)} placeholder="例如：书桌与绿植，扁平插画，不含文字" />
        </StudioField>}
      </fieldset>
      {!layoutModels.length && <Link className="studio-button" href="/settings#ai" onNavigate={onNavigateSettings}>先配置可用的 HTML 排版模型</Link>}
      {dirty && <p className="studio-muted text-xs">请先保存当前修改。</p>}
      <p className="studio-muted text-xs" role="status">{layoutModel ? imageModel ? "预计 2 次模型请求：排版和配图，分别计费。" : "预计 1 次排版请求，不生成图片。" : "需要先选择排版模型。"}</p>
      {running ? (
        <button type="button" className="studio-button" onClick={() => abortRef.current?.abort()}>取消本次生成</button>
      ) : (
        <button type="button" className="studio-button studio-button-primary" data-testid="generate-layout-package"
          disabled={!layoutModel || Boolean(imageId && !imageModel) || dirty || applying} onClick={() => void generatePackage()}>
          <Sparkles size={15} aria-hidden="true" /> 生成排版方案{imageModel ? "并配图" : ""}
        </button>
      )}
      {notice && <p className="studio-note text-xs" role="status">{notice}</p>}
      {layout && (
        <div className="wb-list-surface space-y-2.5" data-testid="layout-package-candidate">
          <h3>对照手机预览，选用候选</h3>
          <p className="studio-muted text-xs">基线 v{layout.baseRevision}；{draft.htmlRefined === null ? "排版将写入 HTML 精修" : "排版会替换现有 HTML 精修"}，原 Markdown 保留。</p>
          {stale && <p className="studio-note" data-tone="warn">稿件已编辑或保存为新版本；当前候选仅供参考，请重新生成。</p>}
          <iframe title="排版方案隔离预览" sandbox="" srcDoc={buildIsolatedSnippetSrcDoc(layout.suggestedHtml ?? "")}
            className="w-full h-44 rounded border border-slate-300 bg-white" />
          <label className="flex gap-2 text-xs">
            <input type="checkbox" data-testid="use-package-layout" checked={wantLayout} disabled={running || applying}
              onChange={(e) => {
                setWantLayout(e.target.checked);
                if (!e.target.checked && placement === "body_start") setPlacement("none");
              }} />{draft.htmlRefined === null ? "选用 HTML 排版" : "确认替换现有 HTML 精修"}
          </label>
          {image?.assetId && (
            <div>
              <Image unoptimized width={image.width || 320} height={image.height || 136}
                src={`/api/assets/${encodeURIComponent(image.assetId)}`} alt="方案题图候选"
                className="mb-2 w-full max-h-40 object-contain rounded" />
              <StudioField label="选用插画">
                <select className="studio-control" aria-label="方案插画用途" value={placement} disabled={running || applying}
                  onChange={(e) => setPlacement(e.target.value as Placement)}>
                  <option value="none">不使用这张图</option>
                  <option value="cover">设为封面（必要时自动居中裁剪）</option>
                  <option value="body_start" disabled={!wantLayout}>放在新 HTML 正文开头</option>
                </select>
              </StudioField>
            </div>
          )}
          <div className="flex gap-2 flex-wrap">
            <button type="button" className="studio-button studio-button-primary studio-button-small"
              data-testid="apply-layout-package" disabled={stale || applying || running || (!wantLayout && placement === "none")}
              onClick={() => void applyPackage()}>应用已选内容</button>
            <button type="button" className="studio-button studio-button-small" disabled={running || applying}
              onClick={clearCandidates}>放弃候选</button>
          </div>
        </div>
      )}
    </div>
  );
}
