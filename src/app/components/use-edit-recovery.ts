"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { libraryAction } from "@/lib/draft-library";
import type { LocalDraft } from "@/lib/types";

/** Same draft can be open in several windows. Never share an edit counter across them. */
export function useEditRecovery(draftId: string) {
  const [session] = useState(() => crypto.randomUUID());
  const [warning, setWarning] = useState("");
  const [pending, setPending] = useState(false);
  const lastSent = useRef(0);
  const latest = useRef<{ content: LocalDraft; seq: number } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(() => {
    void libraryAction<{ recoveries: { session: string }[] }>("versions", { draftId })
      .then(({ recoveries }) => setPending(recoveries.some((item) => item.session !== session)))
      .catch(() => setWarning("暂时无法检查上次未保存的输入。"));
  }, [draftId, session]);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const item = latest.current;
    if (!item || item.seq <= lastSent.current) return;
    lastSent.current = item.seq;
    const { content, seq } = item;
    const { title, author, digest, coverAssetId, markdown, htmlRefined, activeMode,
      themeId, themePrimaryColor, themeFontSize, externalLinksAsFootnotes } = content;
    void libraryAction("checkpoint", { draftId: content.id, seq, session, baseRevision: content.revision,
      content: { title, author, digest, coverAssetId, markdown, htmlRefined, activeMode, themeId,
        themePrimaryColor, themeFontSize, externalLinksAsFootnotes },
    }).then(() => {
      if (lastSent.current === seq) setWarning("");
    }).catch(() => {
      if (latest.current?.seq === seq) setWarning("恢复快照写入失败，请手动保存后再离开。");
    });
  }, [session]);

  const capture = useCallback((content: LocalDraft, seq: number) => {
    latest.current = { content, seq };
    // A throttle, not a debounce: continuous typing must also produce checkpoints.
    timer.current ??= setTimeout(flush, 400);
  }, [flush]);

  const retire = useCallback((id: string, seq: number) => {
    if (latest.current && latest.current.seq <= seq) latest.current = null;
    if (!lastSent.current) return;
    void libraryAction("retire_checkpoint", { draftId: id, session, seq }).then(() => {
      if (!latest.current) setWarning("");
    }).catch(() => setWarning("恢复快照未清理，稍后请在历史版本中核对。"));
  }, [session]);

  useEffect(() => {
    function whenHidden() { if (document.visibilityState === "hidden") flush(); }
    document.addEventListener("visibilitychange", whenHidden);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", whenHidden);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [flush]);
  return { session, pending, warning, capture, retire, refresh };
}
