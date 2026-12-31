"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ChevronRight, CircleCheck, ClipboardCopy, Database, ExternalLink, LifeBuoy, Loader2, Palette, Settings2, Smartphone, Sparkles, Terminal } from "lucide-react";
import { apiJson } from "@/lib/client-api";
import { remember, updatePreferences } from "@/lib/draft-library";
import type { CreatorPreferences } from "@/lib/creator-preferences";
import type { NotionSourcePublic, WechatAccountPublic } from "@/lib/types";
import { StudioDialog, StudioField } from "../workbench-ui";

const groups = [
  { id: "wechat", icon: Smartphone, title: "微信公众号" },
  { id: "notion", icon: Database, title: "Notion 来源" },
  { id: "ai", icon: Sparkles, title: "AI 模型" },
  { id: "themes", icon: Palette, title: "自定义主题" },
  { id: "desktop", icon: Settings2, title: "偏好与版本" },
  { id: "scripts", icon: Terminal, title: "本机脚本" },
] as const;
export type SettingsGroup = typeof groups[number]["id"];

export const groupHelp: Record<SettingsGroup, string> = {
  wechat: "连接公众号后，可将文章送到草稿箱。只写作或复制富文本可以跳过。",
  notion: "从已授权的页面或数据库导入文章。只读导入不需要开放写入权限。",
  ai: "按需添加模型。留空也可以写作、排版、检查文字和导出。",
  themes: "管理自定义排版样式，内置主题可在写作页直接使用。",
  desktop: "调整工作台偏好，管理本机备份和版本信息。",
  scripts: "按需启用本机脚本访问。日常写作无需配置。",
};

export function SetupAddress({ href, label, desktop }: { href: string; label: string; desktop: boolean }) {
  const [status, setStatus] = useState<"ready" | "copied" | "manual">("ready");
  if (!desktop) return <a href={href} target="_blank" rel="noreferrer" className="settings-guide-link">
    {label} <ExternalLink size={12} aria-hidden="true" className="inline" />
  </a>;
  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(href);
      setStatus("copied");
    } catch {
      setStatus("manual");
    }
  }
  return <span className="setup-address">
    <button type="button" className="settings-guide-link" onClick={() => void copyAddress()}>
      <ClipboardCopy size={12} aria-hidden="true" />复制{label}地址
    </button>
    <span role="status">
      {status === "copied" ? "已复制，请在浏览器打开" : status === "manual" ? "无法自动复制，请选中下方地址复制" : ""}
    </span>
    {status === "manual" && <input type="text" readOnly aria-label={label + "地址"} className="setup-address-fallback"
      value={href} onFocus={(event) => event.currentTarget.select()} />}
  </span>;
}

export function readSettingsGroup(product: boolean): SettingsGroup {
  const hash = window.location.hash.slice(1);
  if (hash === "desktop-about") return "desktop";
  const group = groups.find((item) => item.id === hash && (!product || item.id !== "scripts"));
  return group?.id ?? (window.workbenchDesktop ? "desktop" : "wechat");
}

export function ConnectionGuide({ active, select, product, accounts, sources, aiReady }: {
  active: SettingsGroup; select: (id: SettingsGroup) => void; product: boolean;
  accounts: WechatAccountPublic[]; sources: NotionSourcePublic[]; aiReady: boolean;
}) {
  const [wizard, setWizard] = useState(false);
  const configured = accounts.some((a) => a.hasSecret);
  const steps = [
    { id: "wechat", title: "选择目标公众号", ready: configured,
      help: configured ? "用「检测草稿箱读取」确认网络和读取权限，建稿仍需逐次确认。" : "输入 AppID 和 AppSecret。只做本地排版时可跳过。" },
    { id: "notion", title: "连接文章来源", ready: sources.some((s) => s.hasToken),
      help: "在 Notion 给目标数据库单独授权读取，粘贴密钥和库链接，保存后点击「检测读取」。默认不回写。" },
    { id: "ai", title: "选择创作模型", ready: aiReady,
      help: "按排版或配图用途选择模型。配置不调用模型，实际生成可能产生费用。" },
  ] as const;
  return <nav className="creator-settings-nav" aria-label="设置分组">
    {groups.filter((item) => !product || item.id !== "scripts").map(({ id, icon: Icon, title }) =>
      <button type="button" key={id} className="creator-settings-tab" data-testid={"settings-group-" + id}
        aria-current={active === id ? "page" : undefined} onClick={() => select(id)}>
        <Icon size={16} />{title}
      </button>)}
    <button type="button" className="creator-settings-tab" onClick={() => setWizard(true)}><LifeBuoy size={16} />配置向导</button>
    {wizard && <StudioDialog title="按需连接工作台" eyebrow="配置向导" onDismiss={() => setWizard(false)}>
      <div className="creator-stack">
        <p className="studio-muted">本地写作无需配置。只连接你要用的服务，保存凭据不等于权限已通过。</p>
        {steps.map(({ id, title, ready, help }, i) =>
          <button type="button" className="creator-guide-step" key={id} onClick={() => { setWizard(false); select(id); }}>
            <strong>{ready ? <CircleCheck size={16} /> : (i + 1) + ". "} {title} · {ready ? "已有配置" : "可选"}</strong>
            <p>{help}</p><ChevronRight size={16} />
          </button>)}
        <Link className="studio-button studio-button-primary" href="/">回到工作台开始写作</Link>
      </div>
    </StudioDialog>}
  </nav>;
}

export function CheckNotionSource({ source }: { source: NotionSourcePublic }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  async function check() {
    if (busy) return;
    setBusy(true); setResult(null);
    try {
      const res = await apiJson<{ readable?: boolean; error?: string }>("/api/settings", {
        method: "POST", body: JSON.stringify({ action: "check_notion_read", sourceId: source.id }),
      });
      setResult(res.ok && res.data.readable
        ? { ok: true, message: "已验证可读；未导入内容，未测试回写。" }
        : { ok: false, message: res.data.error || "请重新核对只读授权。" });
    } catch {
      setResult({ ok: false, message: "未收到检测结果，请先检查本机服务。" });
    } finally { setBusy(false); }
  }
  return <div className="creator-stack mt-2">
    <div className="creator-inline">
      <button type="button" disabled={busy || !source.hasToken} className="studio-button studio-button-small" onClick={() => void check()}>
        {busy && <Loader2 size={14} className="animate-spin" />}检测读取
      </button>
      <Link className="studio-button studio-button-small" href="/drafts?tab=notion" onNavigate={() => { remember("wxpub_notion", source.id); }}>去导入</Link>
    </div>
    {result && <p className="studio-note" role="status" data-tone={result.ok ? "success" : "danger"}>{result.message}</p>}
  </div>;
}

export function CreatorPreferencesCard({ initial, onSaved, diagnosticCounts }: {
  initial: CreatorPreferences; onSaved: (next: CreatorPreferences) => void;
  diagnosticCounts: { wechat: number; notion: number; ai: number };
}) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [status, setStatus] = useState("正在检查本机服务…");
  const [copied, setCopied] = useState("");
  useEffect(() => {
    let active = true;
    void apiJson<{ backups: unknown[] }>("/api/drafts", {
      method: "POST", body: JSON.stringify({ action: "backup_list" }),
    }).then((result) => {
      if (active) setStatus(result.ok ? "本机存储可读 · 备份 " + result.data.backups.length + " 份" : "本机备份不可读");
    }).catch(() => { if (active) setStatus("本机服务未响应"); });
    return () => { active = false; };
  }, []);
  async function save(patch: Partial<CreatorPreferences>) {
    if (saving) return;
    setSaving(true); setMessage("");
    try {
      onSaved(await updatePreferences(patch));
      setMessage("已保存到本机。重新打开文章库或稿件后应用。");
    } catch { setMessage("保存失败，仍保留原偏好。"); } finally { setSaving(false); }
  }
  const summary = status + " · 已配置：公众号 " + diagnosticCounts.wechat + "、Notion " + diagnosticCounts.notion + "、AI " + diagnosticCounts.ai;
  return <section className="settings-card creator-preferences">
    <div className="settings-card-head"><Settings2 size={20} /><div><h2>写作与数据</h2><p>仅影响这台电脑上的工作台。</p></div></div>
    <fieldset disabled={saving} className="creator-stack section-card-body text-sm">
      <StudioField label="文章库每页篇数">
        <select className="studio-control" value={initial.pageSize} onChange={(e) => void save({ pageSize: Number(e.target.value) as CreatorPreferences["pageSize"] })}>
          {[5, 10, 20].map((size) => <option key={size} value={size}>{size} 篇</option>)}
        </select>
      </StudioField>
      <label className="creator-inline"><input type="checkbox" checked={initial.focusOnOpen} onChange={(e) => void save({ focusOnOpen: e.target.checked })} />打开稿件时进入专注模式</label>
      <label className="creator-inline"><input type="checkbox" checked={!initial.guideDismissed} onChange={(e) => void save({ guideDismissed: !e.target.checked })} />在首页显示新手引导</label>
      <label className="creator-inline"><input type="checkbox" checked={initial.autoBackup} onChange={(e) => void save({ autoBackup: e.target.checked })} />每日自动备份在库文章及本地图片</label>
      <p className="studio-muted text-xs">保留最近 7 个备份日，关闭不会删除已有备份。备份和原稿在同一台电脑，建议定期从文章库另行导出。</p>
      {message && <p className="studio-note" role="status">{message}</p>}
      <div className="creator-divider creator-stack">
        <strong>本机诊断</strong>
        <p className="studio-muted text-xs" data-testid="local-diagnostics">{summary}</p>
        <div className="creator-inline">
          <button type="button" className="studio-button studio-button-small" onClick={async () => {
            try { await navigator.clipboard.writeText(summary); setCopied("已复制上方摘要。"); }
            catch { setCopied("系统未允许复制，可选中上方摘要手动复制。"); }
          }}><ClipboardCopy size={14} />复制诊断摘要</button>
          <span role="status" className="studio-muted text-xs">{copied || "不包含账号名称、密钥、地址或正文。"}</span>
        </div>
      </div>
    </fieldset>
  </section>;
}
