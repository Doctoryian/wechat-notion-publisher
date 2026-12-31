"use client";

import { StudioDialog } from "../workbench-ui";
import { readableTime } from "@/lib/draft-library";
import type { ImportedDraftLink } from "@/lib/types";

export function NotionImportDialog({ draft, onOpen, onCopy, onCancel }: {
  draft: ImportedDraftLink; onOpen: () => void; onCopy: () => void; onCancel: () => void;
}) {
  return <StudioDialog eyebrow="Notion 导入" title={draft.trashed ? "原稿在回收站" : "这个页面已经导入过"} onDismiss={onCancel}>
    <div className="creator-stack">
      <strong className="break-all">{draft.title || "无标题文章"}</strong>
      <p className="studio-muted">本机最后编辑：{readableTime(draft.updatedAt)}</p>
      <p>{draft.trashed ? "可先在回收站恢复原稿。" : "打开已有稿会保留你的本机修改。"}
        重新导入将读取 Notion 最新内容，生成独立副本，不覆盖原稿，也不向 Notion 回写。</p>
    </div>
    <div className="studio-dialog-footer">
      <button type="button" className="studio-button studio-button-ghost" onClick={onCancel}>取消</button>
      <button type="button" className="studio-button" onClick={onCopy}>导入最新版为本地副本</button>
      <button type="button" className="studio-button studio-button-primary" onClick={onOpen}>{draft.trashed ? "前往回收站" : "打开已有稿"}</button>
    </div>
  </StudioDialog>;
}
