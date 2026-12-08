"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import {
  DraftLibraryPane,
  type NotionListItemView,
} from "../components/draft-library-pane";
import type { OnlineWechatDraftItem } from "../components/publish-dialogs";
import { StudioShellHeader } from "../components/studio-shell";
import { apiJson } from "@/lib/client-api";
import type {
  LocalDraft,
  NotionSourcePublic,
  WechatAccountPublic,
} from "@/lib/types";

export default function DraftsLibraryPage() {
  const router = useRouter();
  const [accounts, setAccounts] = useState<WechatAccountPublic[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [notionSources, setNotionSources] = useState<NotionSourcePublic[]>([]);
  const [selectedNotionId, setSelectedNotionId] = useState("");
  const [drafts, setDrafts] = useState<LocalDraft[]>([]);
  const [desktopProduct, setDesktopProduct] = useState(false);

  const [bootstrapLoading, setBootstrapLoading] = useState(true);
  const [bootstrapError, setBootstrapError] = useState("");
  const [creatingDraft, setCreatingDraft] = useState(false);
  const [statusBanner, setStatusBanner] = useState<{
    type: "info" | "success" | "error";
    text: string;
  } | null>(null);

  const [leftTab, setLeftTab] = useState<"local" | "notion" | "wechat">("local");
  const [draftQuery, setDraftQuery] = useState("");
  const [draftSourceFilter, setDraftSourceFilter] = useState<"all" | "local" | "notion">("all");

  // Notion browser state
  const [notionStatusFilter, setNotionStatusFilter] = useState("");
  const [notionItems, setNotionItems] = useState<NotionListItemView[]>([]);
  const [notionCursor, setNotionCursor] = useState<string | null>(null);
  const [notionHasMore, setNotionHasMore] = useState(false);
  const [notionPageUrl, setNotionPageUrl] = useState("");
  const [notionLoading, setNotionLoading] = useState(false);
  const [notionListLoaded, setNotionListLoaded] = useState(false);

  // Online WeChat draft box (read-only)
  const [onlineDrafts, setOnlineDrafts] = useState<OnlineWechatDraftItem[]>([]);
  const [onlineTotal, setOnlineTotal] = useState(0);
  const [onlineOffset, setOnlineOffset] = useState(0);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [onlineError, setOnlineError] = useState("");
  const [onlineLoaded, setOnlineLoaded] = useState(false);
  const onlineRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const navEpochRef = useRef(0);
  const leftTabRef = useRef<"local" | "notion" | "wechat">("local");

  useEffect(() => {
    leftTabRef.current = leftTab;
  }, [leftTab]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      navEpochRef.current += 1;
    };
  }, []);

  const loadBootstrap = useCallback(async () => {
    setBootstrapLoading(true);
    setBootstrapError("");
    const [settingsRes, draftsRes] = await Promise.all([
      apiJson<{
        wechatAccounts: WechatAccountPublic[];
        notionSources: NotionSourcePublic[];
        desktopProduct?: boolean;
      }>("/api/settings").catch(() => null),
      apiJson<{ drafts: LocalDraft[] }>("/api/drafts").catch(() => null),
    ]);

    if (settingsRes?.ok) {
      setDesktopProduct(settingsRes.data.desktopProduct === true);
      setAccounts(settingsRes.data.wechatAccounts);
      setNotionSources(settingsRes.data.notionSources);
      if (settingsRes.data.wechatAccounts.length > 0) {
        const def =
          settingsRes.data.wechatAccounts.find((a) => a.isDefault) ??
          settingsRes.data.wechatAccounts[0];
        setSelectedAccountId((prev) => prev || def.id);
      }
      if (settingsRes.data.notionSources.length > 0) {
        setSelectedNotionId((prev) => prev || settingsRes.data.notionSources[0].id);
      }
    }
    if (draftsRes?.ok) {
      setDrafts(draftsRes.data.drafts);
    }
    if (!settingsRes?.ok || !draftsRes?.ok) {
      setBootstrapError("文章库数据未加载完整，请重试读取本机稿件与配置。");
    }
    setBootstrapLoading(false);
  }, []);

  useEffect(() => {
    void loadBootstrap();
    if (typeof window !== "undefined") {
      const tab = new URLSearchParams(window.location.search).get("tab");
      if (tab === "notion" || tab === "wechat") {
        setLeftTab(tab);
      }
    }
  }, [loadBootstrap]);

  async function handleCreateLocalDraft() {
    if (creatingDraft) return;
    const reqEpoch = ++navEpochRef.current;
    setCreatingDraft(true);
    setStatusBanner(null);
    try {
      const res = await apiJson<{ draft?: LocalDraft; error?: string }>("/api/drafts", {
        method: "POST",
        body: JSON.stringify({
          title: "未命名公众号文章",
          markdown:
            "# 文章标题\n\n在这里编写或粘贴 Markdown 内容。\n\n> 支持引用、列表、代码块、表格和图片。\n",
          themeId: "wechat-green",
          themePrimaryColor: "#07c160",
          themeFontSize: 15,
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
      setDrafts((prev) => (prev.some((d) => d.id === created.id) ? prev : [created, ...prev]));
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

  async function loadNotionList(cursor?: string) {
    if (!selectedNotionId) return;
    setNotionLoading(true);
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
    setNotionLoading(false);
    if (!res?.ok) {
      setStatusBanner({ type: "error", text: res?.data.error ?? "读取 Notion 数据源失败" });
      return;
    }
    setNotionItems((prev) =>
      cursor ? [...prev, ...(res.data.items ?? [])] : (res.data.items ?? [])
    );
    setNotionListLoaded(true);
    setNotionHasMore(Boolean(res.data.hasMore));
    setNotionCursor(res.data.nextCursor ?? null);
  }

  async function importNotionPage(pageUrlOrId: string, fromDatabase: boolean) {
    if (!selectedNotionId || !pageUrlOrId.trim()) return;
    const reqEpoch = ++navEpochRef.current;
    setNotionLoading(true);
    setStatusBanner(null);
    const res = await apiJson<{ draft?: LocalDraft; error?: string }>("/api/notion", {
      method: "POST",
      body: JSON.stringify({
        action: "import_page",
        sourceId: selectedNotionId,
        pageUrlOrId,
        fromDatabase,
      }),
    }).catch(() => null);

    // Late response after user navigated away from `/drafts` must NEVER hijack current page.
    // The imported draft is already persisted in SQLite on the server.
    if (!mountedRef.current || window.location.pathname !== "/drafts") {
      return;
    }

    setNotionLoading(false);
    if (!res?.ok || !res.data.draft) {
      setStatusBanner({
        type: "error",
        text: res?.data.error ?? "未能确认 Notion 导入结果。",
      });
      return;
    }
    const created = res.data.draft;
    setDrafts((prev) => (prev.some((d) => d.id === created.id) ? prev : [created, ...prev]));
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
    setNotionItems([]);
    setNotionListLoaded(false);
    setNotionHasMore(false);
    setNotionCursor(null);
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

  useEffect(() => {
    if (!desktopProduct && leftTab === "wechat" && selectedAccountId && !onlineLoaded && !onlineLoading) {
      void loadOnlineWechatDrafts(0, selectedAccountId);
    }
  }, [desktopProduct, leftTab, selectedAccountId, onlineLoaded, onlineLoading, loadOnlineWechatDrafts]);

  function changeAccount(accountId: string) {
    if (accountId === selectedAccountId) return;
    onlineRequestRef.current += 1;
    setSelectedAccountId(accountId);
    setOnlineDrafts([]);
    setOnlineTotal(0);
    setOnlineOffset(0);
    setOnlineError("");
    setOnlineLoading(false);
    setOnlineLoaded(false);
    if (!desktopProduct && leftTab === "wechat") void loadOnlineWechatDrafts(0, accountId);
  }

  const query = draftQuery.trim().toLocaleLowerCase();
  const filteredDrafts = drafts.filter(
    (draft) =>
      (draftSourceFilter === "all" ||
        (draftSourceFilter === "local") === (draft.sourceType === "local")) &&
      (!query ||
        [draft.title, draft.author, draft.digest].some((value) =>
          value.toLocaleLowerCase().includes(query)
        ))
  );
  const selectedAccount = accounts.find((a) => a.id === selectedAccountId);

  return (
    <div className="studio min-h-screen">
      <StudioShellHeader
        activeNav="drafts"
        onNavigate={() => {
          navEpochRef.current += 1;
        }}
        rightSlot={
          <label className="studio-target">
            <span>公众号</span>
            <select
              aria-label="选择目标公众号"
              className="studio-control"
              value={selectedAccountId}
              onChange={(e) => changeAccount(e.target.value)}
              disabled={!accounts.length}
            >
              {!accounts.length && (
                <option value="">{bootstrapLoading ? "读取中…" : "未配置公众号"}</option>
              )}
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
        </header>

        {bootstrapError && (
          <div className="studio-note mb-4 items-center justify-between" data-tone="danger" role="alert">
            <span>{bootstrapError}</span>
            <button
              type="button"
              className="studio-button studio-button-small"
              onClick={() => void loadBootstrap()}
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
          onSelectLeftTab={(tab) => {
            navEpochRef.current += 1;
            setLeftTab(tab);
            if (tab === "wechat" && selectedAccountId && !onlineLoaded && !onlineLoading) {
              void loadOnlineWechatDrafts(0, selectedAccountId);
            }
          }}
          bootstrapLoading={bootstrapLoading}
          bootstrapError={bootstrapError}
          creatingDraft={creatingDraft}
          drafts={drafts}
          filteredDrafts={filteredDrafts}
          draftQuery={draftQuery}
          onDraftQueryChange={setDraftQuery}
          draftSourceFilter={draftSourceFilter}
          onDraftSourceFilterChange={setDraftSourceFilter}
          onCreateLocalDraft={() => void handleCreateLocalDraft()}
          onSelectDraft={(d) => {
            navEpochRef.current += 1;
            router.push(`/editor/${encodeURIComponent(d.id)}`);
          }}
          notionSources={notionSources}
          selectedNotionId={selectedNotionId}
          onSelectNotionId={(id) => {
            setSelectedNotionId(id);
            resetNotionList();
          }}
          notionPageUrl={notionPageUrl}
          onNotionPageUrlChange={setNotionPageUrl}
          notionStatusFilter={notionStatusFilter}
          onNotionStatusFilterChange={(val) => {
            setNotionStatusFilter(val);
            resetNotionList();
          }}
          notionItems={notionItems}
          notionLoading={notionLoading}
          notionListLoaded={notionListLoaded}
          notionHasMore={notionHasMore}
          notionCursor={notionCursor}
          onLoadNotionList={(cursor) => void loadNotionList(cursor)}
          onImportNotionPage={(urlOrId, fromDb) => void importNotionPage(urlOrId, fromDb)}
          selectedAccount={selectedAccount}
          onlineDrafts={onlineDrafts}
          onlineTotal={onlineTotal}
          onlineOffset={onlineOffset}
          onlineLoading={onlineLoading}
          onlineError={onlineError}
          onlineLoaded={onlineLoaded}
          onLoadOnlineDrafts={(offset) => void loadOnlineWechatDrafts(offset)}
        />
      </main>
    </div>
  );
}
