"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ClipboardList, X } from "lucide-react";
import {
  DraftLibraryPane,
  type NotionListItemView,
} from "../components/draft-library-pane";
import type { OnlineWechatDraftItem } from "../components/publish-dialogs";
import { StudioShellHeader } from "../components/studio-shell";
import { PublishingLog } from "../components/publishing-log";
import { clearDraftScroll, DraftList } from "../components/draft-list";
import { NotionImportDialog } from "../components/notion-import-dialog";
import { useDailyBackup, useDraftLibrary } from "../components/use-draft-library";
import { EMPTY_SEARCH, lastNotionSource, libraryAction, preferredAccount, readView, remember, rememberView, type LibraryTab } from "@/lib/draft-library";
import type { CreatorPreferences } from "@/lib/creator-preferences";
import { apiJson } from "@/lib/client-api";
import type {
  DraftSummary,
  ImportedDraftLink,
  NotionSourcePublic,
  WechatAccountPublic,
} from "@/lib/types";

type NotionPage = { items: NotionListItemView[]; index: number; cursors: (string | null)[] };
// Short-lived, in-memory only. A different source or changed connection cannot reuse these rows.
let cachedNotion: { source: string; updatedAt: string; page: NotionPage; status: string } | null = null;

export default function DraftsLibraryPage() {
  const router = useRouter();
  const [showLog, setShowLog] = useState(false);
  const [accounts, setAccounts] = useState<WechatAccountPublic[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [notionSources, setNotionSources] = useState<NotionSourcePublic[]>([]);
  const [selectedNotionId, setSelectedNotionId] = useState("");
  const library = useDraftLibrary();
  const { setReady, setSearch, ready, search } = library;
  const initialized = useRef(false);
  const bootRequest = useRef(0);
  const [backupEnabled, setBackupEnabled] = useState(false);
  const backupError = useDailyBackup(backupEnabled && Boolean(library.result?.total));

  const [bootstrapLoading, setBootstrapLoading] = useState(true);
  const [bootstrapError, setBootstrapError] = useState("");
  const [creatingDraft, setCreatingDraft] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{
    type: "info" | "success" | "error";
    text: string;
  } | null>(null);
  const [duplicate, setDuplicate] = useState<{
    draft: ImportedDraftLink; input: string; fromDatabase: boolean;
  } | null>(null);
  const [leftTab, setLeftTab] = useState<LibraryTab>("local");

  // Notion browser state
  const [notionStatusFilter, setNotionStatusFilter] = useState("");
  const [notionPage, setNotionPage] = useState<NotionPage | null>(null);
  const [notionPageUrl, setNotionPageUrl] = useState("");
  const [notionActivity, setNotionActivity] = useState<"list" | "import" | null>(null);
  const [notionListError, setNotionListError] = useState<{
    message: string;
    pageIndex: number;
  } | null>(null);
  const [notionImportError, setNotionImportError] = useState("");

  // Online WeChat draft box (read-only)
  const [onlineDrafts, setOnlineDrafts] = useState<OnlineWechatDraftItem[]>([]);
  const [onlineTotal, setOnlineTotal] = useState(0);
  const [onlineOffset, setOnlineOffset] = useState(0);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [onlineError, setOnlineError] = useState("");
  const [onlineLoaded, setOnlineLoaded] = useState(false);
  const onlineRequestRef = useRef(0);
  const notionListRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const navEpochRef = useRef(0);
  const leftTabRef = useRef<"local" | "notion" | "wechat">("local");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      navEpochRef.current += 1;
      notionListRequestRef.current += 1;
    };
  }, []);

  const loadBootstrap = useCallback(async () => {
    setBootstrapLoading(true);
    setBootstrapError("");
    const request = ++bootRequest.current;
    const settingsRes = await apiJson<{
      wechatAccounts: WechatAccountPublic[];
      notionSources: NotionSourcePublic[];
      creatorPreferences?: CreatorPreferences;
    }>("/api/settings").catch(() => null);
    if (!mountedRef.current || request !== bootRequest.current) return;

    if (settingsRes?.ok) {
      const { wechatAccounts, notionSources: sources, creatorPreferences } = settingsRes.data;
      setAccounts(wechatAccounts);
      setNotionSources(sources);
      setSelectedAccountId(preferredAccount(wechatAccounts)?.id ?? "");
      const source = sources.find((item) => item.id === lastNotionSource()) ?? sources[0];
      setSelectedNotionId(source?.id ?? "");
      setBackupEnabled(creatorPreferences?.autoBackup !== false);
      if (source && cachedNotion?.source === source.id && cachedNotion.updatedAt === source.updatedAt) {
        setNotionPage(cachedNotion.page);
        setNotionStatusFilter(cachedNotion.status);
      }
    } else {
      setBootstrapError("未能读取连接设置。仍可使用本地文章库。");
    }
    if (!initialized.current) {
      const saved = readView(settingsRes?.data?.creatorPreferences?.pageSize ?? 10);
      if (saved.reset) {
        clearDraftScroll();
        // Consume the explicit “全部文章” intent once. Back/reload must restore later filters.
        window.history.replaceState(window.history.state, "", "/drafts?tab=local");
      }
      leftTabRef.current = saved.tab;
      setLeftTab(saved.tab);
      setSearch(saved.search);
      setReady(true);
      initialized.current = true;
    }
    setBootstrapLoading(false);
  }, [setReady, setSearch]);

  useEffect(() => { void loadBootstrap(); }, [loadBootstrap]);
  useEffect(() => {
    if (ready) rememberView(leftTab, search);
  }, [ready, leftTab, search]);

  // Reconcile the current ten cached links against SQLite only. Never reload
  // Notion on tab/focus; a changed source invalidates its in-memory page.
  useEffect(() => {
    if (leftTab !== "notion" || !selectedNotionId) return;
    const source = notionSources.find((item) => item.id === selectedNotionId);
    let active = true;
    let epoch = 0;
    async function refreshLinks() {
      const cache = cachedNotion;
      if (!source || !cache || cache.source !== source.id || cache.updatedAt !== source.updatedAt) return;
      const page = cache.page;
      const request = ++epoch;
      const current = () => active && epoch === request && cachedNotion === cache && cache.page === page;
      try {
        const { links } = await libraryAction<{ links: Record<string, ImportedDraftLink> }>("local_notion_links", {
          sourceId: source.id, updatedAt: source.updatedAt, pageIds: page.items.map((item) => item.pageId),
        });
        if (!current()) return;
        cache.page = { ...page, items: page.items.map((item) => ({ ...item, existingDraft: links[item.pageId] })) };
        setNotionPage(cache.page);
        setDuplicate((choice) => {
          if (!choice?.fromDatabase || !page.items.some((item) => item.pageId === choice.input)) return choice;
          return links[choice.input] ? { ...choice, draft: links[choice.input] } : null;
        });
      } catch {
        if (!current()) return;
        cachedNotion = null;
        setNotionPage(null);
        setDuplicate(null);
        setNotionImportError("未能重新核对本机关联，请刷新页面，确认来源后重新拉取。");
      }
    }
    void refreshLinks();
    window.addEventListener("focus", refreshLinks);
    return () => { active = false; window.removeEventListener("focus", refreshLinks); };
  }, [leftTab, selectedNotionId, notionSources]);

  function selectTab(tab: LibraryTab) {
    navEpochRef.current += 1;
    leftTabRef.current = tab;
    setLeftTab(tab);
    setDuplicate(null);
    if (window.location.search) window.history.replaceState(window.history.state, "", "/drafts");
  }

  function openDraft(id: string) {
    navEpochRef.current += 1;
    router.push("/editor/" + encodeURIComponent(id));
  }

  async function handleCreateLocalDraft() {
    if (creatingDraft) return;
    const reqEpoch = ++navEpochRef.current;
    setCreatingDraft(true);
    setStatusBanner(null);
    try {
      const res = await apiJson<{ draft?: DraftSummary; error?: string }>("/api/drafts", {
        method: "POST",
        body: JSON.stringify({
          action: "create_blank",
        }),
      }).catch(() => null);
      if (!mountedRef.current || window.location.pathname !== "/drafts") {
        return;
      }
      if (!res?.ok || !res.data.draft) {
        setStatusBanner({
          type: "error",
          text: res?.data.error ?? "新建本地草稿失败，请重试。",
        });
        return;
      }
      const created = res.data.draft;
      library.refresh();
      if (navEpochRef.current === reqEpoch) {
        router.push(`/editor/${encodeURIComponent(created.id)}`);
      } else {
        setStatusBanner({
          type: "info",
          text: `已创建新本地草稿「${created.title}」（已加入文章库，未打断当前浏览）。`,
        });
      }
    } finally {
      if (mountedRef.current) {
        setCreatingDraft(false);
      }
    }
  }

  async function loadNotionList(pageIndex = 0) {
    if (!selectedNotionId || notionActivity || pageIndex < 0) return;
    const cursor = notionPage?.cursors[pageIndex];
    if (pageIndex > 0 && !cursor) return;
    const request = ++notionListRequestRef.current;
    setNotionActivity("list");
    setNotionListError(null);
    const res = await apiJson<{
      items?: NotionListItemView[];
      hasMore?: boolean;
      nextCursor?: string | null;
      error?: string;
    }>("/api/notion", {
      method: "POST",
      body: JSON.stringify({
        action: "list_database",
        sourceId: selectedNotionId,
        statusFilter: notionStatusFilter,
        startCursor: cursor,
      }),
    }).catch(() => null);
    if (!mountedRef.current || request !== notionListRequestRef.current) return;
    setNotionActivity(null);
    if (!res?.ok) {
      setNotionListError({
        pageIndex,
        message: res?.data?.error || "未收到工作台的列表响应，请检查本机服务后重试。",
      });
      return;
    }
    const { items, hasMore, nextCursor } = res.data ?? {};
    // Refresh and backward navigation can reuse a future cursor, but never an ancestor.
    const cursors = notionPage?.cursors.slice(0, pageIndex + 1) ?? [null];
    if (!Array.isArray(items) || typeof hasMore !== "boolean" ||
        (hasMore && (typeof nextCursor !== "string" || !nextCursor.trim() || cursors.includes(nextCursor)))) {
      setNotionListError({ pageIndex, message: "列表分页信息异常，请重新拉取。" });
      return;
    }
    // Only commit the new rows and cursor trail together, after a successful read.
    if (hasMore && nextCursor) cursors.push(nextCursor);
    const page = { items, index: pageIndex, cursors };
    setNotionPage(page);
    const source = notionSources.find((s) => s.id === selectedNotionId);
    if (source) cachedNotion = { source: source.id, updatedAt: source.updatedAt, page, status: notionStatusFilter };
  }

  async function importNotionPage(pageUrlOrId: string, fromDatabase: boolean, copyOfDraftId?: string) {
    if (!selectedNotionId || !pageUrlOrId.trim() || notionActivity) return;
    const reqEpoch = ++navEpochRef.current;
    setNotionActivity("import");
    setNotionImportError("");
    setDuplicate(null);
    setStatusBanner(null);
    const res = await apiJson<{ draft?: DraftSummary; existingDraft?: ImportedDraftLink; error?: string }>("/api/notion", {
      method: "POST",
      body: JSON.stringify({
        action: "import_page",
        sourceId: selectedNotionId,
        pageUrlOrId,
        fromDatabase,
        ...(copyOfDraftId ? { copyOfDraftId } : {}),
      }),
    }).catch(() => null);

    // Late response after user navigated away from `/drafts` must NEVER hijack current page.
    // The imported draft is already persisted in SQLite on the server.
    if (!mountedRef.current || window.location.pathname !== "/drafts") {
      return;
    }

    setNotionActivity(null);
    if (res?.status === 409 && res.data?.existingDraft) {
      if (navEpochRef.current === reqEpoch && leftTabRef.current === "notion") {
        setDuplicate({ draft: res.data.existingDraft, input: pageUrlOrId, fromDatabase });
      } else {
        setStatusBanner({ type: "info", text: "该 Notion 页面已有本地稿件，未重复导入。" });
      }
      return;
    }
    if (!res?.ok || !res.data?.draft) {
      const message = res?.data?.error || "未能确认导入结果，请先查看本地草稿，避免重复导入。";
      if (leftTabRef.current === "notion") {
        setNotionImportError(message);
      } else {
        setStatusBanner({ type: "error", text: `Notion 导入提示：${message}` });
      }
      return;
    }
    const created = res.data.draft;
    setDuplicate(null);
    if (!copyOfDraftId && notionPage && cachedNotion?.source === selectedNotionId) {
      const page = { ...notionPage, items: notionPage.items.map((item) =>
        item.pageId === pageUrlOrId ? { ...item, existingDraft: {
          id: created.id, title: created.title, updatedAt: created.updatedAt,
        } } : item) };
      cachedNotion.page = page;
      setNotionPage(page);
    }
    library.refresh();
    if (navEpochRef.current === reqEpoch && leftTabRef.current === "notion") {
      router.push(`/editor/${encodeURIComponent(created.id)}`);
    } else {
      setStatusBanner({
        type: "success",
        text: `已导入 Notion 草稿「${created.title}」（已存入本地文章库，未打断当前浏览）。`,
      });
    }
  }

  function resetNotionList() {
    cachedNotion = null;
    setDuplicate(null);
    notionListRequestRef.current += 1;
    setNotionPage(null);
    setNotionListError(null);
    setNotionImportError("");
    setNotionActivity(null);
  }

  const loadOnlineWechatDrafts = useCallback(
    async (offset = 0, accountId = selectedAccountId) => {
      if (!accountId) return;
      const request = ++onlineRequestRef.current;
      setOnlineLoading(true);
      setOnlineError("");
      const res = await apiJson<{
        items?: OnlineWechatDraftItem[];
        totalCount?: number;
        error?: string;
      }>(
        `/api/wechat/drafts?accountId=${encodeURIComponent(accountId)}&offset=${offset}&count=10`
      ).catch(() => null);
      if (onlineRequestRef.current !== request) return;
      setOnlineLoading(false);
      if (!res?.ok) {
        setOnlineError(res?.data.error ?? "读取线上草稿箱失败");
        return;
      }
      setOnlineDrafts(res.data.items ?? []);
      setOnlineTotal(res.data.totalCount ?? 0);
      setOnlineOffset(offset);
      setOnlineLoaded(true);
    },
    [selectedAccountId]
  );

  function changeAccount(accountId: string) {
    if (accountId === selectedAccountId) return;
    onlineRequestRef.current += 1;
    remember("wxpub_account", accountId);
    setSelectedAccountId(accountId);
    setOnlineDrafts([]);
    setOnlineTotal(0);
    setOnlineOffset(0);
    setOnlineError("");
    setOnlineLoading(false);
    setOnlineLoaded(false);
  }

  const selectedAccount = accounts.find((a) => a.id === selectedAccountId);

  return (
    <div className="studio min-h-screen">
      <StudioShellHeader
        activeNav="drafts"
        onNavigate={() => {
          navEpochRef.current += 1;
        }}
        rightSlot={accounts.length > 0 &&
          <label className="studio-target">
            <span>公众号</span>
            <select
              aria-label="选择目标公众号"
              className="studio-control"
              value={selectedAccountId}
              onChange={(e) => changeAccount(e.target.value)}
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}（{a.appIdMasked}）
                </option>
              ))}
            </select>
          </label>
        }
      />

      <main className="page-main">
        <header className="page-header">
          <div>
            <h1>文章库</h1>
            <p>搜索与筛选本地草稿、导入 Notion 页面，或只读查看线上草稿箱。</p>
          </div>
          <button type="button" className="studio-button studio-button-small" onClick={() => { navEpochRef.current += 1; setShowLog(true); }}><ClipboardList size={16} />推稿记录</button>
        </header>

        {backupError && <p className="studio-note mb-3" data-tone="warning" role="alert">{backupError}</p>}
        {bootstrapError && (
          <div className="studio-note mb-4 items-center justify-between" data-tone="danger" role="alert">
            <span>{bootstrapError}</span>
            <button
              type="button"
              className="studio-button studio-button-small"
              onClick={() => {
                void loadBootstrap();
                library.refresh();
              }}
            >
              重试读取
            </button>
          </div>
        )}

        {statusBanner && (
          <div
            className="studio-note mb-4 items-center justify-between"
            role="status"
            data-tone={statusBanner.type === "error" ? "danger" : statusBanner.type}
          >
            <span>{statusBanner.text}</span>
            <button
              type="button"
              className="studio-button studio-icon-button studio-button-small"
              aria-label="关闭通知"
              onClick={() => setStatusBanner(null)}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        )}

        <DraftLibraryPane
          leftTab={leftTab}
          onSelectLeftTab={selectTab}
          bootstrapLoading={bootstrapLoading}
          creatingDraft={creatingDraft}
          draftTotal={library.result?.total ?? 0}
          onCreateLocalDraft={() => void handleCreateLocalDraft()}
          notionSources={notionSources}
          selectedNotionId={selectedNotionId}
          onSelectNotionId={(id) => {
            remember("wxpub_notion", id);
            setSelectedNotionId(id);
            setNotionPageUrl("");
            setNotionStatusFilter("");
            resetNotionList();
          }}
          notionPageUrl={notionPageUrl}
          onNotionPageUrlChange={setNotionPageUrl}
          notionStatusFilter={notionStatusFilter}
          onNotionStatusFilterChange={(val) => {
            setNotionStatusFilter(val);
            resetNotionList();
          }}
          notionItems={notionPage?.items ?? []}
          notionActivity={notionActivity}
          notionListLoaded={notionPage !== null}
          notionListError={notionListError}
          notionImportError={notionImportError}
          onDismissImportError={() => setNotionImportError("")}
          notionPageIndex={notionPage?.index ?? 0}
          notionHasMore={Boolean(notionPage?.cursors[notionPage.index + 1])}
          onLoadNotionList={(pageIndex) => void loadNotionList(pageIndex)}
          onImportNotionPage={(urlOrId, fromDb) => void importNotionPage(urlOrId, fromDb)}
          onOpenExistingDraft={(draft, input) => setDuplicate({ draft, input, fromDatabase: true })}
          selectedAccount={selectedAccount}
          onlineDrafts={onlineDrafts}
          onlineTotal={onlineTotal}
          onlineOffset={onlineOffset}
          onlineLoading={onlineLoading}
          onlineError={onlineError}
          onlineLoaded={onlineLoaded}
          onLoadOnlineDrafts={(offset) => void loadOnlineWechatDrafts(offset)}
        >
          <DraftList library={library} onOpen={openDraft} onCreate={() => void handleCreateLocalDraft()} creating={creatingDraft} />
        </DraftLibraryPane>
        {showLog && <PublishingLog accounts={accounts} onClose={() => setShowLog(false)} onNavigate={() => { navEpochRef.current += 1; }} />}
        {duplicate && <NotionImportDialog draft={duplicate.draft} onCancel={() => setDuplicate(null)}
          onOpen={() => {
            if (!duplicate.draft.trashed) return openDraft(duplicate.draft.id);
            selectTab("local");
            setSearch({ ...EMPTY_SEARCH, pageSize: search.pageSize, trash: true, query: duplicate.draft.title });
          }}
          onCopy={() => void importNotionPage(duplicate.input, duplicate.fromDatabase, duplicate.draft.id)} />}
      </main>
    </div>
  );
}
