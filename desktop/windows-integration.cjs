"use strict";

const { win32 } = require("node:path");
const startupName = "WechatNotionWorkbench";

function fitWindow(screen, saved) {
  const display = saved ? screen.getDisplayMatching(saved) : screen.getPrimaryDisplay();
  const area = display.workArea;
  const minWidth = Math.min(800, area.width), minHeight = Math.min(620, area.height);
  const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
  const width = clamp(saved?.width ?? 1400, minWidth, area.width);
  const height = clamp(saved?.height ?? 950, minHeight, area.height);
  const position = (start, span, size, value) =>
    clamp(value ?? start + Math.floor((span - size) / 2), start, start + span - size);
  return {
    x: position(area.x, area.width, width, saved?.x), y: position(area.y, area.height, height, saved?.y),
    width, height, minWidth, minHeight, maximized: saved?.maximized === true,
  };
}

function bindWindowPreferences(window, preferences, hideInTray, onError) {
  // Windows emits moved/resized once after a drag. Do not persist minimized (-32000, -32000) geometry.
  const remember = () => {
    if (window.isDestroyed() || window.isMinimized()) return;
    try {
      preferences.set("windowState", { ...window.getNormalBounds(), maximized: window.isMaximized() });
    } catch (error) { onError(error); }
  };
  for (const event of ["moved", "resized", "maximize", "unmaximize", "close"]) window.on(event, remember);
  window.on("minimize", () => {
    if (preferences.get().minimizeBehavior === "tray") hideInTray();
  });
}

function createSystemActions({ app, shell, dataDir, enabled, systemRoot = process.env.SystemRoot }) {
  const identity = { path: process.execPath, args: [] };
  function requireProduct() {
    if (!enabled) throw new Error("仅适用于 Windows 本机安装版。");
  }
  function loginState() {
    if (!enabled) return "unavailable";
    const { launchItems } = app.getLoginItemSettings(identity);
    const own = launchItems.find((item) => item.scope === "user" && item.name === startupName &&
      item.path.toLowerCase() === identity.path.toLowerCase() && item.args.length === 0);
    return own ? (own.enabled ? "on" : "disabled") : "off";
  }
  return {
    loginState,
    setLogin(openAtLogin) {
      requireProduct();
      if (typeof openAtLogin !== "boolean") throw new Error("登录启动选项无效。");
      app.setLoginItemSettings({ ...identity, name: startupName, openAtLogin });
      if (loginState() !== (openAtLogin ? "on" : "off")) throw new Error("登录启动设置未生效。");
    },
    async openData() {
      requireProduct();
      if (await shell.openPath(dataDir)) throw new Error("无法打开数据目录。");
    },
    async openUninstall() {
      requireProduct();
      await shell.openExternal("ms-settings:appsfeatures");
    },
    async openPrograms() {
      requireProduct();
      // Open the Windows list, never an uninstaller or a renderer-supplied command.
      if (!systemRoot || !/^[a-z]:\\/i.test(systemRoot) || await shell.openPath(win32.join(systemRoot, "System32", "appwiz.cpl"))) {
        throw new Error("无法打开“程序和功能”。");
      }
    },
  };
}

module.exports = { fitWindow, bindWindowPreferences, createSystemActions };
