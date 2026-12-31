"use client";

import { useEffect, useRef, useState } from "react";
import { ArchiveRestore, Download, FileUp, History, ShieldCheck } from "lucide-react";
import { draftDownloadName, inspectDraftFile, libraryAction, readableTime, type FileImport } from "@/lib/draft-library";
import type { DraftSelection, LocalDraft } from "@/lib/types";
import { StudioDialog } from "../workbench-ui";

type Backup = { day: string; createdAt: string; count: number };
type ImportChoice = FileImport | { label: string; count: number; action: "restore_backup"; body: { day: string } };
type Archive = { format: string; version: number; articles: { title: string; markdown: string }[] };
type Version = { revision: number; savedAt: string; title: string; session?: string; seq?: number };

function download(file: string, contents: string, type: string) {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

type ArchiveDialogProps = { onClose: () => void } & (
  | { selection: DraftSelection[]; onImported: (count: number, firstId: string) => void }
  | { exportDraft: Pick<LocalDraft, "id" | "revision" | "title"> }
);

export function ArchiveDialog({ onClose, ...mode }: ArchiveDialogProps) {
  // A single-draft shortcut is export-only. Never fall back to an all-library export.
  const exporting = "exportDraft" in mode;
  const selection = exporting
    ? [{ id: mode.exportDraft.id, revision: mode.exportDraft.revision }]
    : mode.selection;
  const canImport = selection.length === 0;
  const [backups, setBackups] = useState<Backup[] | "error" | null>(null);
  const [dragging, setDragging] = useState(false);
  const previewHeading = useRef<HTMLElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [choice, setChoice] = useState<ImportChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!canImport || backups !== null) return;
    let active = true;
    void libraryAction<{ backups: Backup[] }>("backup_list").then((data) => {
      if (active) setBackups(data.backups);
    }).catch(() => {
      if (active) setBackups("error");
    });
    return () => { active = false; };
  }, [canImport, backups]);
  useEffect(() => {
    if (choice) previewHeading.current?.focus();
  }, [choice]);
  async function attempt(run: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(""); setNote("");
    try { await run(); } catch (err) {
      setError(err instanceof Error ? err.message : "请检查文件格式和可用空间。");
    } finally { setBusy(false); }
  }
  async function exportFile(markdown: boolean) {
    const result = await libraryAction<{ archive: Archive }>("export_archive", selection.length ? { items: selection } : {});
    if (!result.archive.articles.length) throw new Error("没有可导出的在库文章。请先新建、导入或恢复一篇文章。");
    const day = new Date().toLocaleDateString("sv-SE");
    const first = result.archive.articles[0];
    const name = draftDownloadName(result.archive.articles.length === 1 ? first.title : undefined, markdown, day);
    if (markdown) {
      download(name, first.markdown, "text/markdown;charset=utf-8");
    } else {
      download(name, JSON.stringify(result.archive), "application/json");
    }
    setNote("已请求下载，请确认文件已保存到安全位置。文件名：" + name);
  }
  function pick(files: File[]) {
    if (busy || !canImport) return;
    void attempt(async () => {
      if (files.length !== 1) throw new Error("请一次选择一个本地文件。");
      setChoice(await inspectDraftFile(files[0]));
    });
  }
  async function restore() {
    if (!choice || exporting || !canImport) return;
    if (choice.action === "import_text") {
      const result = await libraryAction<{ draft: LocalDraft }>("import_text", choice.body);
      mode.onImported(1, result.draft.id);
    } else {
      const result = await libraryAction<{ count: number; firstId: string }>(choice.action, choice.body);
      mode.onImported(result.count, result.firstId);
    }
  }
  return <StudioDialog title={canImport ? "备份与导入" : "导出稿件"} eyebrow="本机文章库" busy={busy} onDismiss={onClose}>
    <div className="creator-stack">
      {error && <p role="alert" className="studio-note" data-tone="danger">{error}</p>}
      {note && <p role="status" className="studio-note break-all">{note}</p>}
      {choice ? <>
        <strong className="break-all" ref={previewHeading} tabIndex={-1}>{choice.label}</strong>
        {choice.action !== "restore_backup" && <div>
          <p className="studio-muted mb-2">{choice.detail}</p>
          <pre className="creator-preview" data-testid="import-preview">{choice.preview}</pre>
        </div>}
        <p>将新增 {choice.count} 篇本地稿件。不覆盖已有文章，不关联 Notion 回写，也不会推送到微信。</p>
        <div className="studio-dialog-footer">
          <button type="button" className="studio-button" disabled={busy} onClick={() => {
            setChoice(null);
            setError("");
            window.requestAnimationFrame(() => fileInput.current?.focus());
          }}>取消</button>
          <button type="button" className="studio-button studio-button-primary" disabled={busy} onClick={() => void attempt(restore)}>
            <ArchiveRestore size={15} /> 确认导入为副本
          </button>
        </div>
      </> : <>
        {canImport && <label className="creator-import-zone" data-active={dragging}
          onDragOver={(event) => {
            event.preventDefault();
            if (!busy && event.dataTransfer.types.includes("Files")) {
              event.dataTransfer.dropEffect = "copy";
              setDragging(true);
            }
          }}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
          }}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            pick(Array.from(event.dataTransfer.files));
          }}>
          <strong><FileUp size={15} /> 选择或拖入一个文件</strong>
          <span className="studio-muted">Markdown / TXT（UTF-8，最多 8 MB）或工作台 JSON 稿件包（最多 64 MB）。确认前只预览。</span>
          <input ref={fileInput} className="studio-control" type="file" disabled={busy} accept=".json,.md,.markdown,.txt"
            aria-label="从文件导入" onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (files.length) pick(files);
            }} />
        </label>}
        <div className="creator-stack">
          {exporting ? (
            <strong className="break-all" data-testid="export-snapshot">
              {mode.exportDraft.title || "无标题文章"} · 已保存的 v{mode.exportDraft.revision}
            </strong>
          ) : <strong>导出{selection.length ? "所选 " + selection.length + " 篇" : "全部在库文章"}</strong>}
          <p className="studio-muted">稿件包含正文、精修 HTML、分类和引用的本地图片。不含回收站、历史、连接凭据和回写信息。文件未加密，请妥善保存。</p>
          {selection.length === 1 && <p className="studio-muted text-xs">
            Markdown 只导出源码，不包含图片文件或 HTML 精修内容。换机或完整保留排版请选择稿件包。
          </p>}
          <div className="creator-inline">
            <button type="button" className="studio-button studio-button-primary" disabled={busy} onClick={() => void attempt(() => exportFile(false))}>
              <Download size={15} /> 导出稿件包
            </button>
            {selection.length === 1 && <button type="button" className="studio-button" disabled={busy} onClick={() => void attempt(() => exportFile(true))}>仅导出 Markdown</button>}
          </div>
        </div>
        {canImport && <>
          <div className="creator-stack creator-divider">
            <strong><ShieldCheck size={15} /> 本机自动备份</strong>
            <p className="studio-muted">启用后每日首次使用时备份在库文章，保留最近 7 个备份日。换机前请另行导出稿件包。</p>
            {backups === "error" ? <div className="creator-row" role="alert">
              <span>未能读取自动备份。仍可手动导出。</span>
              <button type="button" className="studio-button studio-button-small" disabled={busy}
                onClick={() => setBackups(null)}>重新读取备份</button>
            </div> : !backups ? <p>正在读取…</p> : !backups.length ? <p>暂无可恢复的自动备份。</p> : backups.map((item) =>
              <div className="creator-row" key={item.day}>
                <span>{item.day} · {item.count} 篇</span>
                <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => setChoice({
                  label: item.day + " 自动备份", count: item.count, action: "restore_backup", body: { day: item.day },
                })}>恢复此备份</button>
              </div>)}
          </div>
        </>}
      </>}
    </div>
  </StudioDialog>;
}

export function VersionsDialog({ draftId, onClose, onCopied, currentSession }: {
  draftId: string; onClose: () => void; onCopied: (id: string) => void; currentSession?: string;
}) {
  const [records, setRecords] = useState<Version[] | null>(null);
  const [preview, setPreview] = useState<{ content: LocalDraft; version: Version } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void libraryAction<{ versions: Version[]; recoveries: Version[] }>("versions", { draftId }).then((data) => {
      if (active) setRecords([...data.recoveries.filter((r) => r.session !== currentSession), ...data.versions]);
    }).catch(() => { if (active) setError("未能读取历史，请关闭后重试。"); });
    return () => { active = false; };
  }, [draftId, currentSession]);

  async function choose(version: Version, copy = false) {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const args = { draftId, revision: version.revision, session: version.session, seq: version.seq };
      if (copy) {
        const { id } = await libraryAction<{ id: string }>("version_copy", args);
        onCopied(id);
      } else {
        const { content } = await libraryAction<{ content: LocalDraft }>("version_preview", args);
        setPreview({ version, content });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法恢复，请重试。");
    } finally { setBusy(false); }
  }

  return <StudioDialog title="历史版本与异常恢复" eyebrow="仅保存在本机" busy={busy} onDismiss={onClose}>
    <div className="creator-stack">
      {error && <p role="alert" className="studio-note" data-tone="danger">{error}</p>}
      {preview ? <>
        <strong className="break-all">{preview.content.title || "无标题文章"}</strong>
        <p>{readableTime(preview.version.savedAt)} · {preview.version.session ? "异常恢复快照" : "v" + preview.version.revision}</p>
        <pre className="creator-preview">{(preview.content.activeMode === "html" ? preview.content.htmlRefined : preview.content.markdown) || "（正文为空）"}</pre>
        <div className="studio-dialog-footer">
          <button type="button" className="studio-button" disabled={busy} onClick={() => setPreview(null)}>返回版本列表</button>
          <button type="button" className="studio-button studio-button-primary" disabled={busy}
            onClick={() => void choose(preview.version, true)}>恢复为本地副本</button>
        </div>
      </> : <>
        <p className="studio-muted">保留最近 30 个保存前版本。恢复只生成独立副本，不覆盖当前稿件。</p>
        {records === null ? !error && <p>正在读取…</p> : !records.length ? <p>暂无历史版本或待恢复的输入。</p> :
          records.map((record) => <button type="button" key={record.session || record.revision} disabled={busy}
            className="creator-version" onClick={() => void choose(record)}>
            <History size={16} /><span>{record.session ? "待恢复输入" : "v" + record.revision} · {record.title || "无标题文章"}</span>
            <time>{readableTime(record.savedAt)}</time>
          </button>)}
      </>}
    </div>
  </StudioDialog>;
}
