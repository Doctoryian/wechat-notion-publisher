"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { updatePreferences } from "@/lib/draft-library";
import type { CreatorPreferences } from "@/lib/creator-preferences";
import { Check, Flower2, Loader2, Palette, SlidersHorizontal, Sparkles, Star } from "lucide-react";
import { Segmented, StudioField } from "../workbench-ui";
import type { ThemeSummaryView } from "./preview-publish-pane";
import { apiJson } from "@/lib/client-api";
import type { LocalDraft } from "@/lib/types";
import { ThemeMotifs } from "./theme-motifs";

const THEME_SAMPLE_MARKDOWN = [
  "# 主题样稿标题",
  "",
  "## 二级小节样式",
  "",
  "> 重点引用与阅读节奏预览，统一由本机同一渲染器生成。",
  "",
  "- 列表条目样式示例",
  "",
  "```ts",
  "const ok = true;",
  "```",
].join("\n");

// Session-level on-demand cache for the shared synthetic sample.
const themeCardHtmlCache = new Map<string, string>();

function buildCardSrcDoc(html: string): string {
  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none'; img-src 'none'; form-action 'none'; frame-src 'none'; font-src 'none';";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body{margin:0;padding:0;background:#fff;overflow:hidden;}body{padding:10px;transform:scale(0.58);transform-origin:top left;width:172%;}</style></head><body>${html}</body></html>`;
}

/**
 * Visual theme card gallery (A2):
 * - Renders the built-in themes on demand using the exact same `POST /api/render`
 *   pipeline with ONE identical synthetic sample Markdown, cached for reuse.
 * - Preserves custom CSS themes and primary color / font size controls.
 */
export function ThemeCardGallery({
  activeDraft,
  themes,
  onPatchDraft,
  onOpenLayout,
  onInsertMotif,
}: {
  activeDraft: LocalDraft;
  themes: ThemeSummaryView[];
  onPatchDraft: (patch: Partial<LocalDraft>) => void;
  onOpenLayout?: () => void;
  onInsertMotif: (file: File, label: string) => void;
}) {
  const isHtml = activeDraft.activeMode === "html";
  const [panel, setPanel] = useState<"themes" | "motifs" | "adjust">("themes");
  const sampleRequest = useRef<AbortController | null>(null);
  const [filter, setFilter] = useState("");
  const [favorites, setFavorites] = useState<string[] | null>(null);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [savingFavorite, setSavingFavorite] = useState(false);
  const [preferenceError, setPreferenceError] = useState("");
  useEffect(() => {
    let active = true;
    void apiJson<{ creatorPreferences: CreatorPreferences }>("/api/settings").then((res) => {
      if (!active) return;
      if (!res.ok) throw new Error("无法读取设置");
      setFavorites(res.data.creatorPreferences.favoriteThemes);
    }).catch(() => { if (active) setPreferenceError("未能读取收藏，仍可正常使用主题。"); });
    return () => { active = false; };
  }, []);
  async function toggleFavorite() {
    if (!favorites || savingFavorite) return;
    setSavingFavorite(true); setPreferenceError("");
    const id = activeDraft.themeId;
    try {
      const next = await updatePreferences({ favoriteThemes: favorites.includes(id)
        ? favorites.filter((value) => value !== id) : [...favorites, id] });
      setFavorites(next.favoriteThemes);
    } catch {
      setPreferenceError("收藏保存失败，请稍后重试。");
    } finally { setSavingFavorite(false); }
  }
  function matches(theme: ThemeSummaryView) {
    return (!favoritesOnly || favorites?.includes(theme.id)) &&
      (theme.name + " " + theme.description).toLowerCase().includes(filter.trim().toLowerCase());
  }
  const builtinThemes = useMemo(
    () => themes.filter((t) => !String(t.id).startsWith("custom_")),
    [themes]
  );
  const customThemes = useMemo(
    () => themes.filter((t) => String(t.id).startsWith("custom_")),
    [themes]
  );

  const [renderedMap, setRenderedMap] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const [k, v] of themeCardHtmlCache.entries()) init[k] = v;
    return init;
  });
  const [loadingIds, setLoadingIds] = useState<Record<string, boolean>>({});
  const [failedIds, setFailedIds] = useState<string[]>([]);

  const loadMissingSamples = useCallback(() => {
    sampleRequest.current?.abort();
    const request = new AbortController();
    sampleRequest.current = request;
    const missing = builtinThemes.filter((theme) => !themeCardHtmlCache.has(theme.id));
    setFailedIds([]);
    setLoadingIds(Object.fromEntries(missing.map((theme) => [theme.id, true])));

    void Promise.all(
      missing.map(async (theme) => {
        const res = await apiJson<{ html?: string }>("/api/render", {
          method: "POST",
          signal: request.signal,
          body: JSON.stringify({
            action: "render_markdown",
            markdown: THEME_SAMPLE_MARKDOWN,
            themeId: theme.id,
            primaryColor: theme.defaultPrimaryColor,
            fontSize: theme.defaultFontSize,
          }),
        }).catch(() => null);
        if (request.signal.aborted) return;
        const cardHtml = res?.ok ? res.data.html : undefined;
        if (cardHtml) {
          themeCardHtmlCache.set(theme.id, cardHtml);
          setRenderedMap((prev) => ({ ...prev, [theme.id]: cardHtml }));
        } else {
          setFailedIds((prev) => [...prev, theme.id]);
        }
        setLoadingIds((prev) => {
          const next = { ...prev };
          delete next[theme.id];
          return next;
        });
      })
    );
  }, [builtinThemes]);

  useEffect(() => {
    loadMissingSamples();
    return () => sampleRequest.current?.abort();
  }, [loadMissingSamples]);

  return (
    <div className="theme-workspace" data-testid="theme-settings-panel">
      <div className="theme-sections">
        <Segmented<"themes" | "motifs" | "adjust">
          label="排版工具"
          current={panel}
          onSelect={setPanel}
          items={[
            { id: "themes", label: "主题", icon: Palette, controls: "theme-styles", testId: "show-themes" },
            { id: "motifs", label: "图案", icon: Flower2, controls: "theme-shapes", testId: "show-motifs" },
            { id: "adjust", label: "微调", icon: SlidersHorizontal, controls: "theme-adjust", testId: "show-adjust" },
          ]}
        />
      </div>
      <div id="theme-styles" className="wb-panel-scroll space-y-3" hidden={panel !== "themes"}>
        {isHtml && <p className="studio-note text-xs">当前是 HTML 精修模式。主题仅用于 Markdown，仍可在「图案」中插入静态图片。</p>}
        {onOpenLayout && <button type="button" className="studio-button studio-button-small w-full"
          data-testid="open-ai-layout" onClick={onOpenLayout}>
          <Sparkles size={14} aria-hidden="true" /> AI 排版与配图
        </button>}
        <div className="creator-stack">
          <input className="studio-control" type="search" placeholder="搜索主题名称、风格" aria-label="搜索主题"
            value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="creator-inline">
            <button type="button" className="studio-button studio-button-small" disabled={!favorites || savingFavorite}
              aria-pressed={favorites?.includes(activeDraft.themeId) ?? false} onClick={() => void toggleFavorite()}>
              <Star size={14} />{favorites?.includes(activeDraft.themeId) ? "取消收藏当前主题" : "收藏当前主题"}
            </button>
            <button type="button" className="studio-button studio-button-small" disabled={!favorites}
              aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(!favoritesOnly)}>{favoritesOnly ? "显示全部" : "只看收藏"}</button>
          </div>
          {failedIds.length > 0 && <div className="studio-note" data-tone="warn" role="status">
            <span>{failedIds.length} 个样稿未能预览，仍可选择主题。</span>
            <button type="button" className="studio-button studio-button-small" disabled={Object.keys(loadingIds).length > 0}
              onClick={loadMissingSamples}>重试样稿</button>
          </div>}
          {preferenceError && <p role="alert" className="studio-note" data-tone="warn">{preferenceError}</p>}
          {!themes.some(matches) && <p role="status" className="studio-muted text-xs">没有匹配的主题，请清空筛选或先收藏。</p>}
        </div>
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-slate-700">{builtinThemes.length} 套内置主题（同一样稿实渲染）</h3>
            <span className="studio-muted text-[11px]">{isHtml ? "仅浏览" : "点选即预览"}</span>
          </div>

          <div className="theme-card-grid" data-testid="theme-card-gallery">
            {builtinThemes.filter(matches).map((theme) => {
              const isSelected = !isHtml && activeDraft.themeId === theme.id;
              const html = renderedMap[theme.id];
              const isLoading = Boolean(loadingIds[theme.id]);
              return (
                <button
                  key={theme.id}
                  type="button"
                  className={`theme-card ${isSelected ? "is-selected" : ""}`}
                  data-testid={`theme-card-${theme.id}`}
                  aria-pressed={isSelected}
                  disabled={isHtml}
                  onClick={() =>
                    onPatchDraft({
                      themeId: theme.id,
                      themePrimaryColor: theme.defaultPrimaryColor,
                      themeFontSize: theme.defaultFontSize,
                    })
                  }
                >
                  <div className="theme-card-preview" aria-hidden="true">
                    {html ? (
                      <iframe
                        title={`${theme.name} 样式缩略预览`}
                        sandbox=""
                        tabIndex={-1}
                        srcDoc={buildCardSrcDoc(html)}
                      />
                    ) : (
                      <div className="theme-card-loading">
                        {!isLoading && failedIds.includes(theme.id) ? "样稿不可用" : <Loader2 size={14} className="animate-spin" />}
                      </div>
                    )}
                  </div>
                  <div className="theme-card-meta">
                    <div className="theme-card-title-row">
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        <span
                          className="theme-swatch-dot"
                          style={{ backgroundColor: theme.defaultPrimaryColor }}
                        />
                        <strong className="truncate">{favorites?.includes(theme.id) ? "★ " : ""}{theme.name}</strong>
                      </span>
                      {isSelected && (
                        <span className="theme-card-check" aria-hidden="true">
                          <Check size={12} aria-hidden="true" />
                        </span>
                      )}
                    </div>
                    <p className="theme-card-desc">{theme.description}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {customThemes.some(matches) && (
          <div className="wb-list-surface space-y-2">
            <h3>已保存的自定义 CSS 主题</h3>
            <div className="space-y-1.5">
              {customThemes.filter(matches).map((theme) => {
                const isSelected = !isHtml && activeDraft.themeId === theme.id;
                return (
                  <button
                    key={theme.id}
                    type="button"
                    className={`studio-button studio-button-small w-full justify-between ${isSelected ? "studio-button-active" : ""}`}
                    aria-pressed={isSelected}
                    disabled={isHtml}
                    onClick={() =>
                      onPatchDraft({
                        themeId: theme.id,
                        themePrimaryColor: theme.defaultPrimaryColor,
                        themeFontSize: theme.defaultFontSize,
                      })
                    }
                  >
                    <span className="inline-flex items-center gap-1.5 truncate">
                      <span
                        className="theme-swatch-dot"
                        style={{ backgroundColor: theme.defaultPrimaryColor }}
                      />
                      <span className="truncate">{theme.name}</span>
                    </span>
                    {isSelected && <Check size={13} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
      <div id="theme-shapes" className="wb-panel-scroll" hidden={panel !== "motifs"}>
        <ThemeMotifs onInsert={onInsertMotif} />
      </div>
      <div id="theme-adjust" className="wb-panel-scroll space-y-3" hidden={panel !== "adjust"}>
        {isHtml && <p className="studio-note text-xs">主色、字号与脚注只作用于 Markdown，HTML 内联样式保持不变。</p>}
        <fieldset className="wb-list-surface wb-appearance-controls" disabled={isHtml}>
          <h3>微调主色与字号</h3>
          <div className="wb-appearance-inline">
            <StudioField label="主色">
              <input
                className="studio-control"
                type="color"
                aria-label="排版主色"
                value={activeDraft.themePrimaryColor}
                onChange={(e) => onPatchDraft({ themePrimaryColor: e.target.value })}
              />
            </StudioField>
            <StudioField label="字号（12–22px）">
              <input
                className="studio-control"
                type="number"
                aria-label="正文字号"
                min={12}
                max={22}
                value={activeDraft.themeFontSize}
                onChange={(e) => onPatchDraft({ themeFontSize: Number(e.target.value) || 15 })}
              />
            </StudioField>
          </div>
          <label className="flex items-start gap-2 pt-2 border-t border-slate-200/80 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5"
              data-testid="toggle-external-links-footnotes"
              checked={Boolean(activeDraft.externalLinksAsFootnotes)}
              onChange={(e) =>
                onPatchDraft({ externalLinksAsFootnotes: e.target.checked })
              }
            />
            <span className="space-y-0.5">
              <strong className="block text-slate-800">外链自动转文末脚注（Markdown）</strong>
              <span className="block studio-muted">
                普通订阅号正文外链会被微信剥离；开启后将非微信域外链转为正文角标 [1] 并在文末列出完整网址。
              </span>
            </span>
          </label>
          <p className="studio-muted text-xs">
            所有主题均经本机同一渲染器生成内联样式，修改即时同步至常驻手机预览。
          </p>
        </fieldset>
      </div>
    </div>
  );
}
