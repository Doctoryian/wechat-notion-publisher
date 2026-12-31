"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { ExternalLink, FolderOpen, Laptop, PanelsTopLeft, RefreshCw, Settings2 } from "lucide-react";

type CloseBehavior = "ask" | "tray" | "quit";
type MinimizeBehavior = "taskbar" | "tray";
type DesktopState = {
  version: string;
  channel: "offline" | "sandbox" | "github" | "notify";
  historyAvailable: boolean;
  systemAvailable: boolean;
  loginState: "off" | "on" | "disabled" | "unavailable";
  closeBehavior: CloseBehavior;
  minimizeBehavior: MinimizeBehavior;
  autoCheck: boolean | null;
  skippedVersion: string | null;
  checkedAt: number | null;
  updateVersion: string | null;
  updateNotes: string;
  canInstall: boolean;
  showUpdateNotice: boolean;
  updateStatus: "disabled" | "idle" | "checking" | "current" | "available" | "check-failed" |
    "confirming" | "downloading" | "installing" | "install-failed" | "needs-save";
};

type DesktopBridge = {
  getState: () => Promise<DesktopState>;
  subscribe: (listener: (state: DesktopState) => void) => () => void;
  check: () => Promise<void>;
  install: (version: string) => Promise<void>;
  later: (version: string) => Promise<void>;
  skip: (version: string) => Promise<void>;
  restore: (version: string) => Promise<void>;
  openHistory: () => Promise<void>;
  openRelease: (version: string) => Promise<void>;
  setAutoCheck: (enabled: boolean) => Promise<void>;
  setCloseBehavior: (behavior: CloseBehavior) => Promise<void>;
  setMinimizeBehavior: (behavior: MinimizeBehavior) => Promise<void>;
  setLogin: (enabled: boolean) => Promise<void>;
  openData: () => Promise<void>;
  openUninstall: () => Promise<void>;
  openPrograms: () => Promise<void>;
};

declare global {
  interface Window {
    workbenchDesktop?: DesktopBridge;
  }
}

const statusText: Record<DesktopState["updateStatus"], string> = {
  disabled: "当前安装包未启用更新通道。",
  idle: "尚未检查更新。",
  checking: "正在检查更新…",
  current: "当前已是最新版本。",
  available: "发现可用更新。",
  "check-failed": "检查失败。请确认网络后重试。",
  confirming: "等待确认。",
  downloading: "正在下载安装包并验证签名…",
  installing: "正在准备关闭工作台并启动安装。",
  "install-failed": "下载或验签失败，未安装。可重新检查。",
  "needs-save": "请先保存草稿，再安装更新；编辑仍保留。",
};

const channelLabel = { offline: "本机版", sandbox: "本机隔离更新源", github: "签名更新", notify: "手动安装版" } as const;
const busyStatuses = new Set(["checking", "confirming", "downloading", "installing"]);
const DesktopContext = createContext<{
  state: DesktopState | null;
  bridge: DesktopBridge | null;
  error: string;
  run: (action: () => Promise<void>) => void;
} | null>(null);

export function DesktopControlsProvider({ children }: { children: ReactNode }) {
  const [bridge, setBridge] = useState<DesktopBridge | null>(null);
  const [state, setState] = useState<DesktopState | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const desktop = window.workbenchDesktop;
    if (!desktop) return;
    setBridge(desktop);
    let active = true;
    let pushed = false;
    const unsubscribe = desktop.subscribe((snapshot) => {
      if (!active) return;
      pushed = true;
      setState(snapshot);
    });
    void desktop.getState().then((snapshot) => {
      if (active && !pushed) setState(snapshot);
    }).catch(() => {
      if (active && !pushed) setError("无法获取桌面设置，请重新打开工作台。");
    });
    return () => { active = false; unsubscribe(); };
  }, []);

  function run(action: () => Promise<void>) {
    setError("");
    void action().catch(() => setError("操作未完成。请检查当前状态后重试。"));
  }

  return <DesktopContext.Provider value={{ state, bridge, error, run }}>
    {children}
    <DesktopUpdateNotice />
  </DesktopContext.Provider>;
}

function NetworkChoice() {
  const desktop = useContext(DesktopContext);
  if (!desktop?.bridge) return null;
  const { bridge, run } = desktop;
  return <div className="desktop-consent space-y-2" data-testid="desktop-consent">
    <p className="desktop-consent-text text-sm font-semibold">自动检查工作台更新？</p>
    <p className="desktop-consent-text text-xs leading-5 text-slate-600">开启后，启动时和每 4 小时会向 GitHub 查询公开版本，包括在托盘运行时。不发送稿件或密钥。</p>
    <div className="desktop-consent-actions flex flex-wrap gap-2">
      <button type="button" className="studio-button studio-button-small" data-testid="desktop-manual-only"
        onClick={() => run(() => bridge.setAutoCheck(false))}>仅手动检查</button>
      <button type="button" className="studio-button studio-button-small studio-button-primary" data-testid="desktop-enable-check"
        onClick={() => run(() => bridge.setAutoCheck(true))}>开启自动检查</button>
    </div>
  </div>;
}

/** An undecided preference must never cover writing or navigation controls. */
export function DesktopUpdateChoice() {
  const desktop = useContext(DesktopContext);
  if (!desktop?.bridge || !desktop.state || desktop.state.autoCheck !== null ||
      desktop.state.updateStatus === "disabled" || desktop.state.showUpdateNotice) return null;
  return <aside aria-label="更新检查偏好" className="studio-card creator-update-choice">
    <NetworkChoice />
    {desktop.error && <p role="alert" className="mt-2 text-sm text-red-700">{desktop.error}</p>}
  </aside>;
}

function ReleaseAction() {
  const desktop = useContext(DesktopContext);
  if (!desktop?.bridge || !desktop.state?.updateVersion) return null;
  const { state, bridge, run } = desktop;
  const version = state.updateVersion;
  if (!version) return null;
  const busy = busyStatuses.has(state.updateStatus);
  const button = "studio-button studio-button-small studio-button-primary";
  return state.canInstall
    ? <button type="button" className={button} data-testid="desktop-install-update" disabled={busy}
        onClick={() => run(() => bridge.install(version))}>下载并安装 v{version}</button>
    : <button type="button" className={button} data-testid="desktop-open-release" disabled={busy}
        onClick={() => run(() => bridge.openRelease(version))}>前往 GitHub 下载 <ExternalLink size={13} aria-hidden="true" /></button>;
}

export function DesktopUpdateNotice({ openDetails }: { openDetails?: () => void }) {
  const desktop = useContext(DesktopContext);
  const [expanded, setExpanded] = useState<string | null>(null);
  const path = usePathname();
  if (!desktop?.bridge || !desktop.state || (path === "/settings" && !openDetails)) return null;
  const { state, bridge, run, error } = desktop;
  const version = state.updateVersion;
  if (!state.showUpdateNotice || !version) return null;
  if (openDetails) return (
    <div role="status" className="mb-3">
      <button type="button" className="studio-button studio-button-small" data-testid="desktop-update-link" onClick={openDetails}>
        <RefreshCw size={14} aria-hidden="true" /> 新版 v{version} 可用 · 查看更新
      </button>
    </div>
  );
  const reviewing = expanded === version;
  const busy = busyStatuses.has(state.updateStatus);
  const panel = "studio fixed inset-x-3 bottom-3 z-40 max-h-[75vh] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-lg sm:inset-x-auto sm:right-4 sm:w-96";
  return <aside aria-label="桌面更新提醒" data-testid="desktop-update-notice" className={panel}>
    <p role="status" className="text-sm font-semibold">工作台 v{version} 可用</p>
    {reviewing && <div className="mt-2 space-y-2 text-xs leading-5 text-slate-600">
      <p>{state.canInstall ? statusText[state.updateStatus] + " 安装前会再次确认。" : "此版本未签名，请在官方发行页核对说明后手动安装。"}</p>
      {state.updateNotes && <p className="max-h-36 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{state.updateNotes}</p>}
    </div>}
    <div className="mt-3 flex flex-wrap gap-2">
      {reviewing ? <ReleaseAction /> : <button type="button" className="studio-button studio-button-small studio-button-primary"
        onClick={() => setExpanded(version)}>查看更新</button>}
      <button type="button" className="studio-button studio-button-small"
        disabled={busy} onClick={() => run(() => bridge.later(version))}>稍后</button>
      <button type="button" className="studio-button studio-button-small studio-button-ghost"
        disabled={busy} onClick={() => run(() => bridge.skip(version))}>跳过此版本</button>
    </div>
    {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}
  </aside>;
}

export function DesktopSettings() {
  const desktop = useContext(DesktopContext);
  if (!desktop?.bridge) return null;
  const { state, bridge, run, error } = desktop;
  if (!state) return error ? <p className="studio-note" role="alert" data-tone="danger">{error}</p> : null;
  const busy = busyStatuses.has(state.updateStatus);
  const enabled = state.updateStatus !== "disabled";
  const version = state.updateVersion;
  const skipped = state.skippedVersion;
  const untrusted = state.channel === "notify";
  return <div className="mb-4" data-testid="desktop-settings">
    <div className="settings-grid">
      <section className="settings-card min-w-0 self-stretch" aria-labelledby="desktop-general-title">
        <div className="settings-card-head">
          <span className="settings-card-icon"><Laptop size={21} aria-hidden="true" /></span>
          <div><h2 id="desktop-general-title">通用</h2><p>自动记住窗口大小、位置和以下选择。</p></div>
        </div>
        <div className="space-y-3 p-4 text-sm">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="min-w-0 font-medium">关闭窗口时
              <select id="desktop-close-behavior" className="studio-control mt-1.5" value={state.closeBehavior}
                onChange={(event) => {
                  const selection = event.target.value as CloseBehavior;
                  run(() => bridge.setCloseBehavior(selection));
                }}>
                <option value="ask">每次询问</option>
                <option value="tray">最小化到托盘</option>
                <option value="quit">退出程序</option>
              </select>
            </label>
            <label className="min-w-0 font-medium">最小化窗口时
              <select id="desktop-minimize-behavior" className="studio-control mt-1.5" value={state.minimizeBehavior}
                onChange={(event) => {
                  const selection = event.target.value as MinimizeBehavior;
                  run(() => bridge.setMinimizeBehavior(selection));
                }}>
                <option value="taskbar">保留在任务栏</option>
                <option value="tray">最小化到托盘</option>
              </select>
            </label>
          </div>
          <p className="text-xs leading-5 text-slate-600">双击托盘图标返回当前稿件，右键可退出程序。</p>
          {state.systemAvailable && <>
            <label className="flex items-center gap-2">
              <input type="checkbox" className="size-4 accent-emerald-700" data-testid="desktop-login"
                disabled={state.loginState === "unavailable"} checked={state.loginState === "on"}
                onChange={(event) => {
                  const checked = event.target.checked;
                  run(() => bridge.setLogin(checked));
                }} /> 登录 Windows 时启动工作台
            </label>
            {state.loginState === "disabled" && <p className="text-xs text-amber-800">Windows 已禁用此启动项。重新勾选可启用。</p>}
            {state.loginState === "unavailable" && <p className="text-xs text-amber-800">无法读取启动项，请在 Windows 设置中查看。</p>}
            <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-3">
              <button type="button" className="studio-button studio-button-small" data-testid="desktop-open-data" onClick={() => run(bridge.openData)}>
                <FolderOpen size={14} aria-hidden="true" /> 打开数据目录</button>
              <button type="button" className="studio-button studio-button-small" data-testid="desktop-uninstall" onClick={() => run(bridge.openUninstall)}>
                <Settings2 size={14} aria-hidden="true" /> Windows 卸载设置</button>
            </div>
            <div className="space-y-2 rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">
              <p>在 Windows 中搜索「公众号写作工作台」或 <span lang="en">Wechat Notion Workbench</span>。
                卸载前请保存稿件并从托盘退出。稿件、图片、加密凭据和偏好会保留在本机。</p>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span>找不到应用？打开控制面板，按 <kbd>F5</kbd> 刷新列表。</span>
                <button type="button" className="studio-button studio-button-small" data-testid="desktop-programs"
                  onClick={() => run(bridge.openPrograms)}>
                  <PanelsTopLeft size={14} aria-hidden="true" /> 程序和功能</button>
              </div>
            </div>
          </>}
        </div>
      </section>
      <section className="settings-card min-w-0 self-stretch" aria-labelledby="desktop-about-title" id="desktop-about">
        <div className="settings-card-head">
          <span className="settings-card-icon"><RefreshCw size={20} aria-hidden="true" className={state.updateStatus === "checking" ? "animate-spin" : ""} /></span>
          <div className="min-w-0 flex-1"><h2 id="desktop-about-title">关于与更新</h2><p>公众号写作工作台 · {channelLabel[state.channel]}</p></div>
          <span className="studio-badge self-center" data-testid="desktop-current-version">当前版本 v{state.version}</span>
        </div>
        <div className="space-y-3 p-4 text-sm">
          <div className="flex flex-wrap gap-2">
            <button type="button" className="studio-button studio-button-small" data-testid="desktop-check-update"
              disabled={!enabled || busy} onClick={() => run(bridge.check)}>
              {state.updateStatus === "check-failed" ? "重新检查" : state.updateStatus === "checking" ? "正在检查…" : "检查更新"}</button>
            {state.historyAvailable && <button type="button" className="studio-button studio-button-small"
              onClick={() => run(bridge.openHistory)}>更新记录 <ExternalLink size={13} aria-hidden="true" /></button>}
          </div>
          <p role="status" data-testid="desktop-update-status" data-status={state.updateStatus} className="text-sm">
            {state.updateStatus === "available" && version ? "发现新版 v" + version : statusText[state.updateStatus]}
            {state.checkedAt && <span className="mt-1 block text-xs text-slate-600">上次成功检查：{new Date(state.checkedAt).toLocaleString("zh-CN")}</span>}
          </p>
          <details className="creator-release-notes" data-testid="desktop-local-notes">
            <summary>当前版本 v{state.version} · 使用说明</summary>
            <p>本机文章管理、历史恢复、备份导入、素材复用与专注写作。可在「偏好与版本」修改每页篇数与备份策略。</p>
            <p>仅在主动检测时读取远端连接。建稿前会再次确认目标公众号。</p>
            <p>更新通道：{channelLabel[state.channel]} · {state.autoCheck === true ? "已允许自动检查" : state.autoCheck === false ? "仅手动检查" : "尚未选择自动检查"}</p>
          </details>
          {version && <div className="space-y-2">
            {state.updateNotes && <details className="rounded-lg bg-slate-50 px-3 py-2 text-sm">
              <summary className="cursor-pointer font-medium">v{version} 更新说明</summary>
              <p className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs leading-5 text-slate-700 [overflow-wrap:anywhere]"
                data-testid="desktop-release-notes">{state.updateNotes}</p>
            </details>}
            <div className="flex flex-wrap gap-2">
              <ReleaseAction />
            {state.showUpdateNotice && <button type="button" className="studio-button studio-button-small" disabled={busy} onClick={() => run(() => bridge.later(version))}>稍后</button>}
              {skipped !== version && <button type="button" className="studio-button studio-button-small" data-testid="desktop-skip-update"
                disabled={busy} onClick={() => run(() => bridge.skip(version))}>跳过此版本</button>}
            </div>
          </div>}
          {skipped && <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            已跳过 v{skipped} 的提醒
            <button type="button" className="studio-button studio-button-small" data-testid="desktop-unskip-update"
              disabled={busy} onClick={() => run(() => bridge.restore(skipped))}>恢复提醒</button>
          </div>}
          {(untrusted || (!enabled && state.historyAvailable)) && <p className="text-xs leading-5 text-slate-600">
            此版本未签名。请前往 GitHub 核对版本并手动下载安装，工作台不会自动下载或运行安装包。
          </p>}
          {enabled && <div className="border-t border-slate-100 pt-3">
            {state.autoCheck === null ? <NetworkChoice /> : <>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="size-4 accent-emerald-700" data-testid="desktop-auto-check" checked={state.autoCheck}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    run(() => bridge.setAutoCheck(checked));
                  }} /> 自动检查更新
              </label>
              <p className="mt-1 text-xs leading-5 text-slate-600">
                {state.autoCheck ? "启动后及每 4 小时检查一次，在托盘运行时也会提醒。" : "仅在点击检查时查询版本。"}
              </p>
            </>}
          </div>}
        </div>
      </section>
    </div>
    {error && <p className="studio-note mt-3" role="alert" data-tone="danger">{error}</p>}
  </div>;
}
