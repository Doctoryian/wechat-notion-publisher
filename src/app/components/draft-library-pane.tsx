"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import {
  Database,
  FolderOpen,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  X,
} from "lucide-react";
import { EmptyState, Segmented, StudioField } from "../workbench-ui";
import type { OnlineWechatDraftItem } from "./publish-dialogs";
import type { ImportedDraftLink, NotionSourcePublic, WechatAccountPublic } from "@/lib/types";

export interface NotionListItemView {
  pageId: string;
  url: string;
  title: string;
  statusValue: string;
  author: string;
  lastEditedTime: string;
  existingDraft?: ImportedDraftLink;
}

/**
 * Reused article library component serving `/drafts` (local search/filter, Notion import,
 * and read-only WeChat online draft box inspection).
 */
export function DraftLibraryPane({
  leftTab,
  onSelectLeftTab,
  bootstrapLoading,
  draftTotal,
  creatingDraft,
  onCreateLocalDraft,
  children,
  notionSources,
  selectedNotionId,
  onSelectNotionId,
  notionPageUrl,
  onNotionPageUrlChange,
  notionStatusFilter,
  onNotionStatusFilterChange,
  notionItems,
  notionActivity,
  notionListLoaded,
  notionListError,
  notionImportError,
  onDismissImportError,
  notionPageIndex,
  notionHasMore,
  onLoadNotionList,
  onImportNotionPage,
  onOpenExistingDraft,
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
  draftTotal: number;
  creatingDraft: boolean;
  onCreateLocalDraft: () => void;
  children: ReactNode;
  notionSources: NotionSourcePublic[];
  selectedNotionId: string;
  onSelectNotionId: (id: string) => void;
  notionPageUrl: string;
  onNotionPageUrlChange: (url: string) => void;
  notionStatusFilter: string;
  onNotionStatusFilterChange: (status: string) => void;
  notionItems: NotionListItemView[];
  notionActivity: "list" | "import" | null;
  notionListLoaded: boolean;
  notionListError: { message: string; pageIndex: number } | null;
  notionImportError: string;
  onDismissImportError: () => void;
  notionPageIndex: number;
  notionHasMore: boolean;
  onLoadNotionList: (pageIndex?: number) => void;
  onImportNotionPage: (pageUrlOrId: string, fromDatabase: boolean) => void;
  onOpenExistingDraft: (existing: ImportedDraftLink, pageId: string) => void;
  selectedAccount?: WechatAccountPublic;
  onlineDrafts: OnlineWechatDraftItem[];
  onlineTotal: number;
  onlineOffset: number;
  onlineLoading: boolean;
  onlineError: string;
  onlineLoaded: boolean;
  onLoadOnlineDrafts: (offset?: number) => void;
}) {
  const notionSource = notionSources.find((source) => source.id === selectedNotionId);
  const hasStatus = Boolean(notionSource?.fieldMapping.statusProperty?.trim());
  const notionLoading = notionActivity !== null;
  const readingList = notionActivity === "list";

  return (
    <section className="library-shell" aria-label="文章库">
      <div className="studio-card library-toolbar">
        <Segmented
          label="稿件来源"
          current={leftTab}
          onSelect={onSelectLeftTab}
          items={[
            { id: "local", label: `本地草稿 (${draftTotal})` },
            { id: "notion", label: "Notion 导入" },
            { id: "wechat", label: "线上草稿（只读）" },
          ]}
        />

        {leftTab === "local" && (
          <button type="button" className="studio-button studio-button-primary"
            disabled={creatingDraft} onClick={onCreateLocalDraft}>
            <Plus size={16} aria-hidden="true" /> 新建草稿
          </button>
        )}
      </div>

      {leftTab === "local" && children}

      {leftTab === "notion" && (
        <div className="studio-card">
          <div className="section-card-head">
            <h2>从 Notion 导入草稿</h2>
            <Link href="/settings#notion" className="studio-button studio-button-small">
              管理 Notion 来源
            </Link>
          </div>
          <div className="section-card-body notion-browser">
            {bootstrapLoading ? (
              <p className="studio-muted text-sm" role="status">正在读取 Notion 来源…</p>
            ) : !notionSources.length ? (
              <EmptyState icon={Database} title="未配置 Notion 来源">
                <p className="mb-3">添加已授权的 Notion Integration Token 后即可导入页面。</p>
                <Link className="studio-button studio-button-primary" href="/settings#notion">
                  前往连接设置
                </Link>
              </EmptyState>
            ) : (
              <>
                <form
                  className="notion-browser-toolbar"
                  onSubmit={(e) => {
                    e.preventDefault();
                    onLoadNotionList(notionPageIndex);
                  }}
                >
                  <StudioField label="Notion 来源">
                    <select
                      className="studio-control"
                      disabled={notionLoading}
                      value={selectedNotionId}
                      onChange={(e) => onSelectNotionId(e.target.value)}
                    >
                      {notionSources.map((source) => (
                        <option key={source.id} value={source.id}>{source.name}</option>
                      ))}
                    </select>
                  </StudioField>
                  <StudioField label="Notion 状态筛选">
                    <input
                      type="search"
                      className="studio-control"
                      value={notionStatusFilter}
                      placeholder={hasStatus ? "状态值（留空查全部）" : "未配置状态字段"}
                      disabled={notionLoading || !hasStatus}
                      onChange={(e) => onNotionStatusFilterChange(e.target.value)}
                    />
                  </StudioField>
                  <button
                    type="submit"
                    disabled={notionLoading || !selectedNotionId}
                    className="studio-button studio-button-primary"
                  >
                    <RefreshCw size={14} className={readingList ? "animate-spin" : ""} aria-hidden="true" />
                    {readingList ? "读取中…" : notionListLoaded ? "刷新本页" : "拉取列表"}
                  </button>
                </form>

                <details className="notion-single-import">
                  <summary>按链接或 ID 导入单页</summary>
                  <form
                    className="notion-single-import-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      onImportNotionPage(notionPageUrl, false);
                    }}
                  >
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
                      className="studio-button"
                    >
                      导入单页并打开写作
                    </button>
                  </form>
                </details>

                {notionActivity === "import" && (
                  <p className="notion-import-progress studio-note" role="status">
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    正在将 Notion 页面导入本地草稿…
                  </p>
                )}
                {notionImportError && (
                  <div className="notion-import-error studio-note" role="alert" data-tone="danger">
                    <p>导入提示：{notionImportError}</p>
                    <button
                      type="button"
                      className="studio-button studio-button-small studio-icon-button"
                      aria-label="关闭导入提示"
                      onClick={onDismissImportError}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                )}

                <section className="notion-list-panel" aria-label="Notion 数据源列表">
                  <div className="notion-list-heading">
                    <h3>
                      数据源列表
                      {notionListLoaded && <span className="studio-badge">{notionItems.length} 篇</span>}
                    </h3>
                    {notionListLoaded && (
                      <nav className="notion-list-pager" aria-label="Notion 列表分页">
                        <button
                          type="button"
                          className="studio-button studio-button-small"
                          disabled={notionLoading || notionPageIndex === 0}
                          onClick={() => onLoadNotionList(notionPageIndex - 1)}
                        >
                          上一页
                        </button>
                        <span role="status">第 {notionPageIndex + 1} 页</span>
                        <button
                          type="button"
                          className="studio-button studio-button-small"
                          disabled={notionLoading || !notionHasMore}
                          onClick={() => onLoadNotionList(notionPageIndex + 1)}
                        >
                          下一页
                        </button>
                      </nav>
                    )}
                  </div>
                  {readingList && <span className="sr-only" role="status">正在读取 Notion 列表…</span>}
                  {notionListError && (
                    <div className="notion-list-error studio-note" data-tone="danger" role="alert">
                      <p>
                        {notionListError.message}
                        {notionListLoaded && ` 仍显示第 ${notionPageIndex + 1} 页的原有内容。`}
                      </p>
                      <button
                        type="button"
                        className="studio-button studio-button-small shrink-0"
                        disabled={notionLoading}
                        onClick={() => onLoadNotionList(notionListError.pageIndex)}
                      >
                        重试读取第 {notionListError.pageIndex + 1} 页
                      </button>
                    </div>
                  )}
                  <section
                    key={notionPageIndex}
                    className="notion-list-scroll"
                    aria-label="Notion 文章列表"
                    aria-busy={readingList}
                    tabIndex={notionItems.length ? 0 : undefined}
                  >
                    {!notionListError && !notionItems.length && (
                      <p className="notion-list-empty">
                        {readingList ? "正在读取 Notion 列表…" : notionListLoaded
                          ? "该条件下没有可导入页面。"
                          : "点击「拉取列表」读取当前授权数据源。"}
                      </p>
                    )}
                    {notionItems.map((item) => (
                      <div className="wb-source-row" key={item.pageId}>
                        <div className="wb-draft-title" title={item.title}>{item.title}</div>
                        {item.statusValue && (
                          <span className="studio-badge" title={item.statusValue}>{item.statusValue}</span>
                        )}
                        {item.lastEditedTime && (
                          <time dateTime={item.lastEditedTime} title={item.lastEditedTime}>
                            更新于 {item.lastEditedTime.slice(0, 10)}
                          </time>
                        )}
                        <button
                          type="button"
                          className="studio-button studio-button-small shrink-0"
                          disabled={notionLoading}
                          aria-label={`导入 ${item.title}`}
                          onClick={() => item.existingDraft
                            ? onOpenExistingDraft(item.existingDraft, item.pageId)
                            : onImportNotionPage(item.pageId, true)}
                        >
                          {item.existingDraft?.trashed ? "在回收站" : item.existingDraft ? "已导入 · 查看" : "导入"}
                        </button>
                      </div>
                    ))}
                  </section>
                </section>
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
                <Link href="/settings#wechat" className="studio-button studio-button-primary">
                  前往连接设置
                </Link>
              </EmptyState>
            ) : (
              <>
                <div className="studio-note">
                  <ShieldAlert size={16} aria-hidden="true" />
                  <p>
                    当前查询账号：<strong>{selectedAccount.name}</strong>（{selectedAccount.appIdMasked}）。仅只读查询线上草稿箱，不修改、不删除。
                    {onlineLoaded ? ` 当前共 ${onlineTotal} 条。` : " 点击「刷新」后才会访问微信。"}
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
                <div className="draft-row-list creator-online-list">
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
