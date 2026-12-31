"use client";

import { useEffect, useRef, useState } from "react";
import { EMPTY_SEARCH, libraryAction } from "@/lib/draft-library";
import type { DraftSearch, DraftSummaryPage } from "@/lib/types";

export function useDraftLibrary() {
  const [search, setSearch] = useState<DraftSearch>(EMPTY_SEARCH);
  const [result, setResult] = useState<DraftSummaryPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const previousQuery = useRef("");

  useEffect(() => {
    if (!ready) return;
    let active = true;
    setLoading(true);
    setError("");
    const delay = search.query && search.query !== previousQuery.current ? 180 : 0;
    const timer = setTimeout(() => {
      previousQuery.current = search.query;
      void libraryAction<DraftSummaryPage>("list_summaries", { ...search }).then((page) => {
        if (!active) return;
        setResult(page);
        setLoading(false);
      }).catch(() => {
        if (active) {
          setError("未能读取本机文章列表，原稿不受影响。");
          setLoading(false);
        }
      });
    }, delay);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [ready, search]);

  return { search, result, loading, error, ready, setSearch, setReady,
    refresh: () => setSearch((current) => ({ ...current })),
    filter: (patch: Partial<DraftSearch>) => setSearch((current) => ({ ...current, page: 1, ...patch })),
  };
}

export function useDailyBackup(enabled: boolean) {
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    function run() {
      if (document.visibilityState === "hidden") return;
      void libraryAction("daily_backup").then(() => {
        if (active) setError("");
      }).catch(() => {
        if (active) setError("今日自动备份未完成。请在文章库的「备份与导入」检查并手动导出。");
      });
    }
    const timer = setTimeout(run, 1800);
    const interval = setInterval(run, 60 * 60 * 1000);
    return () => { active = false; clearTimeout(timer); clearInterval(interval); };
  }, [enabled]);
  return enabled ? error : "";
}
