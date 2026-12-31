"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { fitWindow, bindWindowPreferences, createSystemActions } = require("./windows-integration.cjs");

test("window geometry survives a second monitor, unplugging, and small usable desktops", () => {
  const primary = { x: 0, y: 0, width: 1280, height: 720 };
  const left = { x: -1920, y: -50, width: 1920, height: 1080 };
  const saved = { x: -1200, y: 45, width: 950, height: 750, maximized: true };
  const screen = { getPrimaryDisplay: () => ({ workArea: primary }), getDisplayMatching: () => ({ workArea: left }) };
  assert.deepEqual(fitWindow(screen, saved), { ...saved, minWidth: 800, minHeight: 620 });
  screen.getDisplayMatching = () => ({ workArea: primary });
  const restored = fitWindow(screen, saved);
  assert.ok(restored.x >= 0 && restored.x + restored.width <= 1280);
  assert.equal(restored.y, 0);
  assert.equal(restored.height, 720);
  assert.equal(restored.maximized, true);
  const single = fitWindow(screen, null);
  assert.equal(single.width, 1280);
  assert.equal(single.height, 720);
  primary.width = 760;
  primary.height = 560;
  const small = fitWindow(screen, null);
  assert.equal(small.minWidth, 760);
  assert.equal(small.minHeight, 560);
});

test("minimize and close are independent; minimized coordinates never replace normal bounds", () => {
  const window = new EventEmitter();
  const state = { closeBehavior: "tray", minimizeBehavior: "taskbar" };
  let minimized = false, tray = 0, saved;
  const normal = { x: 100, y: 100, width: 1280, height: 720 };
  Object.assign(window, {
    isMinimized: () => minimized, isDestroyed: () => false, isMaximized: () => true,
    getNormalBounds: () => { assert.equal(minimized, false); return normal; },
  });
  bindWindowPreferences(window, {
    get: () => state,
    set: (key, value) => { assert.equal(key, "windowState"); saved = value; },
  }, () => { tray++; }, assert.fail);
  window.emit("maximize");
  assert.deepEqual(saved, { ...normal, maximized: true });
  minimized = true;
  window.emit("minimize");
  assert.equal(tray, 0);
  state.minimizeBehavior = "tray";
  state.closeBehavior = "quit";
  window.emit("minimize");
  assert.equal(tray, 1);
  window.emit("close");
  assert.deepEqual(saved, { ...normal, maximized: true });
});

test("only explicit product actions change login startup and open fixed system destinations", async () => {
  const changes = [], opened = [];
  let items = [];
  const app = {
    getLoginItemSettings(value) {
      assert.deepEqual(value, { path: process.execPath, args: [] });
      return { launchItems: items };
    },
    setLoginItemSettings(value) {
      changes.push(value);
      items = value.openAtLogin ? [{ ...value, scope: "user", enabled: true }] : [];
    },
  };
  const shell = {
    openPath: async (value) => { opened.push(value); return ""; },
    openExternal: async (value) => { opened.push(value); },
  };
  const dataDir = "C:\\synthetic\\data";
  const options = { app, shell, dataDir, systemRoot: "C:\\Windows" };
  const offline = createSystemActions({ ...options, enabled: false });
  assert.equal(offline.loginState(), "unavailable");
  assert.throws(() => offline.setLogin(true));
  await assert.rejects(offline.openData());
  await assert.rejects(offline.openUninstall());
  await assert.rejects(offline.openPrograms(), /本机安装版/);
  const invalidRoot = createSystemActions({ ...options, enabled: true, systemRoot: "\\\\remote\\share" });
  await assert.rejects(invalidRoot.openPrograms(), /无法打开/);
  assert.deepEqual(opened, []);
  const product = createSystemActions({ ...options, enabled: true });
  assert.equal(product.loginState(), "off");
  assert.throws(() => product.setLogin("1"));
  assert.equal(changes.length, 0);
  product.setLogin(true);
  assert.deepEqual(changes[0], { path: process.execPath, args: [], openAtLogin: true, name: "WechatNotionWorkbench" });
  assert.equal(product.loginState(), "on");
  items[0].enabled = false;
  assert.equal(product.loginState(), "disabled");
  items.unshift({ ...items[0], enabled: true, name: "another-startup" });
  assert.equal(product.loginState(), "disabled");
  product.setLogin(false);
  assert.equal(product.loginState(), "off");
  await product.openData("not-allowed");
  await product.openUninstall("not-allowed");
  await product.openPrograms("not-allowed");
  assert.deepEqual(opened, [dataDir, "ms-settings:appsfeatures", "C:\\Windows\\System32\\appwiz.cpl"]);
  shell.openPath = async () => "private path error";
  await assert.rejects(product.openData(), /数据目录/);
  await assert.rejects(product.openPrograms(), /^Error: 无法打开“程序和功能”。$/);
  app.setLoginItemSettings = () => {};
  assert.throws(() => product.setLogin(true), /登录启动/);
});
