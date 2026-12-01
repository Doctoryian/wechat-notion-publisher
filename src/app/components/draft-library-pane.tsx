"use client";

import Link from "next/link";
import {
  ArrowUpRight,
  Database,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Smartphone,
} from "lucide-react";
import { EmptyState, Segmented, StudioField } from "../workbench-ui";
import type { OnlineWechatDraftItem } from "./publish-dialogs";
import type { LocalDraft, NotionSourcePublic, WechatAccountPublic } from "@/lib/types";

export interface NotionListItemView {
  pageId: string;
  url: string;
  title: string;
  statusValue: string;
  author: string;
  lastEditedTime: string;
}

const SOURCE_LABEL: Record<LocalDraft["sourceType"], string> = {
  local: "本地",
  notion_db: "Notion 数据源",
  notion_page: "Notion 单页",
};

/**
 * Reused article library component serving `/drafts` (local search/filter, Notion import,
 * and read-only WeChat online draft box inspection).
 */
export function DraftLibraryPane({
  leftTab,
  onSelectLeftTab,
  bootstrapLoading,
  bootstrapError,
  creatingDraft,
  drafts,
  filteredDrafts,
  activeDraftId,
  draftQuery,
  onDraftQueryChange,
  draftSourceFilter,
  onDraftSourceFilterChange,
  onCreateLocalDraft,
  onSelectDraft,
  notionSources,
  selectedNotionId,
  onSelectNotionId,
  notionPageUrl,
  onNotionPageUrlChange,
  notionStatusFilter,
  onNotionStatusFilterChange,
  notionItems,
  notionLoading,
  notionListLoaded,
  notionHasMore,
  notionCursor,
  onLoadNotionList,
  onImportNotionPage,
  selectedAccount,
  onlineDrafts,
  onlineTotal,
  onlineOffset,
  onlineLoading,
  onlineError,
  onlineLoaded,
  onLoadOnlineDrafts,
}: {
  leftTab: "local" | "notion" | "wechat";
  onSelectLeftTab: (tab: "local" | "notion" | "wechat") => void;
  bootstrapLoading: boolean;
  bootstrapError: string;
  creatingDraft: boolean;
  drafts: LocalDraft[];
  filteredDrafts: LocalDraft[];
  activeDraftId?: string;
  draftQuery: string;
  onDraftQueryChange: (q: string) => void;
  draftSourceFilter: "all" | "local" | "notion";
  onDraftSourceFilterChange: (filter: "all" | "local" | "notion") => void;
  onCreateLocalDraft: () => void;
  onSelectDraft: (draft: LocalDraft) => void;
  notionSources: NotionSourcePublic[];
  selectedNotionId: string;
  onSelectNotionId: (id: string) => void;
  notionPageUrl: string;
  onNotionPageUrlChange: (url: string) => void;
  notionStatusFilter: string;
  onNotionStatusFilterChange: (status: string) => void;
  notionItems: NotionListItemView[];
  notionLoading: boolean;
  notionListLoaded: boolean;
  notionHasMore: boolean;
  notionCursor: string | null;
  onLoadNotionList: (cursor?: string) => void;
  onImportNotionPage: (pageUrlOrId: string, fromDatabase: boolean) => void;
  selectedAccount?: WechatAccountPublic;
  onlineDrafts: OnlineWechatDraftItem[];
  onlineTotal: number;
  onlineOffset: number;
  onlineLoading: boolean;
  onlineError: string;
  onlineLoaded: boolean;
  onLoadOnlineDrafts: (offset?: number) => void;
}) {
  const query = draftQuery.trim();

  return (
    <section className="library-shell" aria-label="文章库">
      <div className="studio-card library-toolbar">
        <Segmented
          label="稿件来源"
          current={leftTab}
          onSelect={onSelectLeftTab}
          items={[
            { id: "local", label: `本地草稿 (${drafts.length})` },
            { id: "notion", label: "Notion 导入" },
            { id: "wechat", label: "线上草稿（只读）" },
          ]}
        />

        {leftTab === "local" && (
          <div className="library-filters">
            <div className="wb-search">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                className="studio-control"
                aria-label="搜索本地草稿"
                placeholder="搜索标题、作者或摘要"
                value={draftQuery}
                onChange={(e) => onDraftQueryChange(e.target.value)}
              />
            </div>
            <select
              className="studio-control library-source-select"
              aria-label="按来源筛选本地草稿"
              value={draftSourceFilter}
              onChange={(e) => {
                const value = e.target.value;
                if (value === "all" || value === "local" || value === "notion") {
                  onDraftSourceFilterChange(value);
                }
              }}
            >
              <option value="all">全部来源</option>
              <option value="local">本地新建</option>
              <option value="notion">Notion 导入</option>
            </select>
            <button
              type="button"
              className="studio-button studio-button-primary"
              disabled={bootstrapLoading || creatingDraft}
              onClick={onCreateLocalDraft}
            >
              <Plus size={16} aria-hidden="true" /> 新建草稿
            </button>
          </div>
        )}
      </div>

      {leftTab === "local" && (
        <div className="studio-card">
          <div className="section-card-head">
            <h2>本地草稿列表</h2>
            <span className="studio-muted text-xs font-semibold" role="status">
              {filteredDrafts.length} / {drafts.length} 篇
            </span>
          </div>
          <div className="section-card-body">
            {bootstrapLoading ? (
              <p className="studio-note" role="status">
                <Loader2 size={15} className="animate-spin" /> 正在读取本地稿件…
              </p>
            ) : filteredDrafts.length > 0 ? (
              <div className="draft-row-list">
                {filteredDrafts.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    className="draft-row-card"
                    data-draft-id={d.id}
                    aria-current={activeDraftId === d.id ? "true" : undefined}
                    onClick={() => onSelectDraft(d)}
                  >
                    <div className="draft-row-main">
                      <div className="draft-row-title">{d.title || "未命名文章"}</div>
                      {d.digest && <div className="draft-row-digest">{d.digest}</div>}
                      <div className="draft-row-meta">
                        <span className="studio-badge">{SOURCE_LABEL[d.sourceType]}</span>
                        <span>v{d.revision}</span>
                        {d.author && <span>作者：{d.author}</span>}
                        <span
                          className="studio-badge"
                          data-tone={d.coverAssetId ? "success" : "warn"}
                        >
                          <ImageIcon size={11} aria-hidden="true" />
                          {d.coverAssetId ? "已设封面" : "未设封面"}
                        </span>
                        <time dateTime={d.updatedAt}>
                          更新于 {d.updatedAt.slice(0, 16).replace("T", " ")}
                        </time>
                      </div>
                    </div>
                    <span className="studio-button studio-button-small shrink-0" aria-hidden="true">
                      打开写作 <ArrowUpRight size={14} />
                    </span>
                  </button>
                ))}
              </div>
            ) : !bootstrapError ? (
              query || draftSourceFilter !== "all" ? (
                <EmptyState icon={Search} title="没有匹配的稿件">
                  <button
                    type="button"
                    className="studio-button studio-button-small"
                    onClick={() => {
                      onDraftQueryChange("");
                      onDraftSourceFilterChange("all");
                    }}
                  >
                    清除筛选
                  </button>
                </EmptyState>
              ) : (
                <EmptyState icon={FolderOpen} title="还没有本地稿件">
                  <p className="mb-3">新建一篇 Markdown 草稿，或切换到「Notion 导入」拉取授权页面。</p>
                  <button
                    type="button"
                    className="studio-button studio-button-primary"
                    disabled={creatingDraft}
                    onClick={onCreateLocalDraft}
                  >
                    <Plus size={15} aria-hidden="true" /> 新建本地 Markdown 草稿
                  </button>
                </EmptyState>
              )
            ) : null}
          </div>
        </div>
      )}

      {leftTab === "notion" && (
        <div className="studio-card">
          <div className="section-card-head">
            <h2>从 Notion 导入草稿</h2>
            <Link href="/settings" className="studio-button studio-button-small">
              管理 Notion 来源
            </Link>
          </div>
          <div className="section-card-body space-y-4">
            {!notionSources.length ? (
              <EmptyState icon={Database} title="未配置 Notion 来源">
                <p className="mb-3">添加已授权的 Notion Integration Token 后即可导入页面。</p>
                <Link className="studio-button studio-button-primary" href="/settings">
                  前往连接设置
                </Link>
              </EmptyState>
            ) : (
              <>
                <div className="max-w-md">
                  <StudioField label="Notion 来源">
                    <select
                      className="studio-control"
                      disabled={notionLoading}
                      value={selectedNotionId}
                      onChange={(e) => onSelectNotionId(e.target.value)}
                    >
                      {notionSources.map((source) => (
                        <option key={source.id} value={source.id}>
                          {source.name}
                        </option>
                      ))}
                    </select>
                  </StudioField>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <form
                    className="wb-list-surface space-y-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      onImportNotionPage(notionPageUrl, false);
                    }}
                  >
                    <h3>按链接或 ID 导入单页</h3>
                    <StudioField label="Notion 页面链接或 ID">
                      <input
                        className="studio-control"
                        placeholder="粘贴已授权的 Notion 页面链接或 ID"
                        value={notionPageUrl}
                        onChange={(e) => onNotionPageUrlChange(e.target.value)}
                      />
                    </StudioField>
                    <button
                      type="submit"
                      disabled={notionLoading || !selectedNotionId || !notionPageUrl.trim()}
                      className="studio-button studio-button-primary studio-button-small"
                    >
                      导入单页并打开写作
                    </button>
                  </form>

                  <div className="wb-list-surface space-y-3">
                    <h3>数据源列表</h3>
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="flex-1 min-w-[160px]">
                        <StudioField label="Notion 状态筛选">
                          <input
                            className="studio-control"
                            value={notionStatusFilter}
                            placeholder="状态值（留空查全部）"
                            disabled={notionLoading}
                            onChange={(e) => onNotionStatusFilterChange(e.target.value)}
                          />
                        </StudioField>
                      </div>
                      <button
                        type="button"
                        disabled={notionLoading || !selectedNotionId}
                        onClick={() => onLoadNotionList()}
                        className="studio-button studio-button-small"
                      >
                        <RefreshCw size={14} aria-hidden="true" /> 拉取列表
                      </button>
                    </div>
                    {notionLoading && (
                      <p className="studio-muted text-xs" role="status">
                        正在处理 Notion 请求…
                      </p>
                    )}
                    {!notionLoading && notionListLoaded && !notionItems.length && (
                      <p className="studio-muted text-xs">该条件下没有可导入页面。</p>
                    )}
                    <div>
                      {notionItems.map((item) => (
                        <div className="wb-source-row" key={item.pageId}>
                          <div className="min-w-0">
                            <div className="wb-draft-title" title={item.title}>
                              {item.title}
                            </div>
                            <p>{item.statusValue || "无状态"}</p>
                          </div>
                          <button
                            type="button"
                            className="studio-button studio-button-small shrink-0"
                            disabled={notionLoading}
                            aria-label={`导入 ${item.title}`}
                            onClick={() => onImportNotionPage(item.pageId, true)}
                          >
                            导入
                          </button>
                        </div>
                      ))}
                    </div>
                    {notionHasMore && notionCursor && (
                      <button
                        type="button"
                        className="studio-button studio-button-small"
                        disabled={notionLoading}
                        onClick={() => onLoadNotionList(notionCursor)}
                      >
                        加载下一页
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {leftTab === "wechat" && (
        <div className="studio-card">
          <div className="section-card-head">
            <h2>公众号线上草稿箱（只读）</h2>
            {selectedAccount && (
              <button
                type="button"
                className="studio-button studio-button-small"
                disabled={onlineLoading}
                onClick={() => onLoadOnlineDrafts(0)}
              >
                <RefreshCw size={14} aria-hidden="true" /> 刷新
              </button>
            )}
          </div>
          <div className="section-card-body space-y-3">
            {!selectedAccount ? (
              <EmptyState icon={Smartphone} title="未选择公众号">
                <p className="mb-3">先在连接设置中添加公众号，再只读查询它的草稿箱。</p>
                <Link href="/settings" className="studio-button studio-button-primary">
                  前往连接设置
                </Link>
              </EmptyState>
            ) : (
              <>
                <div className="studio-note">
                  <ShieldAlert size={16} aria-hidden="true" />
                  <p>
                    当前查询账号：<strong>{selectedAccount.name}</strong>（{selectedAccount.appIdMasked}）。仅只读查询线上草稿箱，不修改、不删除。
                    {onlineLoaded ? ` 当前共 ${onlineTotal} 条。` : ""}
                  </p>
                </div>
                {onlineLoading && (
                  <p className="studio-note" role="status">
                    <Loader2 size={15} className="animate-spin" /> 正在读取线上草稿箱…
                  </p>
                )}
                {onlineError && (
                  <p className="studio-note" data-tone="danger" role="alert">
                    {onlineError}
                  </p>
                )}
                {!onlineLoading && !onlineError && onlineLoaded && !onlineDrafts.length && (
                  <EmptyState icon={FolderOpen} title="本页没有线上草稿" />
                )}
                <div className="draft-row-list">
                  {onlineDrafts.map((item) => (
                    <div key={item.media_id} className="wb-list-surface min-w-0">
                      <div className="wb-draft-title">
                        {item.content?.news_item?.[0]?.title || "（无标题线上草稿）"}
                      </div>
                      <p className="studio-muted break-all text-xs mt-1">
                        草稿 ID：{item.media_id}
                      </p>
                    </div>
                  ))}
                </div>
                {(onlineOffset > 0 || onlineOffset + onlineDrafts.length < onlineTotal) && (
                  <div className="flex justify-between pt-2">
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      disabled={onlineLoading || onlineOffset === 0}
                      onClick={() => onLoadOnlineDrafts(Math.max(0, onlineOffset - 10))}
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      className="studio-button studio-button-small"
                      disabled={
                        onlineLoading ||
                        !onlineDrafts.length ||
                        onlineOffset + onlineDrafts.length >= onlineTotal
                      }
                      onClick={() => onLoadOnlineDrafts(onlineOffset + 10)}
                    >
                      下一页
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
