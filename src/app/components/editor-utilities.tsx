"use client";

import Image from "next/image";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, Focus, History, Images, Keyboard, ListTree, Search, X } from "lucide-react";
import { apiJson } from "@/lib/client-api";
import { documentOutline, findLiteral, MATCH_LIMIT, writingStats } from "@/lib/editor-utilities";
import type { LocalDraft } from "@/lib/types";
import { StudioDialog } from "../workbench-ui";
import { VersionsDialog } from "./draft-safety-dialog";
import type { MarkdownEditorHandle } from "./markdown-editor-surface";

type Media = { id: string; mimeType: string; byteSize: number; createdAt: string };

function MediaLibrary({ onClose, onInsert }: { onClose: () => void; onInsert: (ref: string) => boolean }) {
  const [state, setState] = useState<{ items: Media[]; hasMore: boolean } | null>(null);
  const [error, setError] = useState("");
  const [request, setRequest] = useState({ page: 1 });
  const page = request.page;
  useEffect(() => {
    let active = true;
    setState(null); setError("");
    void apiJson<{ items: Media[]; hasMore: boolean }>("/api/assets", {
      method: "POST", body: JSON.stringify({ action: "list", page: request.page }),
    }).then((res) => {
      if (!active) return;
      if (res.ok) setState(res.data);
      else setError("未能读取素材库。");
    }).catch(() => { if (active) setError("无法连接本机素材库。"); });
    return () => { active = false; };
  }, [request]);
  return <StudioDialog title="本机素材库" eyebrow="插入到当前光标" onDismiss={onClose}>
    <div className="creator-stack">
      <p className="studio-muted">复用已上传或导入的本机图片，不会再次上传到微信。</p>
      {error && <p className="studio-note" data-tone="danger" role="alert">{error}
        <button type="button" className="studio-button" onClick={() => setRequest({ page })}>重试</button></p>}
      {!state ? !error && <p>正在读取…</p> : !state.items.length ? <p>还没有图片。可先使用「插图」或粘贴一张本地图片。</p> :
        <div className="creator-media">
          {state.items.map((item, index) => <button type="button" key={item.id} aria-label={"插入素材 " + (index + 1)}
            onClick={() => { if (onInsert("asset://" + item.id)) onClose(); else setError("此处不能插图，请回到正文文本位置再试。"); }}>
            <Image width={160} height={105} unoptimized src={"/api/assets/" + item.id} alt={"素材 " + (index + 1)} />
            <span>{item.mimeType.split("/")[1].toUpperCase()} · {Math.max(1, Math.round(item.byteSize / 1024))} KB</span>
          </button>)}
        </div>}
      <div className="creator-row">
        <button type="button" className="studio-button studio-button-small" disabled={page === 1} onClick={() => setRequest({ page: page - 1 })}>上一页</button>
        <span>第 {page} 页</span>
        <button type="button" className="studio-button studio-button-small" disabled={!state?.hasMore} onClick={() => setRequest({ page: page + 1 })}>下一页</button>
      </div>
    </div>
  </StudioDialog>;
}

type Tool = "find" | "outline" | "history" | "media" | "help";
type EditorRef = RefObject<MarkdownEditorHandle | null>;

function FindBar({ text, editor, onClose }: { text: string; editor: EditorRef; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [exact, setExact] = useState(false);
  const [index, setIndex] = useState(0);
  const [message, setMessage] = useState("");
  const revealRequested = useRef(false);
  const matches = useMemo(() => findLiteral(text, query, exact), [text, query, exact]);
  const limited = matches.length > MATCH_LIMIT;
  const active = Math.min(index, Math.max(matches.length - 1, 0));
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    // Updating the draft must not pull a typing cursor back to the first match.
    if (!revealRequested.current) return;
    revealRequested.current = false;
    if (matches[active]) editor.current?.revealRange(matches[active]);
  }, [active, matches, editor]);
  function step(direction: number) {
    if (!matches.length) return;
    setMessage("");
    const next = (active + direction + matches.length) % matches.length;
    setIndex(next);
    editor.current?.revealRange(matches[next]);
  }
  function replace(all: boolean) {
    if (!matches.length || limited) return;
    const ranges = all ? matches : [matches[active]];
    if (!editor.current?.replaceMatches(text, ranges, replacement)) {
      setMessage("正文已变更或正在输入，请重试。");
      return;
    }
    setMessage("已替换 " + ranges.length + " 处，可撤销。");
    setIndex(0);
    editor.current.focus();
  }
  return <div className="creator-find">
    <div className="creator-inline">
      <input ref={input} className="studio-control" placeholder="查找正文" aria-label="查找正文" maxLength={256} value={query}
        onChange={(e) => { revealRequested.current = true; setQuery(e.target.value); setIndex(0); setMessage(""); }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }} />
      <span role="status">{limited ? "匹配过多，请缩小范围" : matches.length ? (active + 1) + " / " + matches.length : "0 / 0"}</span>
      <button type="button" className="studio-button studio-button-small" aria-pressed={exact} title="区分大小写" onClick={() => { revealRequested.current = true; setExact(!exact); setIndex(0); setMessage(""); }}>Aa</button>
      <button type="button" className="studio-button studio-icon-button" aria-label="上一处" disabled={!matches.length} onClick={() => step(-1)}><ChevronUp size={15} /></button>
      <button type="button" className="studio-button studio-icon-button" aria-label="下一处" disabled={!matches.length} onClick={() => step(1)}><ChevronDown size={15} /></button>
      <button type="button" className="studio-button studio-icon-button" aria-label="关闭查找" onClick={onClose}><X size={14} /></button>
    </div>
    <div className="creator-inline">
      <input className="studio-control" placeholder="替换为" aria-label="替换为" value={replacement} maxLength={500}
        onChange={(e) => setReplacement(e.target.value)} />
      <button type="button" className="studio-button studio-button-small" disabled={limited || !matches.length} onClick={() => replace(false)}>替换</button>
      <button type="button" className="studio-button studio-button-small" disabled={limited || !matches.length} onClick={() => replace(true)}>全部替换</button>
      {message && <span role="status">{message}</span>}
    </div>
  </div>;
}

export function EditorUtilities({ draft, editor, focus, toggleFocus, onInsert, session, pending, warning, onCopy }: {
  draft: LocalDraft; editor: EditorRef; focus: boolean; toggleFocus: () => void;
  onInsert: (ref: string) => boolean; session: string; pending: boolean; warning: string; onCopy: (id: string) => void;
}) {
  const [tool, setTool] = useState<Tool | null>(null);
  const text = draft.activeMode === "markdown" ? draft.markdown : draft.htmlRefined ?? "";
  const outline = useMemo(() => tool === "outline" ? documentOutline(text, draft.activeMode) : [], [tool, text, draft.activeMode]);
  useEffect(() => {
    function keydown(e: KeyboardEvent) {
      if (e.isComposing || e.defaultPrevented || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape" && tool === "find") {
        e.preventDefault(); e.stopPropagation(); setTool(null); editor.current?.focus();
      } else if (e.key === "Escape" && focus) {
        e.preventDefault(); e.stopPropagation(); toggleFocus();
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f" &&
          document.getElementById("editor-write-pane")?.getClientRects().length) {
        if ((e.target as Element | null)?.closest?.("aside, .editor-pane-preview")) return;
        e.preventDefault();
        if (e.shiftKey) toggleFocus();
        else {
          setTool("find");
          document.querySelector<HTMLInputElement>(".creator-find input")?.select();
        }
      }
    }
    // The slash menu owns window capture; a dialog or IME gets first refusal.
    // Run before CM's Escape (collapse selection) when Find/Focus owns the key.
    document.addEventListener("keydown", keydown, true);
    return () => document.removeEventListener("keydown", keydown, true);
  }, [focus, toggleFocus, tool, editor]);

  const close = () => setTool(null);
  return <>
    <fieldset className="creator-tools" aria-label="写作辅助">
      <button type="button" aria-pressed={focus} title="切换专注模式 Ctrl+Shift+F" onClick={toggleFocus}><Focus size={14} />{focus ? "退出专注" : "专注"}</button>
      <button type="button" onClick={() => setTool("outline")}><ListTree size={14} />目录</button>
      <button type="button" aria-pressed={tool === "find"} onClick={() => setTool(tool === "find" ? null : "find")}><Search size={14} />查找替换</button>
      <button type="button" onClick={() => setTool("media")}><Images size={14} />素材库</button>
      <button type="button" onClick={() => setTool("history")}><History size={14} />{pending ? "待恢复" : "历史"}</button>
      <button type="button" onClick={() => setTool("help")} aria-label="键盘快捷键" title="键盘快捷键"><Keyboard size={16} /></button>
    </fieldset>
    {warning && <p className="studio-note" role="alert" data-tone="danger">{warning}</p>}
    {pending && <div className="studio-note creator-inline" data-tone="warn" role="status">发现其他窗口未保存的输入。
      <button type="button" className="studio-button studio-button-small" onClick={() => setTool("history")}>查看恢复快照</button></div>}
    {tool === "find" && <FindBar text={text} editor={editor} onClose={close} />}
    {tool === "media" && <MediaLibrary onClose={close} onInsert={onInsert} />}
    {tool === "history" && <VersionsDialog draftId={draft.id} currentSession={session} onClose={close}
      onCopied={(id) => { close(); onCopy(id); }} />}
    {tool === "outline" && <StudioDialog title="文章目录" eyebrow="跳转到正文位置" onDismiss={close}>
      <div className="creator-stack">
        {!outline.length && <p>还没有标题。使用{draft.activeMode === "markdown" ? " # 加空格" : " h1–h6 标签"}添加章节。</p>}
        {outline.map((item) => <button type="button" key={item.line + ":" + item.title + ":" + item.level} className="creator-version" style={{ paddingLeft: 8 + item.level * 10 }}
          onClick={() => { close(); requestAnimationFrame(() => editor.current?.jumpToLine(item.line, 1, 0)); }}>
          <span>{item.title}</span><time>第 {item.line} 行</time>
        </button>)}
      </div>
    </StudioDialog>}
    {tool === "help" && <StudioDialog title="键盘快捷键" eyebrow="写作辅助" onDismiss={close}>
      <div className="creator-stack">
        {[["保存", "Ctrl + S"], ["查找与替换", "Ctrl + F"], ["下一处 / 上一处", "Enter / Shift + Enter"],
          ["切换专注", "Ctrl + Shift + F"], ["撤销 / 重做", "Ctrl + Z / Ctrl + Y"], ["段落命令（Markdown）", "/"],
          ["关闭面板或退出专注", "Esc"]].map(([label, key]) => <p className="creator-row" key={label}>{label}<kbd>{key}</kbd></p>)}
      </div>
    </StudioDialog>}
  </>;
}

export function WritingStats({ draft }: { draft: LocalDraft }) {
  const text = draft.activeMode === "markdown" ? draft.markdown : draft.htmlRefined ?? "";
  const stats = useMemo(() => writingStats(text, draft.activeMode), [text, draft.activeMode]);
  return <span data-testid="writing-stats">约 {stats.words} 字 · {stats.minutes} 分钟阅读</span>;
}
