"use strict";

const { app, BrowserWindow, dialog, Menu, session } = require("electron");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

const loopback = "127.0.0.1";
const sessionHeader = "x-workbench-preview-session";
const title = "公众号写作工作台 · 本机凭据预览（离线）";
const smokePrefix = "--poc-smoke-result=";
const smokeArg = process.argv.find((arg) => arg.startsWith(smokePrefix));
const smokeResult = smokeArg ? path.resolve(smokeArg.slice(smokePrefix.length)) : null;
const smokeRun = process.argv.find((arg) => arg.startsWith("--poc-smoke-run="))?.slice("--poc-smoke-run=".length);
const smokeReopen = process.argv.includes("--poc-smoke-reopen");
const evidence = { checked: [], version: app.getVersion(), status: "not-completed" };

let window;
let server;
let origin;
let port;
let runningError;
let handledQuit = false;
let stopping = false;
let externalBlocked = 0;
let r1Policy;
let r1Update;
let pendingTestInstall;
let updateBlocked = 0;
let checkingUpdate = false;

app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.setAppUserModelId("local.evidence.wechatnotion.credentials");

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
    APP_DESKTOP_CREDENTIALS_ONLY: "1",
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

function queueTestInstall(candidate) {
  if (!r1Policy || stopping || pendingTestInstall || !window || window.isDestroyed()) {
    throw new Error("当前不能安装测试更新。");
  }
  pendingTestInstall = candidate;
  window.close();
}

async function checkForTestUpdate() {
  if (!r1Policy || checkingUpdate || pendingTestInstall || !window || window.isDestroyed()) return;
  checkingUpdate = true;
  try {
    const candidate = await r1Update.checkR1(r1Policy, app.getVersion());
    if (!candidate) {
      await dialog.showMessageBox(window, { message: "当前已是本机最新测试版。" });
      return;
    }
    const downloaded = await r1Update.downloadR1(r1Policy, candidate);
    if (window.isDestroyed()) return;
    const answer = await dialog.showMessageBox(window, {
      type: "info", title: "本机测试更新", message: "新版安装包已验证。",
      detail: "只有保存草稿后才能安装。未保存内容不会被强制关闭。",
      buttons: ["继续写作", "确认安装"], defaultId: 0, cancelId: 0,
    });
    if (answer.response === 1) queueTestInstall(downloaded);
  } catch {
    if (!window.isDestroyed()) await dialog.showMessageBox(window, {
      type: "error", message: "未能验证或安装本机测试更新。",
      detail: "现有版本保持不变，可继续写作。",
    });
  } finally {
    checkingUpdate = false;
  }
}

async function smoke(executable) {
  const credentials = require("./installed-credentials-smoke.cjs");
  const ctx = { executable, evidence, origin, rendererJson, smokeRoot, waitFor, window,
    policy: r1Policy, queueInstall: queueTestInstall, blocked: () => updateBlocked };
  if (smokeReopen) {
    if (r1Policy) await require("./r1-installed-smoke.cjs").verifyReopened(ctx);
    await credentials.reopened(ctx);
    evidence.status = "workbench-checks-passed";
    window.close();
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
  evidence.hasSqlite = fs.existsSync(path.join(smokeRoot, "data", "app.db"));
  assert.equal(evidence.hasSqlite, true);
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=save-status]')?.textContent.includes('已保存')"),
    "工作台确认当前稿件已保存");
  await window.loadURL(url);
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=cm6-markdown-editor]')?.__cm6Inspect?.().fullDoc === " + JSON.stringify(saved.markdown)),
    "重开后工作台恢复刚保存的全文");
  evidence.checked.push("editor-input-save-reopen-exact-markdown");
  evidence.syntheticDraftRevision = saved.revision;
  await credentials.first(ctx);
  if (r1Policy) {
    await require("./r1-installed-smoke.cjs").simulate(ctx, saved);
    return;
  }
  evidence.status = "workbench-checks-passed";
  window.close();
}

async function openWorkbench() {
  if (!app.isPackaged) throw new Error("请运行本机安装包原型，而非开发入口。");
  if (fs.existsSync(path.join(process.resourcesPath, "r1-update.json"))) {
    r1Update = require("./signed-update-r1.cjs");
    r1Policy = r1Update.readR1Policy(process.resourcesPath, os.userInfo().username);
  }
  const executable = path.join(process.resourcesPath, "node", "node.exe");
  const home = path.join(process.resourcesPath, "workbench");
  const entry = path.join(home, "server.js");
  if (!fs.existsSync(executable) || !fs.existsSync(entry)) throw new Error("缺少随安装包交付的运行资源。");
  const localHome = process.env.LOCALAPPDATA || app.getPath("appData");
  const dataDir = smokeRoot ? path.join(smokeRoot, "data") : path.join(localHome,
    r1Policy ? "WechatNotionWorkbenchR1Test" : "WechatNotionWorkbenchCredentialsPreview", "data");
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
      return state.desktopCredentialsOnly === true && state.isolatedTestMode === false;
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

  const menuItems = [{ label: "关闭工作台", click: () => window?.close() }];
  if (r1Policy) menuItems.unshift({ label: "检查本机测试更新…", click: () => { void checkForTestUpdate(); } });
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: "工作台", submenu: menuItems }]));
  window = new BrowserWindow({
    title, width: 1400, height: 950, minWidth: 800, minHeight: 620, show: false, backgroundColor: "#f5f8fa",
    webPreferences: { session: partition, nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false, devTools: false },
  });
  window.on("page-title-updated", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const restrictNavigation = (event) => {
    if (typeof event.url !== "string" || new URL(event.url).origin !== origin) event.preventDefault();
  };
  window.webContents.on("will-navigate", restrictNavigation);
  window.webContents.on("will-redirect", restrictNavigation);
  window.webContents.on("will-prevent-unload", (event) => {
    if (pendingTestInstall) {
      pendingTestInstall = undefined;
      updateBlocked++;
      if (!smokeResult) dialog.showMessageBoxSync(window, { type: "warning", message: "先保存草稿，再检查和安装更新。" });
      return;
    }
    if (smokeResult) return;
    const answer = dialog.showMessageBoxSync(window, {
      type: "warning", message: "还有未保存的修改。要继续编辑，还是放弃修改并关闭？",
      buttons: ["继续编辑", "放弃修改并关闭"], defaultId: 0, cancelId: 0,
    });
    if (answer === 1) event.preventDefault();
  });
  if (!smokeResult) window.once("ready-to-show", () => window.show());
  await window.loadURL(origin);
  if (smokeResult) await smoke(executable);
}

function fail(error) {
  evidence.status = "failed";
  evidence.error = error.message;
  if (!smokeResult) dialog.showErrorBox(title, error.message);
  app.quit();
}

async function stopAndRecord() {
  stopping = true;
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
      if (pendingTestInstall) {
        await r1Update.launchR1(pendingTestInstall, r1Policy);
        evidence.checked.push("verified-installer-started-after-old-service-stopped");
      }
      if (evidence.status === "workbench-checks-passed") evidence.status = "passed";
    } catch (error) {
      evidence.status = "failed";
      evidence.error = error.message;
      if (pendingTestInstall && !smokeResult) dialog.showErrorBox(title, "测试更新未能安装。请重新打开原工作台。");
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
  fail(new Error("另一份桌面原型已打开。"));
} else {
  app.on("second-instance", () => window?.focus());
  app.whenReady().then(openWorkbench).catch(fail);
}
