import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import vm from "node:vm";

// Run the exact packaged main/preload against fake OS boundaries. No real registry,
// installer, browser handoff, second server or external network. The page itself
// is the real compiled application served by verify-desktop-product.mjs.
const desktop = createRequire(new URL("../desktop/package.json", import.meta.url));
const asar = desktop("@electron/asar");
const fixtureNotes = "写作体验改进\n<img src=x onerror=alert(1)> 只作文本，不解析 HTML。";

// Read the actual PE resources, not the builder flags or the shell's cached icons.
function verifyWindowsResources(archive, version) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = desktop("resedit");
  const { releaseProduct, fileName } = desktop("./release-update.cjs");
  const icons = Data.IconFile.from(fs.readFileSync(desktop.resolve("./workbench.ico"))).icons;
  const appDir = path.dirname(path.dirname(archive));
  const app = path.join(appDir, releaseProduct.executableName + ".exe");
  for (const file of [app, path.join(path.dirname(appDir), fileName(version))]) {
    const { entries } = NtExecutableResource.from(NtExecutable.from(fs.readFileSync(file)));
    const [info] = Resource.VersionInfo.fromEntries(entries);
    const values = info.getStringValues(info.getAllLanguagesForStringValues()[0]);
    assert.equal(values.ProductName, releaseProduct.productName);
    assert.equal(values.FileDescription, releaseProduct.productName);
    assert.equal(values.FileVersion, version);
    assert.equal(values.ProductVersion, file === app ? version + ".0" : version);
    const [group] = Resource.IconGroupEntry.fromEntries(entries);
    assert.equal(group.icons.length, icons.length);
    for (const { data } of icons) {
      const frame = group.icons.find((icon) => (icon.width || 256) === data.width && icon.width === icon.height);
      const resource = entries.find((e) => e.type === 3 && e.id === frame?.iconID && e.lang === group.lang);
      assert.ok(resource && Buffer.from(resource.bin).equals(Buffer.from(data.bin)), "wrong icon at " + data.width);
    }
    if (file === app) {
      const integrity = entries.find((e) => e.type === "INTEGRITY" && e.id === "ELECTRONASAR");
      const record = JSON.parse(Buffer.from(integrity.bin)).find((e) => e.file === "resources\\app.asar");
      assert.equal(record.alg, "SHA256");
      assert.equal(record.value, createHash("sha256").update(asar.getRawHeader(archive).headerString).digest("hex"));
    }
  }
  console.log("PE PASS product name, version, " + icons.length + " icon sizes, setup and ASAR integrity");
}

function simulateShell(resources, dir, origin) {
  const archive = path.join(resources, "app.asar");
  const extract = (name) => asar.extractFile(archive, name);
  for (const name of ["main.cjs", "preload.cjs", "windows-integration.cjs", "desktop-controls.cjs", "release-update.cjs",
    "update-artifact.cjs", "windows-signature.cjs", "tray-icon.png"]) {
    assert.deepEqual(extract(name), fs.readFileSync(desktop.resolve("./" + name)), "stale packaged " + name);
  }
  const pkg = JSON.parse(extract("package.json"));
  assert.equal(pkg.workbenchRuntime, "product");
  assert.deepEqual(pkg.workbenchRelease, { schema: 1, kind: "notify" });
  verifyWindowsResources(archive, pkg.version);
  const trayIcon = path.join(archive, "tray-icon.png");
  const controls = desktop("./desktop-controls.cjs");
  const releases = desktop("./release-update.cjs");
  const events = new EventEmitter();
  const actions = [], links = [], timers = new Map(), loginItems = [];
  const mock = { actions, links, timers, checks: 0, failures: 0, version: "0.10.0", choice: { response: 2 }, origin };
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, commandLine: { appendSwitch() {} }, setAppUserModelId() {},
    getVersion: () => pkg.version, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), getPath: () => path.join(dir, "profile"),
    getLoginItemSettings: () => ({ launchItems: loginItems }),
    setLoginItemSettings(value) {
      loginItems.splice(0);
      if (value.openAtLogin) loginItems.push({ ...value, scope: "user", enabled: true });
    },
    quit() { mock.quit = true; }, exit(code) { mock.exitCode = code; },
  });
  class FakeWindow extends EventEmitter {
    constructor(options) {
      super();
      assert.ok(!options.webPreferences.nodeIntegration && options.webPreferences.contextIsolation && options.webPreferences.sandbox);
      assert.equal(options.icon, trayIcon);
      mock.window = this;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: origin + "/" }, getURL: () => origin + "/", setWindowOpenHandler() {},
        send: (name, state) => events.emit(name, state),
      });
    }
    async loadURL(url) { assert.equal(url, origin); this.emit("ready-to-show"); }
    isDestroyed() { return false; }
    isVisible() { return Boolean(this.visible); }
    isMinimized() { return Boolean(this.minimized); }
    isMaximized() { return false; }
    getNormalBounds() { return { x: 40, y: 40, width: 1000, height: 700 }; }
    hide() { this.visible = false; }
    show() { this.visible = true; }
    restore() { this.minimized = false; }
    focus() { this.emit("focus"); }
    close() {
      let cancel = false;
      this.emit("close", { preventDefault: () => { cancel = true; } });
      if (!cancel) this.webContents.emit("will-prevent-unload", { preventDefault: () => assert.fail("discarded a dirty editor") });
    }
  }
  const electron = {
    app, BrowserWindow: FakeWindow,
    dialog: { showMessageBox: async () => mock.choice, showMessageBoxSync: () => 0,
      showErrorBox: (_title, message) => { mock.fatal = message; } },
    shell: { openExternal: async (url) => { links.push(url); }, openPath: async (file) => { links.push(file); return ""; } },
    ipcMain: { handle: (name, handler) => { assert.equal(name, "workbench:desktop-action"); mock.invoke = handler; } },
    Menu: { buildFromTemplate: (template) => template, setApplicationMenu() {} },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {},
      webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {} } }) },
    nativeImage: { createFromPath: (file) => ({ isEmpty: () => file !== trayIcon, file }) },
    Tray: class extends EventEmitter {
      constructor(icon) { super(); assert.equal(icon.file, trayIcon); mock.tray = this; }
      setContextMenu(menu) { this.menu = menu; }
      setToolTip() {}
      isDestroyed() { return false; }
      displayBalloon() { mock.balloon = true; }
    },
  };
  const request = async (url) => {
    assert.equal(url, "https://api.github.com/repos/Doctoryian/wechat-notion-publisher/releases/latest");
    mock.checks++;
    if (mock.offline) return new Response(null, { status: 503 });
    const tag = "v" + mock.version;
    const name = releases.fileName(mock.version);
    const base = "https://github.com/Doctoryian/wechat-notion-publisher/releases";
    return Response.json({ draft: false, prerelease: false, tag_name: tag, body: fixtureNotes,
      html_url: base + "/tag/" + tag, assets: [{ name, state: "uploaded", size: 1024,
        browser_download_url: base + "/download/" + tag + "/" + name }] });
  };
  const fakeModules = {
    electron, "./package.json": pkg, "./windows-integration.cjs": desktop("./windows-integration.cjs"),
    "node:child_process": { spawn: () => new EventEmitter() },
    "node:net": { createServer: () => Object.assign(new EventEmitter(), {
      listen: (_port, _host, callback) => callback(), address: () => ({ port: Number(new URL(origin).port) }),
      close: (callback) => callback(),
    }) },
    "./release-update.cjs": { ...releases, createReleaseUpdater: (policy) => releases.createReleaseUpdater(policy, "fixture", { request }) },
    "./desktop-controls.cjs": { ...controls, createDesktopUpdater: (options) => controls.createDesktopUpdater({
      ...options, schedule: (run, ms) => { timers.set(run, ms); return run; }, cancel: (run) => timers.delete(run),
    }) },
  };
  vm.runInNewContext(extract("main.cjs").toString(), {
    require: (name) => {
      if (Object.hasOwn(fakeModules, name)) return fakeModules[name];
      assert.ok(["node:assert/strict", "node:crypto", "node:fs", "node:os", "node:path", "node:timers/promises"].includes(name), name);
      return desktop(name);
    },
    module: { filename: path.join(archive, "main.cjs") },
    process: { argv: [], platform: "win32", resourcesPath: resources, env: { LOCALAPPDATA: dir, SystemRoot: process.env.SystemRoot } },
    AbortSignal, URL, console: { error: () => { mock.failures++; } },
    fetch: async (url) => {
      assert.equal(url, origin + "/api/session");
      return Response.json({ desktopProduct: true, desktopCredentialsOnly: false, isolatedTestMode: false });
    },
  });
  return { mock, app, events, preload: extract("preload.cjs").toString(), version: pkg.version };
}

function installBridge(preload) {
  const listeners = new Set();
  const pending = new Map();
  let sequence = 0;
  window.__reply = (id, body, failed) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (failed) p.reject(new Error("Blocked test command"));
    else p.resolve(body);
  };
  window.__state = (state) => listeners.forEach((fn) => fn(null, state));
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => { window[name] = api; } },
    ipcRenderer: {
      invoke: (_name, action, value) => new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        window.__desktopAction(JSON.stringify({ id, action, value }));
      }),
      on: (_name, fn) => listeners.add(fn), removeListener: (_name, fn) => listeners.delete(fn),
    },
  };
  preload(() => electron, { isMainFrame: true });
}

// No renderer-controlled strings reach the OS. IPC and scheduled checks below
// execute in the packaged main script with the above fake Electron interfaces.
export async function verifyDesktopUi({ cdp, dir, resources, origin }) {
  const { mock, app, events, preload, version } = simulateShell(resources, dir, origin);
  await tick();
  assert.equal(mock.fatal, undefined);
  const win = mock.window;
  assert.ok(win?.visible);
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const invoke = (action, value) => mock.invoke(event, action, value);
  assert.equal((await invoke("state")).autoCheck, null);
  assert.equal(mock.timers.size, 0);
  assert.equal(mock.checks, 0);
  await assert.rejects(mock.invoke({ ...event, senderFrame: { url: origin } }, "login", true), /主窗口/);
  await assert.rejects(invoke("install", "0.10.0"), /手动/);
  await assert.rejects(invoke("release", "../../fake"), /版本/);
  assert.deepEqual(mock.links, []);
  win.close(); // Cancel
  await tick();
  assert.ok(win.visible);
  mock.choice = { response: 0, checkboxChecked: false };
  win.close();
  await tick();
  assert.equal(win.visible, false);
  assert.equal((await invoke("state")).closeBehavior, "ask");
  app.emit("second-instance");
  assert.ok(win.visible);
  mock.choice = { response: 1, checkboxChecked: true };
  win.close();
  await tick();
  assert.ok(win.visible, "dirty page vetoed exit");
  assert.equal((await invoke("state")).closeBehavior, "ask");
  mock.choice = { response: 0, checkboxChecked: true };
  win.close();
  await tick();
  assert.equal((await invoke("state")).closeBehavior, "tray");
  mock.tray.emit("double-click");
  assert.ok(win.visible);

  const checks = [];
  function pass(label) { checks.push(label); console.log("UI PASS " + label); }
  pass("packaged main: IPC boundary, cancel, remember, veto, tray and second instance (OS simulated)");
  const metrics = [];
  const capture = async (name, width, height) => {
    await cdp.setViewport(width, height);
    await cdp.evalJs("window.scrollTo(0,0); document.fonts.ready.then(() => true)");
    const facts = await cdp.evalJs(`(() => {
      const panel = document.querySelector('[data-testid=desktop-settings]');
      const cards = [...panel.querySelectorAll("section")].map(s => s.getBoundingClientRect().toJSON());
      const { clientWidth, scrollWidth } = document.documentElement;
      return { width: innerWidth, height: innerHeight, clientWidth, overflow: scrollWidth - clientWidth,
        cards, headings: Array.from(panel.querySelectorAll("h2"), h => h.textContent),
        unlabeled: [...panel.querySelectorAll("input,select")].filter(el => !el.labels.length).length,
        clipped: [...panel.querySelectorAll("button,select")].filter(el => el.scrollWidth > el.clientWidth + 2).length };
    })()`);
    assert.equal(facts.overflow, 0);
    assert.equal(facts.unlabeled, 0);
    assert.equal(facts.clipped, 0);
    assert.deepEqual(facts.headings, ["通用", "关于与更新"]);
    assert.equal(facts.cards.length, 2);
    assert.ok(facts.cards.every((card) => card.x >= 0 && card.right <= facts.clientWidth));
    metrics.push({ name, ...facts });
    await cdp.screenshot(path.join(dir, name + ".png"));
  };

  let bridgeError;
  const relay = (expr) => cdp.evalJs(expr).catch((error) => { bridgeError ??= error; });
  events.on("workbench:desktop-state", (state) => {
    void relay("window.__state?.(" + JSON.stringify(state) + ");true");
  });
  await cdp.send("Runtime.enable");
  await cdp.send("Runtime.addBinding", { name: "__desktopAction" });
  cdp.on("Runtime.bindingCalled", ({ name, payload }) => {
    if (name !== "__desktopAction") return;
    const { id, action, value } = JSON.parse(payload);
    mock.actions.push(action);
    void invoke(action, value).then((result) => relay("window.__reply?.(" + id + "," + JSON.stringify(result ?? null) + ",false);true"))
      .catch((error) => { bridgeError ??= error; });
  });
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "if(window===top){(" + installBridge.toString() + ")((require,process)=>{" + preload + "\n});}",
  });
  const el = (id) => "document.querySelector('[data-testid=" + id + "]')";
  const click = (id) => cdp.evalJs(el(id) + ".click();true");
  const wait = (expr) => cdp.waitFor(expr, 9000);
  const status = (value) => wait(el("desktop-update-status") + "?.dataset.status === '" + value + "'");
  const press = async (key, vk) => {
    for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", {
      type, key, code: key === " " ? "Space" : key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      // Chromium dispatches the button's native keypress/click only for a translated Enter.
      ...(type === "keyDown" && key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
    });
  };
  await cdp.setViewport(1440, 900);
  await cdp.goto(origin + "/settings");
  await status("idle");
  assert.equal(await cdp.evalJs(el("desktop-current-version") + ".textContent"), "当前版本 v" + version);
  await wait(el("desktop-consent"));
  await capture("desktop-consent-1440", 1440, 900);
  await capture("desktop-consent-820", 820, 680);
  assert.equal(mock.checks, 0);
  await cdp.evalJs(el("desktop-manual-only") + ".focus();true");
  await press("Enter", 13);
  await wait(el("desktop-auto-check"));
  assert.equal(mock.timers.size, 0);
  assert.equal(mock.checks, 0);
  pass("first choice by keyboard, no implicit GitHub check, accessible at both sizes");

  await cdp.evalJs('document.getElementById("desktop-minimize-behavior").focus();true');
  await press("ArrowDown", 40);
  await wait('document.getElementById("desktop-minimize-behavior").value === "tray"');
  await cdp.evalJs('document.getElementById("desktop-close-behavior").focus();true');
  await press("ArrowDown", 40);
  await wait('document.getElementById("desktop-close-behavior").value === "quit"');
  await click("desktop-login");
  await wait(el("desktop-login") + ".checked");
  await click("desktop-open-data");
  await click("desktop-uninstall");
  await click("desktop-login");
  await wait("!" + el("desktop-login") + ".checked");
  assert.deepEqual(mock.links, [path.join(dir, "WechatNotionWorkbench", "data"), "ms-settings:appsfeatures"]);
  const prefs = JSON.parse(fs.readFileSync(path.join(dir, "profile/workbench/desktop-preferences.json"), "utf8"));
  assert.equal(prefs.closeBehavior, "quit");
  assert.equal(prefs.minimizeBehavior, "tray");
  assert.equal(prefs.autoCheck, false);
  pass("independent native choices persisted; login and fixed system actions simulated");

  mock.offline = true;
  await click("desktop-check-update");
  await status("check-failed");
  mock.offline = false;
  await click("desktop-check-update");
  await status("available");
  assert.equal(mock.checks, 2);
  await wait(el("desktop-open-release"));
  assert.equal(await cdp.evalJs(el("desktop-install-update")), null);
  assert.equal(await cdp.evalJs(el("desktop-release-notes") + ".textContent"), fixtureNotes);
  assert.equal(await cdp.evalJs(el("desktop-release-notes") + ".children.length"), 0);
  await cdp.evalJs(el("desktop-release-notes") + ".parentElement.open=true;true");
  await click("desktop-open-release");
  await click("desktop-skip-update");
  await wait(el("desktop-unskip-update"));
  assert.equal(mock.links.at(-1), "https://github.com/Doctoryian/wechat-notion-publisher/releases/tag/v0.10.0");
  await assert.rejects(invoke("install", mock.version), /手动/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "profile/workbench/desktop-preferences.json"), "utf8")).skippedVersion, mock.version);
  await click("desktop-unskip-update");
  await wait(el("desktop-skip-update"));
  await capture("desktop-update-1440", 1440, 900);
  await capture("desktop-update-820", 820, 680);
  pass("retry, plain notes, fixed release, skip/undo, no unsigned install");

  await click("desktop-auto-check");
  await wait(el("desktop-auto-check") + ".checked");
  assert.equal(mock.timers.size, 1);
  const [[job, delay]] = mock.timers;
  assert.equal(delay, 5000);
  mock.timers.delete(job);
  mock.version = "0.11.0";
  win.minimized = true;
  win.emit("minimize");
  assert.equal(win.visible, false);
  await job();
  assert.equal(mock.balloon, true);
  assert.equal(win.visible, false, "background updates must not steal focus");
  assert.deepEqual([...mock.timers.values()], [4 * 60 * 60 * 1000]);
  mock.tray.emit("balloon-click");
  assert.equal(win.minimized, false);
  assert.ok(win.visible);
  await click("desktop-auto-check");
  await wait("!" + el("desktop-auto-check") + ".checked");
  assert.equal(mock.timers.size, 0);
  await cdp.goto(origin + "/");
  await wait(el("desktop-update-notice"));
  await cdp.evalJs(el("desktop-update-notice") + ".querySelector('button').click();true");
  await wait(el("desktop-open-release"));
  await cdp.screenshot(path.join(dir, "desktop-notice-820.png"));
  await cdp.evalJs("[..." + el("desktop-update-notice") + ".querySelectorAll('button')].find(b=>b.textContent==='稍后').click();true");
  await wait("!" + el("desktop-update-notice"));
  assert.equal(mock.checks, 3);
  assert.equal(mock.failures, 1, "only expected the simulated offline check to fail");
  assert.ok(!mock.actions.includes("install"));
  if (bridgeError) throw bridgeError;
  pass("scheduled and tray check, balloon restore, opting out and postponement");
  fs.writeFileSync(path.join(dir, "desktop-ui-result.json"), JSON.stringify({
    version, checks, metrics, requests: mock.checks, mode: "headless Chromium, packaged JS, simulated Electron/OS/GitHub",
  }, null, 2), { flag: "wx" });
}
