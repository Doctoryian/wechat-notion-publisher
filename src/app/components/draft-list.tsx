"use client";

import { useEffect, useRef, useState } from "react";
import { Archive, Check, ChevronLeft, ChevronRight, Copy, Ellipsis, FolderOpen, History, Pencil, Pin, Plus, RotateCcw, Search, Tags, Trash2, X } from "lucide-react";
import { EMPTY_SEARCH, libraryAction, readableTime } from "@/lib/draft-library";
import type { DraftOperation, DraftSummary } from "@/lib/types";
import { EmptyState, StudioDialog, StudioField } from "../workbench-ui";
import { ArchiveDialog, VersionsDialog } from "./draft-safety-dialog";
import type { useDraftLibrary } from "./use-draft-library";

type Prompt = "actions" | "rename" | "organize" | "trash" | "history" | "archive";
type Library = ReturnType<typeof useDraftLibrary>;
let lastPosition: { key: string; offset: number } | undefined;

export function clearDraftScroll() {
  lastPosition = undefined;
}

export function DraftList({ library, onOpen, onCreate, creating }: {
  library: Library; onOpen: (id: string) => void; onCreate: () => void; creating: boolean;
}) {
  const { result, search, filter, loading, error, refresh } = library;
  const [checked, setChecked] = useState<string[]>([]);
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  const [targets, setTargets] = useState<DraftSummary[]>([]);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState<{ text: string; id?: string } | null>(null);
  const scroll = useRef<HTMLElement>(null);
  const key = JSON.stringify(search);
  const rows = result?.items ?? [];
  const selected = rows.filter((item) => checked.includes(item.id));
  const pages = Math.max(1, Math.ceil((result?.matching ?? 0) / search.pageSize));
  const current = result?.page ?? 1;
  const filtered = Boolean(search.query || search.source !== "all" || search.category || search.tag);

  useEffect(() => {
    setChecked([]);
    if (scroll.current && result) scroll.current.scrollTop = lastPosition?.key === key ? lastPosition.offset : 0;
  }, [key, result]);

  function open(id: string) {
    lastPosition = { key, offset: scroll.current?.scrollTop ?? 0 };
    onOpen(id);
  }
  function start(type: Prompt, items: DraftSummary[]) {
    setTargets(items);
    setTitle(items[0]?.title ?? "");
    setTags(items.length === 1 ? items[0].tags.join("，") : "");
    setCategory(items.length === 1 ? items[0].category : "");
    setProblem("");
    setPrompt(type);
  }

  async function manage(operation: DraftOperation, items: DraftSummary[], fields = {}) {
    if (busy) return;
    setBusy(true); setProblem(""); setNotice(null);
    try {
      const { count, copies } = await libraryAction<{ count: number; copies: string[] }>("manage", {
        operation, items: items.map(({ id, revision }) => ({ id, revision })), ...fields,
      });
      const messages = { trash: "已移入回收站", restore: "已恢复到文章库", organize: "已更新分类与标签",
        rename: "已重命名", copy: "已创建本地副本", pin: items.every((d) => d.pinned) ? "已取消置顶" : "已置顶" };
      setNotice({ text: messages[operation] + " · " + count + " 篇", id: copies.length === 1 ? copies[0] : undefined });
      setPrompt(null); setChecked([]); refresh();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "操作结果未确认，请刷新列表。");
    } finally { setBusy(false); }
  }

  function reset(trash = search.trash) {
    clearDraftScroll();
    setProblem(""); setNotice(null);
    filter({ ...EMPTY_SEARCH, pageSize: search.pageSize, trash });
  }

  const controls = (items: DraftSummary[]) => {
    const allPinned = items.every((d) => d.pinned);
    return search.trash ? (
      <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => void manage("restore", items)}>
        <RotateCcw size={15} />恢复
      </button>
    ) : <>
      {items.length === 1 && <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => start("rename", items)}><Pencil size={15} />重命名</button>}
      <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => void manage("copy", items)}><Copy size={15} />复制</button>
      <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => void manage("pin", items, { pinned: !allPinned })}><Pin size={15} />{allPinned ? "取消置顶" : "置顶"}</button>
      <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => start("organize", items)}><Tags size={15} />分类与标签</button>
      {items.length === 1 && <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => start("history", items)}><History size={15} />历史版本</button>}
      <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => start("archive", items)}><Archive size={15} />导出</button>
      <button type="button" className="studio-button studio-button-small creator-danger" disabled={busy} onClick={() => start("trash", items)}><Trash2 size={15} />移入回收站</button>
    </>;
  };

  return <div className="studio-card creator-library">
    <div className="creator-list-filters">
      <div className="wb-search">
        <Search size={15} aria-hidden="true" />
        <input type="search" className="studio-control" aria-label="搜索本地草稿" maxLength={256}
          placeholder="搜索标题、作者、摘要或标签" value={search.query} onChange={(e) => filter({ query: e.target.value })} />
      </div>
      <select className="studio-control" aria-label="按来源筛选本地草稿" value={search.source}
        onChange={(e) => filter({ source: e.target.value as typeof search.source })}>
        <option value="all">全部来源</option><option value="local">本地新建</option><option value="notion">Notion 导入</option>
      </select>
      {(["category", "tag"] as const).map((name) => {
        const options = name === "category" ? result?.categories : result?.tags;
        const label = name === "category" ? "分类" : "标签";
        return (options?.length || search[name]) ? <select key={name} aria-label={"按" + label + "筛选"} className="studio-control"
          value={search[name] || ""} onChange={(e) => filter({ [name]: e.target.value })}>
          <option value="">全部{label}</option>
          {[...new Set([...(options ?? []), search[name]])].filter(Boolean).map((value) => <option key={value} value={value}>{value}</option>)}
        </select> : null;
      })}
      {filtered && <button type="button" className="studio-button studio-button-ghost studio-button-small" onClick={() => reset()}>清空筛选</button>}
      <div className="creator-inline creator-list-actions">
        <button type="button" className="studio-button" disabled={busy} onClick={() => reset(!search.trash)}>
          {search.trash ? <><FolderOpen size={15} />返回在库文章</> : <><Trash2 size={15} />回收站 {result?.trashCount || ""}</>}
        </button>
        {!search.trash && !selected.length && <button type="button" className="studio-button" disabled={busy} onClick={() => start("archive", [])}><Archive size={15} />备份与导入</button>}
      </div>
    </div>
    {problem && !prompt && <div role="alert" className="studio-note" data-tone="danger">{problem}
      <button type="button" className="studio-button studio-button-small" onClick={() => { setProblem(""); refresh(); }}>刷新</button></div>}
    {notice && <div className="studio-note creator-inline" role="status">{notice.text}
      {notice.id && <button type="button" className="studio-button studio-button-small" onClick={() => open(notice.id!)}>打开副本</button>}
      <button type="button" aria-label="关闭通知" className="studio-button studio-icon-button studio-button-ghost" onClick={() => setNotice(null)}><X size={14} /></button>
    </div>}
    <div className="creator-list-bar">
      <label className="creator-inline">
        <input type="checkbox" aria-label="全选本页" disabled={!rows.length || busy || loading}
          checked={rows.length > 0 && selected.length === rows.length}
          onChange={(e) => setChecked(e.target.checked ? rows.map((d) => d.id) : [])} />
        {selected.length ? "已选 " + selected.length + " 篇" : (search.trash ? "回收站" : "本地文章") + " · " + (result?.matching ?? 0) + " 篇"}
      </label>
      {selected.length ? <div className="creator-inline">{controls(selected)}</div> :
        <nav className="creator-inline" aria-label="本地文章翻页">
          <button type="button" aria-label="上一页" className="studio-button studio-button-small" disabled={loading || current <= 1} onClick={() => filter({ page: current - 1 })}><ChevronLeft size={14} />上一页</button>
          <span aria-live="polite">{current} / {pages}</span>
          <button type="button" aria-label="下一页" className="studio-button studio-button-small" disabled={loading || current >= pages} onClick={() => filter({ page: current + 1 })}>下一页<ChevronRight size={14} /></button>
        </nav>}
    </div>
    {error ? <div role="alert" className="studio-note" data-tone="danger">{error}<button type="button" className="studio-button" onClick={refresh}>重试读取</button></div>
      : loading ? <p className="p-5 studio-muted" role="status">正在查找文章…</p>
      : rows.length ? <section className="creator-rows" ref={scroll} aria-label="本地文章列表">
        {rows.map((d) => <div className="creator-list-row" key={d.id} data-checked={checked.includes(d.id)}>
          <input type="checkbox" aria-label={"选择文章 " + (d.title || "无标题文章")} disabled={busy} checked={checked.includes(d.id)}
            onChange={(e) => setChecked(e.target.checked ? [...checked, d.id] : checked.filter((id) => id !== d.id))} />
          <button type="button" className="creator-list-open" data-draft-id={d.id} disabled={Boolean(search.trash)}
            onClick={() => open(d.id)}>
            <span className="creator-article">
              <strong>{d.pinned && <Pin size={13} aria-label="已置顶" />}{d.title || "无标题文章"}</strong>
              <span>{[d.sourceType === "local" ? "本地" : "Notion", d.category, ...d.tags.map((t) => "#" + t), d.author || d.digest].filter(Boolean).join(" · ")}</span>
            </span>
            <time>{readableTime(d.trashedAt || d.updatedAt)}</time>
          </button>
          {!search.trash && d.hasRecovery && <button type="button" className="studio-button studio-button-small" onClick={() => start("history", [d])}>待恢复</button>}
          {search.trash ? controls([d]) : <button type="button" className="studio-button studio-button-ghost studio-icon-button"
            aria-label={"管理文章 " + (d.title || "无标题文章")} onClick={() => start("actions", [d])}><Ellipsis size={18} /></button>}
        </div>)}
      </section> : <EmptyState icon={filtered ? Search : FolderOpen}
        title={filtered ? "没有匹配的稿件" : search.trash ? "回收站是空的" : "还没有本地稿件"}>
        {filtered ? <button type="button" className="studio-button" onClick={() => reset()}>清空筛选</button> : !search.trash &&
          <button type="button" className="studio-button" disabled={creating} onClick={onCreate}><Plus size={16} />新建空白文章</button>}
      </EmptyState>}
    {prompt === "archive" && <ArchiveDialog selection={targets.map(({ id, revision }) => ({ id, revision }))}
      onClose={() => setPrompt(null)} onImported={(count, firstId) => {
        setPrompt(null); reset(false); setNotice({ text: "已导入 " + count + " 篇本地文章", id: firstId });
      }} />}
    {prompt === "history" && <VersionsDialog draftId={targets[0].id} onClose={() => setPrompt(null)}
      onCopied={(id) => { setPrompt(null); setNotice({ text: "已恢复为本地副本", id }); refresh(); }} />}
    {prompt && prompt !== "archive" && prompt !== "history" && <StudioDialog
      title={{ actions: "管理文章", rename: "重命名", organize: "分类与标签", trash: "移入回收站？" }[prompt]}
      eyebrow={targets.length > 1 ? "已选 " + targets.length + " 篇" : targets[0]?.title || "无标题文章"}
      onDismiss={() => { setProblem(""); setPrompt(null); refresh(); }} busy={busy}>
      {problem && <p role="alert" className="studio-note mb-2" data-tone="danger">{problem}</p>}
      {prompt === "actions" ? <div className="creator-action-grid">{controls(targets)}</div> :
        <form className="creator-stack" onSubmit={(e) => {
          e.preventDefault();
          if (prompt === "rename") void manage("rename", targets, { title });
          if (prompt === "organize") void manage("organize", targets, { category, tags: tags.split(/[,，]/).filter((t) => t.trim()) });
          if (prompt === "trash") void manage("trash", targets);
        }}>
          {prompt === "rename" && <StudioField label="文章标题"><input className="studio-control" required value={title} maxLength={220} onChange={(e) => setTitle(e.target.value)} /></StudioField>}
          {prompt === "organize" && <>
            <StudioField label="分类"><input className="studio-control" list="existing-categories" value={category} maxLength={32} onChange={(e) => setCategory(e.target.value)} /></StudioField>
            <datalist id="existing-categories">{result?.categories.map((c) => <option key={c} value={c} />)}</datalist>
            <StudioField label="标签" help="逗号分隔，最多 12 个。留空会清除原有标签。"><input className="studio-control" value={tags} onChange={(e) => setTags(e.target.value)} /></StudioField>
            {targets.length > 1 && <label className="creator-inline"><input type="checkbox" required />替换所选文章原有的分类及全部标签</label>}
          </>}
          {prompt === "trash" && <p>从文章库移除这 {targets.length} 篇文章，保留正文、历史与对话。可以从回收站恢复，不影响线上内容。</p>}
          <div className="studio-dialog-footer">
            <button type="button" className="studio-button" disabled={busy} onClick={() => { setPrompt(null); setProblem(""); }}>取消</button>
            <button type="submit" className="studio-button studio-button-primary" disabled={busy}><Check size={15} />{prompt === "trash" ? "确认移入回收站" : "保存"}</button>
          </div>
        </form>}
    </StudioDialog>}
  </div>;
}
