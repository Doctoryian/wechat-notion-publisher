"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArchiveRestore, ArrowRight, BookOpen, ChevronRight, Clock3, Database, FileDown, FileText, FileUp,
  FolderOpen, HardDrive, LayoutTemplate, ListChecks, Loader2, Palette, PenLine, Plus, ScanText, Settings,
  SlidersHorizontal, Smartphone, Sparkles,
} from "lucide-react";
import { ArchiveDialog } from "./components/draft-safety-dialog";
import { DesktopUpdateChoice } from "./components/desktop-controls";
import { StudioDialog } from "./workbench-ui";
import { WritingLandscape } from "./components/studio-art";
import { StudioShellHeader } from "./components/studio-shell";
import { useDailyBackup } from "./components/use-draft-library";
import { DEFAULT_CREATOR_PREFERENCES, type CreatorPreferences } from "@/lib/creator-preferences";
import { preferredAccount, readableTime, updatePreferences } from "@/lib/draft-library";
import { apiJson } from "@/lib/client-api";
import type {
  AiProviderPublic,
  DraftSummary,
  NotionSourcePublic,
  WechatAccountPublic,
} from "@/lib/types";

const outlines = [
  {
    title: "观点随笔", icon: PenLine, hint: "从一个场景写到自己的判断",
    markdown: "## 我注意到的一件事\n\n从一个具体的人、地点或瞬间写起。\n\n## 为什么值得说\n\n写下你的判断，并举一个例子。\n\n## 留给读者的问题\n\n如果换个角度看，会有什么不同？\n",
  },
  {
    title: "实用教程", icon: ListChecks, hint: "准备、步骤和常见问题",
    markdown: "## 开始之前\n\n说明能解决什么问题，需要准备什么。\n\n## 操作步骤\n\n1. 准备材料\n2. 完成关键操作\n3. 核对结果\n\n## 常见问题\n\n遇到困难时，先检查哪一步？\n",
  },
  {
    title: "读书笔记", icon: BookOpen, hint: "记录摘句、感想和行动",
    markdown: "## 书与作者\n\n这本书回答了我的哪个问题？\n\n## 一段摘记\n\n> 记下原句，并注明出处和页码。\n\n## 我的理解\n\n联系一段亲身经历，写下读后的变化。\n\n## 接下来\n\n我想尝试的一件小事。\n",
  },
];

export default function WorkbenchHomePage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [drafts, setDrafts] = useState<DraftSummary[]>([]);
  const [archive, setArchive] = useState<DraftSummary | "library" | null>(null);
  const [imported, setImported] = useState<{ count: number; firstId: string } | null>(null);
  const [outline, setOutline] = useState<(typeof outlines)[number] | null>(null);
  const [total, setTotal] = useState(0);
  const [preferences, setPreferences] = useState(DEFAULT_CREATOR_PREFERENCES);
  const [accounts, setAccounts] = useState<WechatAccountPublic[]>([]);
  const [notionSources, setNotionSources] = useState<NotionSourcePublic[]>([]);
  const [aiProviders, setAiProviders] = useState<AiProviderPublic[]>([]);
  const mountedRef = useRef(true);
  const navEpochRef = useRef(0);
  const loadEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      navEpochRef.current += 1;
    };
  }, []);

  const loadOverview = useCallback(async () => {
    const request = ++loadEpochRef.current;
    setLoading(true);
    setLoadError("");
    const [draftsRes, settingsRes] = await Promise.all([
      apiJson<{ items: DraftSummary[]; total: number }>("/api/drafts", {
        method: "POST",
        body: JSON.stringify({ action: "list_summaries", page: 1, pageSize: 6, recent: true }),
      }).catch(() => null),
      apiJson<{
        wechatAccounts: WechatAccountPublic[];
        notionSources: NotionSourcePublic[];
        aiProviders: AiProviderPublic[];
        creatorPreferences?: CreatorPreferences;
      }>("/api/settings").catch(() => null),
    ]);

    if (!mountedRef.current || request !== loadEpochRef.current) return;
    if (draftsRes?.ok) {
      setTotal(draftsRes.data.total);
      setDrafts(draftsRes.data.items);
    }
    if (settingsRes?.ok) {
      setPreferences(settingsRes.data.creatorPreferences ?? DEFAULT_CREATOR_PREFERENCES);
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

  async function handleCreateDraft(template?: (typeof outlines)[number]) {
    if (creating) return;
    const reqEpoch = ++navEpochRef.current;
    setCreating(true);
    setCreateError("");
    const res = await apiJson<{ draft?: DraftSummary; error?: string }>("/api/drafts", {
      method: "POST",
      body: JSON.stringify(template
        ? { action: "import_text", title: template.title, markdown: template.markdown }
        : { action: "create_blank" }),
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
    setOutline(null);
    if (navEpochRef.current === reqEpoch) {
      router.push(`/editor/${encodeURIComponent(created.id)}`);
    } else {
      void loadOverview();
    }
  }

  const latest = drafts[0];
  const entry = (d: DraftSummary) => `/editor/${encodeURIComponent(d.id)}`;
  const account = preferredAccount(accounts);
  const configured = Boolean(account?.hasSecret);
  const hasNotion = notionSources.some((s) => s.hasToken);
  const hasAi = aiProviders.some((p) => p.hasApiKey);
  const backupError = useDailyBackup(Boolean(total && preferences.autoBackup));
  const showGuide = !loading && !loadError && !preferences.guideDismissed;
  const trackNavigation = () => { navEpochRef.current += 1; };

  function selectOutline(next: (typeof outlines)[number] | null) {
    setCreateError("");
    setOutline(next);
  }

  function openArchive(draft?: DraftSummary) {
    trackNavigation();
    setImported(null);
    setArchive(draft ?? "library");
  }

  async function hideGuide() {
    try {
      setPreferences(await updatePreferences({ guideDismissed: true }));
    } catch {
      setCreateError("没有记住此偏好，请稍后重试。");
    }
  }

  return (
    <div className="studio min-h-screen">
      <StudioShellHeader activeNav="home" onNavigate={trackNavigation} />
      <main className="page-main creator-home">
        <header className="page-header">
          <div>
            <h1>创作工作台</h1>
            <p>本地文章库 · {loading ? "读取中…" : loadError && !drafts.length ? "暂不可用" : `${total} 篇文章`}</p>
          </div>
          <div className="page-header-actions">
            {hasNotion && <Link href="/drafts?tab=notion" onNavigate={trackNavigation} className="studio-button"><Database size={15} />Notion 导入</Link>}
            {latest ? <button type="button" className="studio-button" disabled={creating}
              onClick={() => selectOutline(outlines[0])}><LayoutTemplate size={15} />写作模板</button> :
              <button type="button" className="studio-button" onClick={() => openArchive()}><FileUp size={15} />从文件导入</button>}
            {latest && <button type="button" className="studio-button studio-button-primary" disabled={creating} onClick={() => void handleCreateDraft()}>
              {creating ? <Loader2 size={16} className="animate-spin" /> : <Plus size={16} />}新建本地草稿
            </button>}
          </div>
        </header>
        {loadError && <div className="studio-note mb-3 creator-row" data-tone="danger" role="alert">
          {loadError}<button type="button" className="studio-button studio-button-small" onClick={() => void loadOverview()}>重试读取</button>
        </div>}
        {!outline && createError && <div className="studio-note mb-3" data-tone="danger" role="alert">{createError}</div>}
        {backupError && <div className="studio-note mb-3" data-tone="danger" role="alert">{backupError}</div>}
        {imported && <p className="studio-note creator-inline mb-3" data-tone="success" role="status">
          已导入 {imported.count} 篇本地副本。
          <Link className="studio-button studio-button-small" href={"/editor/" + encodeURIComponent(imported.firstId)}
            onNavigate={trackNavigation}>{imported.count === 1 ? "打开副本" : "打开第一篇"}</Link>
          <Link href="/drafts?tab=local&view=all" onNavigate={trackNavigation}>在文章库查看</Link>
        </p>}
        <div className="home-layout">
          <section className="creator-feature" aria-label="写作入口">
            <div className="creator-feature-body">
              <span className="creator-feature-label"><PenLine size={15} />{latest ? "上次写到这里" : loading || loadError ? "我的写作空间" : "还没有本地稿件"}</span>
              <h2>{loading ? "正在打开文章库…" : latest ? latest.title || "无标题文章" : loadError ? "从空白稿开始" : "写下第一篇文章"}</h2>
              <p>{latest ? [readableTime(latest.updatedAt), latest.category, latest.author, latest.hasRecovery ? "有待恢复输入" : ""].filter(Boolean).join(" · ")
                : "直接开始写作，无需连接公众号或配置 AI。"}</p>
              {latest ? <Link href={entry(latest)} onNavigate={trackNavigation} data-draft-id={latest.id} className="studio-button creator-continue">
                继续写作 <ArrowRight size={16} /></Link> :
                <button type="button" className="studio-button creator-continue" disabled={loading || creating} onClick={() => void handleCreateDraft()}>
                  新建本地草稿 {creating ? <Loader2 size={16} className="animate-spin" /> : <ArrowRight size={16} />}
                </button>}
            </div>
            <WritingLandscape />
          </section>
          <section className="studio-card creator-local" data-testid="local-mode-guide">
            <div className="section-card-head">
              <h2><HardDrive size={16} aria-hidden="true" /> 本地工具</h2>
              <span className="creator-local-label">无需 AI</span>
            </div>
            <div className="creator-shortcuts">
              {latest ? <>
                <Link href={`${entry(latest)}#theme`} onNavigate={trackNavigation} data-tool="theme">
                  <Palette size={18} aria-hidden="true" /> 主题与图案
                </Link>
                <Link href={`${entry(latest)}#proofread`} onNavigate={trackNavigation} data-tool="proof">
                  <ScanText size={18} aria-hidden="true" /> 文字体检
                </Link>
                <button type="button" data-tool="export" onClick={() => openArchive(latest)}>
                  <FileDown size={18} aria-hidden="true" /> 导出最近稿
                </button>
              </> : <Link href="/drafts?tab=local" onNavigate={trackNavigation} data-tool="library">
                <FolderOpen size={18} aria-hidden="true" /> 文章库
              </Link>}
              <button type="button" data-tool="archive" onClick={() => openArchive()}>
                <ArchiveRestore size={18} aria-hidden="true" /> 备份与导入
              </button>
            </div>
            {showGuide && <div className="creator-guide">
              <p>{latest ? "排版、体检和导出针对上次编辑的稿件。" : "标题按回车进入正文，输入 / 选择格式。草稿自动保存在本机。"}</p>
              <button type="button" onClick={() => void hideGuide()}>收起引导</button>
            </div>}
          </section>
          <section className="studio-card">
            <div className="section-card-head">
              {latest ? <h2><Clock3 size={15} aria-hidden="true" /> 最近编辑</h2>
                : <h2><LayoutTemplate size={15} aria-hidden="true" /> 写作模板</h2>}
              <Link href="/drafts?tab=local&view=all" onNavigate={trackNavigation} className="studio-button studio-button-ghost studio-button-small">全部文章 <ArrowRight size={14} /></Link>
            </div>
            <div className="creator-recents">
              {drafts.slice(1).map((d) => <Link key={d.id} data-draft-id={d.id} href={entry(d)} onNavigate={trackNavigation} className="creator-recent">
                <span className="creator-file" data-source={d.sourceType === "local" ? "local" : "notion"}>{d.sourceType === "local" ? <FileText size={17} /> : <Database size={17} />}</span>
                <span className="creator-article">
                  <strong>{d.title || "无标题文章"}</strong>
                  <span>{[d.sourceType === "local" ? "本地" : "Notion", d.category, d.hasRecovery ? "有待恢复输入" : d.author || d.digest].filter(Boolean).join(" · ")}</span>
                </span>
                <time>{readableTime(d.updatedAt)}</time>
              </Link>)}
              {!latest && outlines.map((template) => <button type="button" key={template.title} className="creator-recent creator-template"
                disabled={creating || loading} onClick={() => selectOutline(template)}>
                <span className="creator-link-mark"><template.icon size={17} aria-hidden="true" /></span>
                <span className="creator-article"><strong>{template.title}</strong><span>{template.hint}</span></span>
                <span>预览</span><ChevronRight size={15} aria-hidden="true" />
              </button>)}
              {!loading && !loadError && drafts.length === 1 && <div className="creator-library-empty">
                <FolderOpen size={26} aria-hidden="true" />
                <p>下一篇文章会出现在这里。</p>
                <button type="button" className="studio-button studio-button-small" onClick={() => openArchive()}>从文件导入</button>
              </div>}
            </div>
          </section>
          <section className="studio-card creator-links" aria-label="常用入口">
            <div className="section-card-head"><h2>常用入口</h2><Settings size={16} className="studio-muted" /></div>
            {[
              { href: hasNotion ? "/drafts?tab=notion" : "/settings#notion", icon: Database, title: "Notion 来源",
                note: hasNotion ? "选择页面导入到本机" : "连接数据库，按需导入" },
              { href: configured ? "/drafts?tab=wechat" : "/settings#wechat", icon: Smartphone, title: "公众号草稿箱",
                note: account?.draftReadCheck.status === "verified" ? "上次检测可读 · 手动刷新" : configured ? "已存凭据 · 手动读取" : "配置公众号并检测读取" },
              { href: "/settings#ai", icon: Sparkles, title: "AI 创作助手", note: hasAi ? "管理模型与用途" : "可选 · 配置后启用" },
              { href: "/settings#desktop", icon: SlidersHorizontal, title: "工作台偏好", note: "写作、备份与版本" },
            ].map(({ href, icon: Icon, title, note }) => (
              <Link className="creator-recent" key={href} href={href} onNavigate={trackNavigation}>
                <span className="creator-link-mark"><Icon size={17} aria-hidden="true" /></span><span className="creator-article"><strong>{title}</strong><span>{note}</span></span><ChevronRight size={15} />
              </Link>
            ))}
          </section>
        </div>
        <DesktopUpdateChoice />
      </main>
      {outline && <StudioDialog title="写作模板" eyebrow="本机提纲 · 可自由改写" busy={creating}
        onDismiss={() => selectOutline(null)}>
        <div className="creator-stack">
          <fieldset className="creator-inline creator-template-options">
            <legend className="sr-only">选择模板</legend>
            {outlines.map((template) => <button type="button" key={template.title} aria-pressed={template === outline}
              className="studio-button studio-button-small" disabled={creating} onClick={() => selectOutline(template)}>
              <template.icon size={14} aria-hidden="true" />{template.title}
            </button>)}
          </fieldset>
          <pre className="creator-preview">{outline.markdown}</pre>
          {createError && <div className="studio-note" data-tone="danger" role="alert">{createError}</div>}
          <div className="studio-dialog-footer">
            <button type="button" className="studio-button" disabled={creating}
              onClick={() => selectOutline(null)}>取消</button>
            <button type="button" className="studio-button studio-button-primary" disabled={creating}
              onClick={() => void handleCreateDraft(outline)}>用此模板新建</button>
          </div>
        </div>
      </StudioDialog>}
      {archive && archive !== "library" && <ArchiveDialog exportDraft={archive} onClose={() => setArchive(null)} />}
      {archive === "library" && <ArchiveDialog selection={[]} onClose={() => setArchive(null)}
        onImported={(count, firstId) => {
          setArchive(null);
          setImported({ count, firstId });
          void loadOverview();
        }} />}
    </div>
  );
}
