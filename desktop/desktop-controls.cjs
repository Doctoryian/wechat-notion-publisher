"use strict";

const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const closeBehaviors = new Set(["ask", "tray", "quit"]);
const minimizeBehaviors = new Set(["taskbar", "tray"]);
const defaults = Object.freeze({ closeBehavior: "ask", minimizeBehavior: "taskbar", autoCheck: null,
  skippedVersion: null, windowState: null });

function validWindow(value) {
  return value && typeof value === "object" && Object.keys(value).length === 5 &&
    [value.x, value.y, value.width, value.height].every((n) => Number.isInteger(n) && Math.abs(n) < 100000) &&
    value.width > 0 && value.height > 0 && typeof value.maximized === "boolean";
}

function validPreference(name, value) {
  switch (name) {
    case "closeBehavior": return closeBehaviors.has(value);
    case "minimizeBehavior": return minimizeBehaviors.has(value);
    case "autoCheck": return typeof value === "boolean";
    case "skippedVersion": return value === null || (typeof value === "string" && value.trim() === value &&
      /^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(value) && value.split(".").every((n) => +n <= 65535));
    case "windowState": return validWindow(value);
    default: return false;
  }
}

function readDesktopRuntime(packageInfo) {
  if (packageInfo.workbenchRuntime === undefined && (!packageInfo.workbenchRelease ||
      packageInfo.workbenchRelease.kind === "windows-sandbox")) return "preview";
  if (packageInfo.workbenchRuntime !== "product" ||
      !["disabled", "notify", "github"].includes(packageInfo.workbenchRelease?.kind)) {
    throw new Error("桌面运行模式与打包配置不匹配。");
  }
  return "product";
}

function createDesktopPreferences(directory, onError, { sandbox = false } = {}) {
  const file = path.join(directory, "desktop-preferences.json");
  let current = sandbox ? Object.freeze({ ...defaults, autoCheck: true }) : defaults;
  try {
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    if (stored?.schema === 1 && closeBehaviors.has(stored.closeBehavior) && typeof stored.autoCheck === "boolean") {
      // In v0.2.1 the disabled checkbox concealed a default true, not consent to contact GitHub.
      current = Object.freeze({ ...defaults, closeBehavior: stored.closeBehavior, autoCheck: stored.autoCheck ? null : false });
    } else if (stored?.schema === 2 && Object.keys(defaults).every((key) =>
      ((key === "autoCheck" || key === "windowState") && stored[key] === null) || validPreference(key, stored[key]))) {
      current = Object.freeze(Object.fromEntries(Object.keys(defaults).map((key) => [key, stored[key]])));
    } else {
      throw new Error("桌面偏好格式无效。");
    }
  } catch (error) {
    if (error.code !== "ENOENT") onError(error);
  }
  return {
    get: () => current,
    set(name, value) {
      if (!validPreference(name, value)) throw new Error("无效的桌面偏好。");
      if (current[name] === value || (name === "windowState" && Object.keys(value).every((k) => value[k] === current.windowState?.[k]))) return false;
      const next = Object.freeze({ ...current, [name]: value });
      const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(temporary, JSON.stringify({ schema: 2, ...next }), { flag: "wx" });
        fs.renameSync(temporary, file);
      } catch (error) {
        if (error.code !== "EEXIST") {
          try { fs.unlinkSync(temporary); }
          catch (cleanup) { if (cleanup.code !== "ENOENT") onError(cleanup); }
        }
        throw new Error("无法保存桌面偏好，旧设置未改变。", { cause: error });
      }
      current = next;
      return true;
    },
  };
}

function isManagedDesktopRequest(window, origin, event) {
  if (!origin || !window || window.isDestroyed() || event.sender !== window.webContents ||
      !event.senderFrame || event.senderFrame !== window.webContents.mainFrame) return false;
  try {
    return new URL(event.senderFrame.url).origin === origin;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return false;
  }
}

function createDesktopUpdater({
  version, updater, getAutoCheck, onChange, onError, confirm, queue, discard,
  getSkippedVersion = () => null, saveSkippedVersion,
  schedule = setTimeout, cancel = clearTimeout, startDelay = 5000, interval = 4 * 60 * 60 * 1000,
}) {
  let status = updater ? "idle" : "disabled";
  let candidate;
  let checkedAt = null;
  let snoozedVersion;
  let checking;
  let installing = false;
  let timer;
  let disposed = false;

  const change = (next) => {
    status = next;
    if (!disposed) onChange();
  };

  async function readUpdate() {
    change("checking");
    try {
      const result = await updater.check(version);
      if (disposed) return;
      candidate = result;
      checkedAt = Date.now();
      change(candidate ? "available" : "current");
    } catch (error) {
      if (disposed) return;
      candidate = null;
      onError(error);
      change("check-failed");
    }
  }

  function check() {
    if (!updater || disposed || installing || status === "installing") return Promise.resolve();
    checking ??= readUpdate().finally(() => { checking = undefined; });
    return checking;
  }

  function arm(delay) {
    if (timer !== undefined) {
      cancel(timer);
      timer = undefined;
    }
    if (!updater || disposed || getAutoCheck() !== true) return;
    timer = schedule(async () => {
      timer = undefined;
      if (disposed || getAutoCheck() !== true) return;
      await check();
      if (timer === undefined) arm(interval);
    }, delay);
  }

  function requireVersion(expected, actual) {
    if (!updater || disposed || checking || installing || status === "installing" ||
        !expected || expected !== actual) {
      throw new Error("版本状态已变化，请重新检查。");
    }
  }

  function changeSkip(expected, restore) {
    requireVersion(expected, restore ? getSkippedVersion() : candidate?.version);
    if (!saveSkippedVersion) throw new Error("当前版本不支持保存提醒偏好。");
    saveSkippedVersion(restore ? null : expected);
    if (snoozedVersion === expected) snoozedVersion = undefined;
    onChange();
  }

  return {
    snapshot: () => ({
      updateStatus: status,
      checkedAt,
      updateVersion: candidate?.version ?? null,
      updateNotes: candidate?.notes ?? "",
      canInstall: updater?.canInstall === true,
      showUpdateNotice: Boolean(candidate && candidate.version !== snoozedVersion && candidate.version !== getSkippedVersion()),
    }),
    check,
    configureSchedule: () => arm(startDelay),
    later(expectedVersion) {
      requireVersion(expectedVersion, candidate?.version);
      if (expectedVersion === getSkippedVersion()) throw new Error("此版本已跳过。");
      snoozedVersion = expectedVersion;
      onChange();
    },
    skip: (version) => changeSkip(version, false),
    restore: (version) => changeSkip(version, true),
    async install(expectedVersion) {
      if (updater?.canInstall !== true) throw new Error("此版本仅支持手动下载安装。");
      if (!updater || disposed || !candidate || candidate.version !== expectedVersion) {
        throw new Error("新版版本已变化或不可用，请重新检查。");
      }
      if (checking || installing || status === "installing") throw new Error("已有更新操作正在进行。");
      installing = true;
      const priorStatus = status;
      const selected = candidate;
      let staged;
      try {
        change("confirming");
        if (!(await confirm(selected.version)) || disposed) {
          change(priorStatus);
          return;
        }
        change("downloading");
        staged = await updater.download(selected);
        if (disposed) return;
        change("installing");
        queue(staged);
        staged = undefined;
      } catch (error) {
        if (!disposed) {
          onError(error);
          change("install-failed");
        }
      } finally {
        installing = false;
        if (staged) await discard(staged);
      }
    },
    blockedByUnsaved() { change("needs-save"); },
    dispose() {
      disposed = true;
      arm(0);
    },
  };
}

module.exports = { createDesktopPreferences, createDesktopUpdater, isManagedDesktopRequest, readDesktopRuntime };
