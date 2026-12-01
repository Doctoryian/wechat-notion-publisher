"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Database,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Plus,
  Settings,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { StudioShellHeader } from "./components/studio-shell";
import { EmptyState } from "./workbench-ui";
import { apiJson } from "@/lib/client-api";
import type {
  AiProviderPublic,
  LocalDraft,
  NotionSourcePublic,
  WechatAccountPublic,
} from "@/lib/types";

const SOURCE_LABEL: Record<LocalDraft["sourceType"], string> = {
  local: "本地",
  notion_db: "Notion 数据源",
  notion_page: "Notion 单页",
};

/**
 * `/` Local Workbench Entry Hub (A1):
 * Displays real local drafts & connection summary without duplicating editor/save state.
 * Clicking any draft or creating a new one enters the single writer at `/editor/[id]`.
 */
export default function WorkbenchHomePage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [drafts, setDrafts] = useState<LocalDraft[]>([]);
  const [accounts, setAccounts] = useState<WechatAccountPublic[]>([]);
  const [notionSources, setNotionSources] = useState<NotionSourcePublic[]>([]);
  const [aiProviders, setAiProviders] = useState<AiProviderPublic[]>([]);
  const mountedRef = useRef(true);
  const navEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      navEpochRef.current += 1;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    const [draftsRes, settingsRes] = await Promise.all([
      apiJson<{ drafts: LocalDraft[] }>("/api/drafts").catch(() => null),
      apiJson<{
        wechatAccounts: WechatAccountPublic[];
        notionSources: NotionSourcePublic[];
        aiProviders: AiProviderPublic[];
      }>("/api/settings").catch(() => null),
    ]);

    if (draftsRes?.ok) {
      setDrafts(draftsRes.data.drafts);
    }
    if (settingsRes?.ok) {
      setAccounts(settingsRes.data.wechatAccounts);
      setNotionSources(settingsRes.data.notionSources);
      setAiProviders(settingsRes.data.aiProviders ?? []);
    }
    if (!draftsRes?.ok || !settingsRes?.ok) {
      setLoadError("部分本机数据未能读取，请重试。");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  async function handleCreateDraft() {
    if (creating) return;
    const reqEpoch = ++navEpochRef.current;
    setCreating(true);
    setCreateError("");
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
    if (!mountedRef.current || window.location.pathname !== "/") {
      return;
    }
    setCreating(false);
    if (!res?.ok || !res.data.draft) {
      setCreateError(res?.data.error ?? "新建本地草稿失败，请重试。");
      return;
    }
    const created = res.data.draft;
    setDrafts((prev) => (prev.some((d) => d.id === created.id) ? prev : [created, ...prev]));
    if (navEpochRef.current === reqEpoch) {
      router.push(`/editor/${encodeURIComponent(created.id)}`);
    }
  }

  const recentDrafts = drafts.slice(0, 6);
  const defaultAccount = accounts.find((a) => a.isDefault) ?? accounts[0];

  return (
    <div className="studio min-h-screen">
      <StudioShellHeader activeNav="home" />

      <main className="page-main">
        <header className="page-header">
          <div>
            <h1>本机工作台</h1>
            <p>集中管理本地草稿与多公众号凭据，点击任一篇即可进入独立写作与同屏预览。</p>
          </div>
          <div className="page-header-actions">
            <Link href="/drafts" className="studio-button">
              <FolderOpen size={15} aria-hidden="true" /> 打开文章库
            </Link>
            <button
              type="button"
              className="studio-button studio-button-primary"
              disabled={creating}
              onClick={() => void handleCreateDraft()}
            >
              {creating ? (
                <Loader2 size={15} className="animate-spin" aria-hidden="true" />
              ) : (
                <Plus size={16} aria-hidden="true" />
              )}
              新建本地草稿
            </button>
          </div>
        </header>

        {loadError && (
          <div className="studio-note mb-4 items-center justify-between" data-tone="danger" role="alert">
            <span>{loadError}</span>
            <button
              type="button"
              className="studio-button studio-button-small"
              onClick={() => void loadOverview()}
            >
              重试读取
            </button>
          </div>
        )}

        {createError && (
          <div className="studio-note mb-4" data-tone="danger" role="alert">
            <span>{createError}</span>
          </div>
        )}

        <section className="home-stats" aria-label="本机概览">
          <div className="studio-card home-stat-card">
            <div className="home-stat-label">
              <span>本地草稿</span>
              <FileText size={16} aria-hidden="true" />
            </div>
            <div className="home-stat-value">{loading ? "—" : drafts.length}</div>
            <div className="home-stat-sub">均保存在本机 SQLite，按修订号防覆盖</div>
          </div>

          <div className="studio-card home-stat-card">
            <div className="home-stat-label">
              <span>已配置公众号</span>
              <Smartphone size={16} aria-hidden="true" />
            </div>
            <div className="home-stat-value">{loading ? "—" : accounts.length}</div>
            <div className="home-stat-sub">
              {defaultAccount
                ? `默认目标：${defaultAccount.name}（仅表示本机已配置）`
                : "尚无配置，请先在连接设置中添加"}
            </div>
          </div>

          <div className="studio-card home-stat-card">
            <div className="home-stat-label">
              <span>Notion 与 AI 接入</span>
              <Sparkles size={16} aria-hidden="true" />
            </div>
            <div className="home-stat-value">
              {loading ? "—" : `${notionSources.length} / ${aiProviders.length}`}
            </div>
            <div className="home-stat-sub">Notion 来源 / 已配置 AI 模型（均按需手动触发）</div>
          </div>
        </section>

        <div className="home-layout">
          <section className="studio-card" aria-labelledby="recent-drafts-heading">
            <div className="section-card-head">
              <h2 id="recent-drafts-heading">最近编辑</h2>
              <Link href="/drafts" className="studio-button studio-button-ghost studio-button-small">
                查看全部 <ArrowRight size={14} aria-hidden="true" />
              </Link>
            </div>
            <div className="section-card-body">
              {loading ? (
                <p className="studio-note" role="status">
                  <Loader2 size={15} className="animate-spin" /> 正在读取本地草稿…
                </p>
              ) : recentDrafts.length === 0 ? (
                <EmptyState icon={FolderOpen} title="还没有本地稿件">
                  <p className="mb-3">新建一篇本地 Markdown 草稿，或前往文章库从 Notion 导入。</p>
                  <div className="flex flex-wrap justify-center gap-2">
                    <button
                      type="button"
                      className="studio-button studio-button-primary"
                      disabled={creating}
                      onClick={() => void handleCreateDraft()}
                    >
                      <Plus size={15} aria-hidden="true" /> 新建本地 Markdown 草稿
                    </button>
                    <Link href="/drafts" className="studio-button">
                      前往文章库
                    </Link>
                  </div>
                </EmptyState>
              ) : (
                <div className="draft-row-list">
                  {recentDrafts.map((d) => (
                    <Link
                      key={d.id}
                      href={`/editor/${encodeURIComponent(d.id)}`}
                      className="draft-row-card"
                      data-draft-id={d.id}
                    >
                      <div className="draft-row-main">
                        <div className="draft-row-title">{d.title || "未命名文章"}</div>
                        {d.digest && <div className="draft-row-digest">{d.digest}</div>}
                        <div className="draft-row-meta">
                          <span className="studio-badge">{SOURCE_LABEL[d.sourceType]}</span>
                          <span>v{d.revision}</span>
                          <span
                            className="studio-badge"
                            data-tone={d.coverAssetId ? "success" : "warn"}
                          >
                            <ImageIcon size={11} aria-hidden="true" />
                            {d.coverAssetId ? "已设封面" : "未设封面"}
                          </span>
                          <time dateTime={d.updatedAt}>
                            {d.updatedAt.slice(5, 16).replace("T", " ")}
                          </time>
                        </div>
                      </div>
                      <span className="studio-button studio-button-small shrink-0" aria-hidden="true">
                        继续写作 <ArrowUpRight size={14} />
                      </span>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </section>

          <aside className="space-y-4">
            <section className="studio-card" aria-labelledby="home-accounts-heading">
              <div className="section-card-head">
                <h2 id="home-accounts-heading">公众号配置</h2>
                <Link href="/settings" className="studio-button studio-button-ghost studio-button-small">
                  <Settings size={14} aria-hidden="true" /> 管理
                </Link>
              </div>
              <div className="section-card-body">
                {loading ? (
                  <p className="studio-muted text-xs">读取中…</p>
                ) : accounts.length === 0 ? (
                  <EmptyState icon={Smartphone} title="尚未配置公众号">
                    <Link href="/settings" className="studio-button studio-button-small">
                      前往连接设置
                    </Link>
                  </EmptyState>
                ) : (
                  <div className="divide-y divide-slate-200">
                    {accounts.map((acc) => (
                      <div key={acc.id} className="py-2.5 first:pt-0 last:pb-0">
                        <div className="flex items-center justify-between gap-2">
                          <strong className="text-sm">{acc.name}</strong>
                          {acc.isDefault && <span className="studio-badge">默认</span>}
                        </div>
                        <p className="studio-muted text-xs mt-0.5">
                          AppID：{acc.appIdMasked} · {acc.hasSecret ? "本机已存密钥" : "缺少密钥"}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            <section className="studio-card" aria-labelledby="home-notion-heading">
              <div className="section-card-head">
                <h2 id="home-notion-heading">快捷入口</h2>
              </div>
              <div className="section-card-body space-y-2">
                <Link href="/drafts?tab=notion" className="draft-row-card">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Database size={16} className="text-emerald-700 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">Notion 页面导入</div>
                      <div className="text-xs studio-muted">
                        {notionSources.length
                          ? `已配置 ${notionSources.length} 个来源`
                          : "按需配置后导入单页或数据源"}
                      </div>
                    </div>
                  </div>
                  <ArrowRight size={15} className="studio-muted shrink-0" aria-hidden="true" />
                </Link>
                <Link href="/drafts?tab=wechat" className="draft-row-card">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Smartphone size={16} className="text-emerald-700 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">线上草稿箱（只读）</div>
                      <div className="text-xs studio-muted">只读查看目标公众号草稿列表</div>
                    </div>
                  </div>
                  <ArrowRight size={15} className="studio-muted shrink-0" aria-hidden="true" />
                </Link>
              </div>
            </section>
          </aside>
        </div>
      </main>
    </div>
  );
}
