"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Laptop, RefreshCw } from "lucide-react";

type CloseBehavior = "ask" | "tray" | "quit";
type DesktopState = {
  version: string;
  channel: "offline" | "sandbox" | "github";
  historyAvailable: boolean;
  closeBehavior: CloseBehavior;
  autoCheck: boolean;
  checkedAt: number | null;
  updateVersion: string | null;
  showUpdateNotice: boolean;
  updateStatus: "disabled" | "idle" | "checking" | "current" | "available" | "check-failed" |
    "confirming" | "downloading" | "installing" | "install-failed" | "needs-save";
};

type DesktopBridge = {
  getState: () => Promise<DesktopState>;
  subscribe: (listener: (state: DesktopState) => void) => () => void;
  check: () => Promise<void>;
  install: (version: string) => Promise<void>;
  later: () => Promise<void>;
  openHistory: () => Promise<void>;
  setAutoCheck: (enabled: boolean) => Promise<void>;
  setCloseBehavior: (behavior: CloseBehavior) => Promise<void>;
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

const channelLabel = { offline: "本机版", sandbox: "本机隔离更新源", github: "GitHub 正式版" } as const;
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

function DesktopUpdateNotice() {
  const desktop = useContext(DesktopContext);
  const [expanded, setExpanded] = useState<string | null>(null);
  const version = desktop?.state?.updateVersion;
  if (!desktop?.bridge || !desktop.state?.showUpdateNotice || !version) return null;
  const { state, bridge, run, error } = desktop;
  const reviewing = expanded === version;
  const busy = busyStatuses.has(state.updateStatus);
  return <aside aria-label="桌面更新提醒" data-testid="desktop-update-notice"
    className="fixed inset-x-3 bottom-3 z-40 sm:inset-x-auto sm:right-4 sm:w-96">
    <div className="studio-note flex-wrap shadow-lg" data-tone="success">
      <div className="w-full" role="status">
        <strong>新版 v{version} 可用</strong>
        {reviewing && <p>{statusText[state.updateStatus]} 不会未经确认自动安装。</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {reviewing
          ? <button type="button" className="studio-button studio-button-small studio-button-primary"
              disabled={busy} onClick={() => run(() => bridge.install(version))}>下载并安装</button>
          : <button type="button" className="studio-button studio-button-small"
              onClick={() => setExpanded(version)}>查看更新</button>}
        <button type="button" className="studio-button studio-button-small"
          disabled={busy} onClick={() => run(bridge.later)}>稍后</button>
      </div>
      {error && <p role="alert" className="w-full">{error}</p>}
    </div>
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

  return <div className="mb-4 space-y-3" data-testid="desktop-settings">
    <section className="settings-card" aria-labelledby="desktop-general-title">
      <div className="settings-card-head">
        <span className="settings-card-icon"><Laptop size={21} aria-hidden="true" /></span>
        <div><h2 id="desktop-general-title">通用</h2><p>关闭方式只记在本机，随时可改。</p></div>
      </div>
      <div className="p-4">
        <label htmlFor="desktop-close-behavior" className="block font-medium">关闭窗口时</label>
        <select id="desktop-close-behavior" className="studio-control mt-2 w-full max-w-xs"
          value={state.closeBehavior} onChange={(event) => {
            const selection = event.target.value as CloseBehavior;
            run(() => bridge.setCloseBehavior(selection));
          }}>
          <option value="ask">每次询问</option>
          <option value="tray">最小化到托盘</option>
          <option value="quit">退出程序</option>
        </select>
        <p className="mt-2 text-sm">缩到托盘时，双击托盘图标返回当前稿件；右键可退出程序。</p>
      </div>
    </section>

    <section className="settings-card" aria-labelledby="desktop-about-title" id="desktop-about">
      <div className="settings-card-head">
        <span className="settings-card-icon"><RefreshCw size={21} aria-hidden="true" /></span>
        <div><h2 id="desktop-about-title">关于与更新</h2><p>公众号写作工作台 · {channelLabel[state.channel]}</p></div>
      </div>
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="studio-badge" data-testid="desktop-current-version">当前版本 v{state.version}</span>
          <button type="button" className="studio-button studio-button-small" data-testid="desktop-check-update"
            disabled={!enabled || busy} onClick={() => run(bridge.check)}>检查更新</button>
          <button type="button" className="studio-button studio-button-small"
            disabled={!state.historyAvailable} onClick={() => run(bridge.openHistory)}>
            {!enabled && state.historyAvailable ? "查看 GitHub 发行页" : "更新记录"}
          </button>
          {version && <button type="button" className="studio-button studio-button-small studio-button-primary"
            data-testid="desktop-install-update" disabled={busy}
            onClick={() => run(() => bridge.install(version))}>下载并安装 v{version}</button>}
        </div>
        <p role="status" data-testid="desktop-update-status" data-status={state.updateStatus} className="text-sm">
          {!enabled && state.historyAvailable
            ? "此版本未签名，不会自动检查或安装更新。请前往 GitHub 核对版本并手动下载安装。"
            : statusText[state.updateStatus]} {state.checkedAt ? `上次成功检查：${new Date(state.checkedAt).toLocaleString("zh-CN")}` : ""}
        </p>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" data-testid="desktop-auto-check" disabled={!enabled} checked={enabled && state.autoCheck}
            onChange={(event) => {
              const checked = event.target.checked;
              run(() => bridge.setAutoCheck(checked));
            }} /> 自动检查更新（启动后和运行期间，包括缩到托盘时）
        </label>
        {error && <p className="studio-note" role="alert" data-tone="danger">{error}</p>}
      </div>
    </section>
  </div>;
}
