"use strict";

const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const closeBehaviors = new Set(["ask", "tray", "quit"]);
const defaults = Object.freeze({ closeBehavior: "ask", autoCheck: true });

function readDesktopRuntime(packageInfo) {
  if (packageInfo.workbenchRuntime === undefined) return "preview";
  if (packageInfo.workbenchRuntime !== "product" ||
      !["disabled", "github"].includes(packageInfo.workbenchRelease?.kind)) {
    throw new Error("桌面运行模式与打包配置不匹配。");
  }
  return "product";
}

function createDesktopPreferences(directory, onError) {
  const file = path.join(directory, "desktop-preferences.json");
  let current = defaults;
  try {
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    if (stored?.schema !== 1 || !closeBehaviors.has(stored.closeBehavior) || typeof stored.autoCheck !== "boolean") {
      throw new Error("桌面偏好格式无效。");
    }
    current = Object.freeze({ closeBehavior: stored.closeBehavior, autoCheck: stored.autoCheck });
  } catch (error) {
    if (error.code !== "ENOENT") onError(error);
  }
  return {
    get: () => current,
    set(name, value) {
      const valid = (name === "closeBehavior" && closeBehaviors.has(value)) ||
        (name === "autoCheck" && typeof value === "boolean");
      if (!valid) throw new Error("无效的桌面偏好。");
      if (current[name] === value) return false;
      const next = Object.freeze({ ...current, [name]: value });
      const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
      try {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(temporary, JSON.stringify({ schema: 1, ...next }), { flag: "wx" });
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
    if (!updater || disposed || !getAutoCheck()) return;
    timer = schedule(async () => {
      timer = undefined;
      if (disposed || !getAutoCheck()) return;
      await check();
      if (timer === undefined) arm(interval);
    }, delay);
  }

  return {
    snapshot: () => ({
      updateStatus: status,
      checkedAt,
      updateVersion: candidate?.version ?? null,
      showUpdateNotice: Boolean(candidate && candidate.version !== snoozedVersion),
    }),
    check,
    configureSchedule: () => arm(startDelay),
    later() {
      snoozedVersion = candidate?.version;
      if (!disposed) onChange();
    },
    async install(expectedVersion) {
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
