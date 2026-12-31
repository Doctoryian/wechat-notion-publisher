"use strict";

const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, screen, session, shell, Tray } = require("electron");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { createDesktopPreferences, createDesktopUpdater, isManagedDesktopRequest, readDesktopRuntime } = require("./desktop-controls.cjs");
const { fitWindow, bindWindowPreferences, createSystemActions } = require("./windows-integration.cjs");

const desktopDirectory = path.dirname(module.filename);
const loopback = "127.0.0.1";
const sessionHeader = "x-workbench-preview-session";
const packageInfo = require("./package.json");
const productRuntime = readDesktopRuntime(packageInfo) === "product";
const releaseProfile = packageInfo.workbenchRelease;
const release = releaseProfile === undefined ? null : require("./release-update.cjs");
const releaseUpdater = release?.createReleaseUpdater(releaseProfile, os.userInfo().username);
const sandboxRelease = releaseUpdater?.sandbox === true;
const title = release ? "公众号写作工作台 · 本机版" : "公众号写作工作台 · 本机凭据预览（离线）";
const smokePrefix = "--poc-smoke-result=";
const smokeArg = (!release || sandboxRelease) ? process.argv.find((arg) => arg.startsWith(smokePrefix)) : undefined;
const smokeResult = smokeArg ? path.resolve(smokeArg.slice(smokePrefix.length)) : null;
const smokeRun = process.argv.find((arg) => arg.startsWith("--poc-smoke-run="))?.slice("--poc-smoke-run=".length);
const smokeReopen = process.argv.includes("--poc-smoke-reopen");
const evidence = { checked: [], version: app.getVersion(), status: "not-completed" };
const testChoices = sandboxRelease && smokeResult ? { close: 2, install: false, confirmations: 0 } : null;

let window;
let server;
let origin;
let port;
let runningError;
let handledQuit = false;
let stopping = false;
let externalBlocked = 0;
let activeUpdate = releaseUpdater;
let pendingInstall;
let updateBlocked = 0;
let preferences;
let desktopUpdater;
let tray;
let trayNoticeVersion;
let explicitExit = false;
let rememberQuit = false;
let askingClose = false;
let systemActions;
let loginState = "unavailable";

app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.setAppUserModelId(release?.releaseProduct.appId ?? "local.evidence.wechatnotion.credentials");

function isolatedSmokeRoot() {
  if (!smokeResult) return null;
  if (!/^[a-z0-9-]{12,48}$/.test(smokeRun ?? "")) throw new Error("验收需要独立的合成数据运行 ID。");
  const root = path.join(os.tmpdir(), "workbench-credential-smoke-" + smokeRun);
  if (!smokeReopen) fs.mkdirSync(root);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("验收目录无效。");
  return root;
}

const smokeRoot = isolatedSmokeRoot();
if (smokeRoot) {
  const profile = path.join(smokeRoot, "chromium");
  fs.mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
  app.disableHardwareAcceleration();
}

function choosePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once("error", reject);
    listener.listen(0, loopback, () => {
      const address = listener.address();
      listener.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function childEnv(dataDir, token, serverPort) {
  const env = {};
  for (const key of ["SystemRoot", "windir", "ComSpec", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {
    ...env,
    Path: path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
    NODE_ENV: "production",
    HOSTNAME: loopback,
    PORT: String(serverPort),
    NEXT_TELEMETRY_DISABLED: "1",
    APP_DATA_DIR: dataDir,
    ...(productRuntime ? { APP_DESKTOP_PRODUCT: "1" } : { APP_DESKTOP_CREDENTIALS_ONLY: "1" }),
    APP_PREVIEW_SESSION: token,
  };
}

async function waitFor(check, label, timeout = 15000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (runningError) throw runningError;
    const value = await check();
    if (value) return value;
    await wait(160);
  }
  throw new Error("等待超时：" + label);
}

async function rendererJson(endpoint, method = "GET", data) {
  return window.webContents.executeJavaScript("(" + (async (address, verb, body) => {
    const headers = new Headers();
    if (verb !== "GET") {
      const reply = await fetch("/api/session", { cache: "no-store" });
      const { csrfToken } = await reply.json();
      headers.set("x-workbench-csrf", csrfToken);
      headers.set("content-type", "application/json");
    }
    const response = await fetch(address, { method: verb, headers, body: JSON.stringify(body), cache: "no-store" });
    return { status: response.status, data: await response.json() };
  }).toString() + ")(" + [endpoint, method, data].map((value) => JSON.stringify(value) ?? "undefined").join(",") + ")");
}

function queueInstall(staged) {
  if (!activeUpdate || stopping || pendingInstall || !window || window.isDestroyed()) {
    throw new Error("当前不能安装更新。");
  }
  pendingInstall = staged;
  window.close();
}

async function discardUpdate(staged) {
  if (!staged || !activeUpdate?.discard) return;
  try {
    await activeUpdate.discard(staged);
  } catch (error) {
    console.error("无法清理本次更新下载：" + (error.code ?? "cleanup_failed"));
  }
}

function reportDesktopError(error) {
  console.error("桌面操作未完成：", error.code ?? error.name);
}

function desktopState() {
  const { closeBehavior, minimizeBehavior, autoCheck, skippedVersion } = preferences.get();
  return {
    version: app.getVersion(),
    channel: !activeUpdate ? "offline" : activeUpdate.sandbox ? "sandbox" : activeUpdate.canInstall ? "github" : "notify",
    historyAvailable: productRuntime && Boolean(release),
    systemAvailable: productRuntime && process.platform === "win32",
    loginState, closeBehavior, minimizeBehavior, autoCheck, skippedVersion,
    ...desktopUpdater.snapshot(),
  };
}

function refreshLoginState() {
  try { loginState = systemActions.loginState(); }
  catch (error) {
    loginState = "unavailable";
    reportDesktopError(error);
  }
}

function sendDesktopState() {
  if (!window || window.isDestroyed() || stopping) return;
  const state = desktopState();
  const contents = window.webContents;
  if (contents.getURL().startsWith(`${origin}/`)) contents.send("workbench:desktop-state", state);
  if (!tray || tray.isDestroyed()) return;
  tray.setToolTip(state.showUpdateNotice ? `公众号写作工作台 · 新版 v${state.updateVersion} 可用` : "公众号写作工作台");
  if (!window.isVisible() && state.showUpdateNotice && state.updateStatus === "available" && trayNoticeVersion !== state.updateVersion) {
    trayNoticeVersion = state.updateVersion;
    try {
      tray.displayBalloon({ title: "工作台有可用更新", content: `新版 v${state.updateVersion}。打开工作台查看。`,
        iconType: "info", noSound: true, respectQuietTime: true });
    } catch (error) { reportDesktopError(error); }
  }
}

function showWorkbench() {
  if (!window || window.isDestroyed() || stopping) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function requestExit() {
  if (!window || window.isDestroyed()) return;
  explicitExit = true;
  window.close();
}

function showTray() {
  if (!tray || tray.isDestroyed()) {
    const icon = nativeImage.createFromPath(path.join(desktopDirectory, "tray-icon.png"));
    if (icon.isEmpty()) throw new Error("缺少托盘图标。");
    const menu = Menu.buildFromTemplate([
      { label: "打开工作台", click: showWorkbench },
      ...(activeUpdate ? [{ label: "检查更新…", click: () => { void checkFromMenu().catch(reportDesktopError); } }] : []),
      { type: "separator" },
      { label: "退出程序", click: requestExit },
    ]);
    const created = new Tray(icon);
    try {
      created.setContextMenu(menu);
      created.on("double-click", showWorkbench);
      created.on("balloon-click", showWorkbench);
      tray = created;
    } catch (error) {
      created.destroy();
      throw error;
    }
  }
  window.hide();
  sendDesktopState();
}

function rememberCloseBehavior(behavior) {
  try {
    if (preferences.set("closeBehavior", behavior)) sendDesktopState();
  } catch (error) {
    reportDesktopError(error);
    if (window && !window.isDestroyed()) dialog.showErrorBox(title, "无法记住关闭方式，请在设置中重试。");
  }
}

function minimizeToTray(remember = false) {
  if (stopping || pendingInstall || explicitExit || !window || window.isDestroyed()) return;
  try {
    showTray();
    if (remember) rememberCloseBehavior("tray");
  } catch (error) {
    reportDesktopError(error);
    showWorkbench();
    dialog.showErrorBox(title, "托盘不可用，工作台仍保持打开。");
  }
}

async function askBeforeClosing() {
  if (askingClose) return;
  askingClose = true;
  try {
    const choice = testChoices ? { response: testChoices.close, checkboxChecked: true } : await dialog.showMessageBox(window, {
      type: "question", title, message: "关闭窗口时要怎么做？",
      detail: "缩到托盘后可双击图标返回当前稿件。关闭方式可在「设置 → 通用」修改。",
      buttons: ["最小化到托盘", "退出程序", "取消"], defaultId: 0, cancelId: 2,
      checkboxLabel: "记住我的选择", checkboxChecked: true,
    });
    if (stopping || explicitExit || pendingInstall || !window || window.isDestroyed()) return;
    if (choice.response === 0) minimizeToTray(choice.checkboxChecked);
    if (choice.response === 1) {
      rememberQuit = choice.checkboxChecked;
      requestExit(); // Only persist after a real close, never after an unsaved-draft veto.
    }
  } finally { askingClose = false; }
}

function handleWindowClose(event) {
  if (explicitExit || pendingInstall || stopping) return;
  const mode = preferences.get().closeBehavior;
  if (mode === "quit") return;
  event.preventDefault();
  if (mode === "tray") minimizeToTray();
  else void askBeforeClosing().catch((error) => {
    reportDesktopError(error);
    showWorkbench();
    dialog.showErrorBox(title, "无法打开关闭选项，工作台仍保持打开。");
  });
}

async function checkFromMenu() {
  showWorkbench();
  await desktopUpdater.check();
  if (!window || window.isDestroyed() || stopping) return;
  const state = desktopState();
  const message = state.updateStatus === "available" ? `发现新版 v${state.updateVersion}，请在连接设置 → 偏好与版本 → 关于与更新中查看。`
    : state.updateStatus === "current" ? "当前已是最新版本。"
      : state.updateStatus === "check-failed" ? "检查失败，请确认网络后重试。" : "已有更新操作正在进行。";
  await dialog.showMessageBox(window, { message }).catch(reportDesktopError);
}

function bindDesktopControls(dataDir) {
  preferences = createDesktopPreferences(path.join(app.getPath("userData"), "workbench"), reportDesktopError,
    { sandbox: sandboxRelease });
  systemActions = createSystemActions({ app, shell, dataDir, enabled: productRuntime && process.platform === "win32" });
  refreshLoginState();
  desktopUpdater = createDesktopUpdater({
    version: app.getVersion(), updater: activeUpdate,
    getAutoCheck: () => preferences.get().autoCheck,
    getSkippedVersion: () => preferences.get().skippedVersion,
    saveSkippedVersion: (value) => preferences.set("skippedVersion", value),
    onChange: sendDesktopState, onError: reportDesktopError,
    async confirm(version) {
      if (!window || window.isDestroyed()) return false;
      if (testChoices) {
        testChoices.confirmations++;
        return testChoices.install;
      }
      const answer = await dialog.showMessageBox(window, {
        type: "question", title: "工作台更新", message: `下载并安装 v${version}？`,
        detail: "下载安装前会验证签名。请先保存草稿，未保存的编辑不会被强制关闭。",
        buttons: ["稍后", "下载安装"], defaultId: 0, cancelId: 0,
      });
      return answer.response === 1;
    },
    queue: queueInstall, discard: discardUpdate,
  });
  ipcMain.handle("workbench:desktop-action", async (event, action, value) => {
    if (stopping || !isManagedDesktopRequest(window, origin, event)) throw new Error("仅本机桌面主窗口可用。");
    switch (action) {
      case "state": return desktopState();
      case "check": return desktopUpdater.check();
      case "install":
        if (activeUpdate?.canInstall !== true) throw new Error("本机版仅支持手动下载安装。");
        return desktopUpdater.install(value);
      case "later": return desktopUpdater.later(value);
      case "skip": return desktopUpdater.skip(value);
      case "restore": return desktopUpdater.restore(value);
      case "release":
        if (!productRuntime || !activeUpdate || !value || desktopUpdater.snapshot().updateVersion !== value) {
          throw new Error("版本已变化，请重新检查。");
        }
        return shell.openExternal(release.releasePage(value));
      case "auto":
        if (!activeUpdate) throw new Error("未启用更新。");
        if (preferences.set("autoCheck", value)) desktopUpdater.configureSchedule();
        sendDesktopState();
        return;
      case "minimize-behavior":
        if (preferences.set("minimizeBehavior", value)) sendDesktopState();
        return;
      case "login":
        try { systemActions.setLogin(value); }
        finally { refreshLoginState(); sendDesktopState(); }
        return;
      case "open-data": return systemActions.openData();
      case "uninstall": return systemActions.openUninstall();
      case "programs": return systemActions.openPrograms();
      case "close-behavior":
        if (preferences.set("closeBehavior", value)) sendDesktopState();
        return;
      case "history":
        if (!desktopState().historyAvailable) throw new Error("当前模式不能打开公开发行页。");
        return shell.openExternal(`https://github.com/${release.releaseProduct.repository}/releases`);
      default: throw new Error("未知桌面操作。");
    }
  });
}

async function smoke(executable, dataDir) {
  const credentials = require("./installed-credentials-smoke.cjs");
  const ctx = { executable, evidence, origin, rendererJson, smokeRoot, dataDir, waitFor, window,
    update: activeUpdate, sandboxRelease, queueInstall, blocked: () => updateBlocked, testChoices,
    tray: () => tray, exit: requestExit };
  if (sandboxRelease) {
    assert.equal(dataDir, path.join(process.env.LOCALAPPDATA, release.releaseProduct.dataDirectory, "data"));
    evidence.checked.push("guest-default-release-appdata-path");
  }
  if (smokeReopen) {
    if (activeUpdate) await require("./r1-installed-smoke.cjs").verifyReopened(ctx);
    await credentials.reopened(ctx);
    evidence.status = "workbench-checks-passed";
    requestExit();
    return;
  }

  await waitFor(() => window.webContents.executeJavaScript("document.body.innerText.includes('还没有本地稿件')"),
    "首屏打开本机空稿库");
  evidence.checked.push("desktop-window-and-clean-draft-library");

  const unsigned = await fetch(origin + "/api/settings", { signal: AbortSignal.timeout(1500) });
  assert.equal(unsigned.status, 403, "outside renderer request is rejected");
  for (const api of ["/api/settings", "/api/ai", "/api/notion", "/api/publish", "/api/v1/publish"]) {
    assert.equal((await rendererJson(api, "POST", { fixture: true })).status, 403);
  }
  for (const action of ["check_wechat_read", "upsert_wechat", "upsert_notion", "rotate_local_api_token"]) {
    assert.equal((await rendererJson("/api/settings", "POST", { action })).status, 403);
  }
  const sessionState = (await rendererJson("/api/session")).data;
  assert.equal(sessionState.isolatedTestMode, false);
  assert.equal(sessionState.desktopCredentialsOnly, true);
  evidence.checked.push("external-operations-and-untrusted-local-clients-blocked");

  const initial = "# 桌面安装验证\n\n断网写稿夹具";
  const result = await rendererJson("/api/drafts", "POST", { title: "桌面安装验证", markdown: initial });
  assert.equal(result.status, 201);
  const draft = result.data.draft;
  const url = origin + "/editor/" + encodeURIComponent(draft.id);
  await window.loadURL(url);
  const editor = '[aria-label="Markdown 正文编辑器"]';
  await waitFor(() => window.webContents.executeJavaScript("Boolean(document.querySelector(" + JSON.stringify(editor) + "))"),
    "打开写作页");
  await window.webContents.executeJavaScript("document.querySelector(" + JSON.stringify(editor) + ").focus()");
  const add = "验证已在编辑器输入并保存";
  await window.webContents.insertText(add);
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=cm6-markdown-editor]')?.__cm6Inspect?.().fullDoc.includes(" + JSON.stringify(add) + ")"),
    "编辑器录入文本");
  await window.webContents.executeJavaScript("document.querySelector('[data-testid=save-draft-btn]').click()");
  const saved = await waitFor(async () => {
    const check = await rendererJson("/api/drafts/" + encodeURIComponent(draft.id));
    return check.status === 200 && check.data.draft.markdown.includes(add) ? check.data.draft : false;
  }, "保存到隔离 SQLite");
  assert.ok(saved.revision > draft.revision);
  evidence.hasSqlite = fs.existsSync(path.join(dataDir, "app.db"));
  assert.equal(evidence.hasSqlite, true);
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=save-status]')?.textContent.includes('已保存')"),
    "工作台确认当前稿件已保存");
  await window.loadURL(url);
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=cm6-markdown-editor]')?.__cm6Inspect?.().fullDoc === " + JSON.stringify(saved.markdown)),
    "重开后工作台恢复刚保存的全文");
  evidence.checked.push("editor-input-save-reopen-exact-markdown");
  evidence.syntheticDraftRevision = saved.revision;
  await credentials.first(ctx);
  if (activeUpdate) {
    await require("./r1-installed-smoke.cjs").simulate(ctx, saved);
    return;
  }
  evidence.status = "workbench-checks-passed";
  requestExit();
}

async function openWorkbench() {
  if (!app.isPackaged) throw new Error("请从已安装的工作台启动，而非开发入口。");
  if (!release && fs.existsSync(path.join(process.resourcesPath, "r1-update.json"))) {
    const r1 = require("./signed-update-r1.cjs");
    const policy = r1.readR1Policy(process.resourcesPath, os.userInfo().username);
    if (policy) activeUpdate = {
      origin: policy.origin, sandbox: true, canInstall: true,
      check: (version) => r1.checkR1(policy, version),
      download: (candidate) => r1.downloadR1(policy, candidate),
      launch: (staged) => r1.launchR1(staged, policy),
    };
  }
  const executable = path.join(process.resourcesPath, "node", "node.exe");
  const home = path.join(process.resourcesPath, "workbench");
  const entry = path.join(home, "server.js");
  if (!fs.existsSync(executable) || !fs.existsSync(entry)) throw new Error("缺少随安装包交付的运行资源。");
  const localHome = process.env.LOCALAPPDATA || app.getPath("appData");
  const dataDirectory = release?.releaseProduct.dataDirectory ??
    (activeUpdate ? "WechatNotionWorkbenchR1Test" : "WechatNotionWorkbenchCredentialsPreview");
  const dataDir = smokeRoot && !sandboxRelease ? path.join(smokeRoot, "data") : path.join(localHome, dataDirectory, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const token = randomBytes(32).toString("hex");
  port = await choosePort();
  origin = "http://" + loopback + ":" + port;
  server = spawn(executable, [entry], {
    cwd: home, env: childEnv(dataDir, token, port), windowsHide: true, stdio: ["ignore", "ignore", "ignore"],
  });
  server.once("error", () => { runningError = new Error("无法启动安装包内的 Node.js。"); });
  server.once("exit", (code) => {
    if (!stopping) {
      runningError = new Error("本机服务意外退出：" + String(code));
      if (window && !smokeResult) fail(runningError);
    }
  });
  await waitFor(async () => {
    try {
      const reply = await fetch(origin + "/api/session", {
        headers: { [sessionHeader]: token }, signal: AbortSignal.timeout(1000),
      });
      if (!reply.ok) return false;
      const state = await reply.json();
      return state.desktopCredentialsOnly === !productRuntime &&
        (state.desktopProduct === true) === productRuntime && state.isolatedTestMode === false;
    } catch (error) {
      if (!["TypeError", "TimeoutError"].includes(error.name)) throw error;
      return false;
    }
  }, "本机受控服务就绪", 45000);
  evidence.checked.push("packaged-node-started-with-loopback-only");
  evidence.serverPid = server.pid;
  evidence.port = port;
  evidence.runtime = "packaged-node.exe";

  const partition = session.fromPartition("wechat-notion-preview-window");
  partition.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  partition.setPermissionCheckHandler(() => false);
  partition.webRequest.onBeforeRequest((details, reply) => {
    const url = new URL(details.url);
    const allowed = url.origin === origin || ["about:", "data:", "blob:"].includes(url.protocol);
    if (!allowed) externalBlocked++;
    reply({ cancel: !allowed });
  });
  partition.webRequest.onBeforeSendHeaders({ urls: [origin + "/*"] }, (details, reply) => {
    reply({ requestHeaders: { ...details.requestHeaders, [sessionHeader]: token } });
  });

  bindDesktopControls(dataDir);
  const menuItems = [{ label: "关闭窗口", click: () => window?.close() }, { label: "退出程序", click: requestExit }];
  if (activeUpdate) menuItems.unshift({
    label: activeUpdate.sandbox ? "检查本机测试更新…" : "检查更新…", click: () => { void checkFromMenu().catch(reportDesktopError); },
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: "工作台", submenu: menuItems }]));
  const { maximized, ...geometry } = fitWindow(screen, preferences.get().windowState);
  window = new BrowserWindow({
    title, ...geometry, show: false, backgroundColor: "#f5f8fa", icon: path.join(desktopDirectory, "tray-icon.png"),
    webPreferences: { session: partition, nodeIntegration: false, contextIsolation: true, sandbox: true,
      preload: path.join(desktopDirectory, "preload.cjs"), backgroundThrottling: false, devTools: false },
  });
  bindWindowPreferences(window, preferences, minimizeToTray, reportDesktopError);
  window.on("focus", () => { refreshLoginState(); sendDesktopState(); });
  window.on("close", handleWindowClose);
  window.on("closed", () => { if (rememberQuit) rememberCloseBehavior("quit"); });
  window.on("page-title-updated", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const restrictNavigation = (event) => {
    if (typeof event.url !== "string" || new URL(event.url).origin !== origin) event.preventDefault();
  };
  window.webContents.on("will-navigate", restrictNavigation);
  window.webContents.on("will-redirect", restrictNavigation);
  window.webContents.on("will-prevent-unload", (event) => {
    if (pendingInstall) {
      const staged = pendingInstall;
      pendingInstall = undefined;
      updateBlocked++;
      void discardUpdate(staged);
      desktopUpdater.blockedByUnsaved();
      if (!smokeResult) showWorkbench();
      return;
    }
    if (smokeResult) {
      explicitExit = rememberQuit = false;
      return;
    }
    showWorkbench();
    const answer = dialog.showMessageBoxSync(window, {
      type: "warning", message: "还有未保存的修改。要继续编辑，还是放弃修改并关闭？",
      buttons: ["继续编辑", "放弃修改并关闭"], defaultId: 0, cancelId: 0,
    });
    if (answer === 1) event.preventDefault();
    else explicitExit = rememberQuit = false;
  });
  if (!smokeResult) window.once("ready-to-show", () => {
    if (maximized) window.maximize();
    window.show();
  });
  await window.loadURL(origin);
  desktopUpdater.configureSchedule();
  if (smokeResult) await smoke(executable, dataDir);
}

function fail(error) {
  evidence.status = "failed";
  evidence.error = error.message;
  if (!smokeResult) dialog.showErrorBox(title, error.message);
  app.quit();
}

async function stopAndRecord() {
  stopping = true;
  desktopUpdater?.dispose();
  if (tray && !tray.isDestroyed()) tray.destroy();
  if (server && server.exitCode === null && server.pid) {
    const closed = new Promise((resolve) => server.once("exit", () => resolve(true)));
    server.kill();
    const exited = await Promise.race([closed, wait(8500, false)]);
    if (!exited) throw new Error("未能确认本机子进程停止。");
  }
  if (port) {
    const closed = await new Promise((resolve) => {
      const socket = net.connect(port, loopback);
      socket.setTimeout(1000);
      socket.once("connect", () => { socket.destroy(); resolve(false); });
      socket.once("timeout", () => { socket.destroy(); resolve(false); });
      socket.once("error", (error) => resolve(error.code === "ECONNREFUSED"));
    });
    if (!closed) throw new Error("退出后未能确认回环端口关闭。");
    evidence.checked.push("close-window-stops-sidecar-and-port");
  }
}

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
  if (handledQuit) return;
  event.preventDefault();
  if (stopping) return;
  void (async () => {
    try {
      await stopAndRecord();
      if (pendingInstall) {
        await activeUpdate.launch(pendingInstall);
        evidence.checked.push("verified-installer-started-after-old-service-stopped");
      }
      if (evidence.status === "workbench-checks-passed") evidence.status = "passed";
    } catch (error) {
      evidence.status = "failed";
      evidence.error = error.message;
      if (pendingInstall) {
        await discardUpdate(pendingInstall);
        if (!smokeResult) dialog.showErrorBox(title, "更新未能安装。请重新打开原工作台。");
      }
    } finally {
      evidence.browserOutsideRequestsBlocked = externalBlocked;
      try {
        if (smokeResult) fs.writeFileSync(smokeResult, JSON.stringify(evidence, null, 2), { flag: "wx" });
      } catch (error) {
        evidence.status = "failed";
        console.error("无法写入原型验收回执：" + error.code);
      }
      handledQuit = true;
      app.exit(smokeResult && evidence.status !== "passed" ? 1 : 0);
    }
  })();
});

if (!app.requestSingleInstanceLock()) {
  app.exit(0); // The primary instance receives second-instance and restores the existing editor.
} else {
  app.on("second-instance", showWorkbench);
  app.whenReady().then(openWorkbench).catch(fail);
}
