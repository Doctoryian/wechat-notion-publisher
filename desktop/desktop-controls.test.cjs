"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createDesktopPreferences, createDesktopUpdater, isManagedDesktopRequest, readDesktopRuntime } = require("./desktop-controls.cjs");

test("only explicit product packaging selects the product runtime", () => {
  assert.equal(readDesktopRuntime({}), "preview");
  assert.equal(readDesktopRuntime({ workbenchRelease: { kind: "windows-sandbox" } }), "preview");
  assert.equal(readDesktopRuntime({ workbenchRuntime: "product", workbenchRelease: { kind: "disabled" } }), "product");
  assert.equal(readDesktopRuntime({ workbenchRuntime: "product", workbenchRelease: { kind: "notify" } }), "product");
  assert.throws(() => readDesktopRuntime({ workbenchRelease: { kind: "notify" } }));
  assert.throws(() => readDesktopRuntime({ workbenchRuntime: "product" }));
  assert.throws(() => readDesktopRuntime({ workbenchRuntime: "preview", workbenchRelease: { kind: "disabled" } }));
  assert.throws(() => readDesktopRuntime({ workbenchRuntime: "product", workbenchRelease: { kind: "windows-sandbox" } }));
});

test("close and automatic-check choices persist locally, invalid choices are not written", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-desktop-prefs-"));
  t.after(() => {
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  const warnings = [];
  const preferences = createDesktopPreferences(dir, (error) => warnings.push(error));
  const defaults = { closeBehavior: "ask", minimizeBehavior: "taskbar", autoCheck: null, skippedVersion: null, windowState: null };
  assert.deepEqual(preferences.get(), defaults);
  preferences.set("closeBehavior", "tray");
  preferences.set("minimizeBehavior", "tray");
  preferences.set("skippedVersion", "1.2.3");
  preferences.set("autoCheck", false);
  assert.throws(() => preferences.set("minimizeBehavior", "quit"));
  assert.throws(() => preferences.set("skippedVersion", "../../bad"));
  assert.throws(() => preferences.set("windowState", { x: Infinity }));
  assert.throws(() => preferences.set("closeBehavior", "minimize"));
  assert.throws(() => preferences.set("autoCheck", "true"));
  assert.throws(() => preferences.set("apiKey", "not a desktop preference"));
  assert.deepEqual(createDesktopPreferences(dir, (error) => warnings.push(error)).get(), {
    ...defaults, closeBehavior: "tray", minimizeBehavior: "tray", autoCheck: false, skippedVersion: "1.2.3",
  });
  const [file] = fs.readdirSync(dir);
  fs.writeFileSync(path.join(dir, file), "{ broken json");
  assert.deepEqual(createDesktopPreferences(dir, (error) => warnings.push(error)).get(), defaults);
  assert.equal(warnings.length, 1);
});

test("legacy opt-out survives; legacy default true and invalid settings never authorize a network timer", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-prefs-migrate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "desktop-preferences.json");
  for (const autoCheck of [true, false]) {
    const old = JSON.stringify({ schema: 1, closeBehavior: "quit", autoCheck });
    fs.writeFileSync(file, old);
    const prefs = createDesktopPreferences(dir, assert.fail);
    assert.equal(prefs.get().autoCheck, autoCheck ? null : false);
    assert.equal(prefs.get().closeBehavior, "quit");
    assert.equal(fs.readFileSync(file, "utf8"), old);
    prefs.set("minimizeBehavior", "tray");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).schema, 2);
    assert.equal(createDesktopPreferences(dir, assert.fail).get().autoCheck, autoCheck ? null : false);
    prefs.set("autoCheck", true);
    assert.equal(createDesktopPreferences(dir, assert.fail).get().autoCheck, true);
  }
});

test("only the top frame of the owned loopback window may send desktop commands", () => {
  const origin = "http://127.0.0.1:58311";
  const mainFrame = { url: `${origin}/settings` };
  const sender = { mainFrame };
  const window = { isDestroyed: () => false, webContents: sender };
  assert.equal(isManagedDesktopRequest(window, origin, { sender, senderFrame: mainFrame }), true);
  assert.equal(isManagedDesktopRequest(window, origin, { sender, senderFrame: { ...mainFrame } }), false);
  assert.equal(isManagedDesktopRequest(window, origin, { sender: { ...sender }, senderFrame: mainFrame }), false);
  assert.equal(isManagedDesktopRequest(window, origin, { sender, senderFrame: null }), false);
  mainFrame.url = "https://example.com/settings";
  assert.equal(isManagedDesktopRequest(window, origin, { sender, senderFrame: mainFrame }), false);
  mainFrame.url = "not a URL";
  assert.equal(isManagedDesktopRequest(window, origin, { sender, senderFrame: mainFrame }), false);
});

const newer = Object.freeze({ version: "0.1.1", sha256: "opaque" });

function testRig(check = async () => newer) {
  const jobs = new Map();
  const calls = { checks: 0, confirmations: 0, downloads: 0, queues: 0, discards: 0, errors: 0 };
  let auto = true;
  let approved = false;
  const controls = createDesktopUpdater({
    version: "0.1.0",
    updater: {
      canInstall: true,
      check: async () => { calls.checks++; return check(); },
      download: async (candidate) => { calls.downloads++; assert.equal(candidate, newer); return { file: "fixture" }; },
    },
    getAutoCheck: () => auto,
    onChange: () => undefined,
    onError: () => { calls.errors++; },
    confirm: async (version) => { calls.confirmations++; assert.equal(version, newer.version); return approved; },
    queue: () => { calls.queues++; },
    discard: async () => { calls.discards++; },
    schedule: (run, ms) => { const handle = Symbol("timer"); jobs.set(handle, { run, ms }); return handle; },
    cancel: (handle) => { jobs.delete(handle); },
    startDelay: 10,
    interval: 100,
  });
  return { controls, calls, jobs, approve: () => { approved = true; }, setAuto: (value) => { auto = value; } };
}

test("concurrent checks share one lookup and a new version never downloads by checking or postponing", async () => {
  const gate = Promise.withResolvers();
  const { controls, calls } = testRig(() => gate.promise);
  const a = controls.check();
  const b = controls.check();
  assert.equal(calls.checks, 1);
  gate.resolve(newer);
  await Promise.all([a, b]);
  const state = controls.snapshot();
  assert.equal(state.updateStatus, "available");
  assert.equal(state.updateVersion, "0.1.1");
  assert.equal(state.showUpdateNotice, true);
  assert.equal("sha256" in state, false);
  controls.later(state.updateVersion);
  await controls.check();
  assert.equal(controls.snapshot().showUpdateNotice, false);
  assert.equal(controls.snapshot().updateVersion, "0.1.1");
  assert.equal(calls.downloads, 0);
  assert.equal(calls.confirmations, 0);
});

test("startup and periodic checks are scheduled, and opt-out or exit clears the timer", async () => {
  const { controls, calls, jobs, setAuto } = testRig();
  controls.configureSchedule();
  let [job] = jobs.values();
  assert.equal(job.ms, 10);
  jobs.clear();
  await job.run();
  assert.equal(calls.checks, 1);
  [job] = jobs.values();
  assert.equal(job.ms, 100);
  setAuto(false);
  controls.configureSchedule();
  assert.equal(jobs.size, 0);
  await job.run(); // A timer already dispatched when the preference changed.
  assert.equal(calls.checks, 1);
  await controls.check();
  assert.equal(calls.checks, 2);
  setAuto(true);
  controls.configureSchedule();
  assert.equal(jobs.size, 1);
  controls.dispose();
  assert.equal(jobs.size, 0);
});

test("an exact shown version and native confirmation are needed before any installer download", async () => {
  const { controls, calls, approve } = testRig();
  await controls.check();
  await assert.rejects(controls.install("0.1.2"), /版本/);
  assert.equal(calls.confirmations, 0);
  await controls.install("0.1.1");
  assert.equal(calls.confirmations, 1);
  assert.equal(calls.downloads, 0);
  approve();
  await controls.install("0.1.1");
  assert.equal(calls.downloads, 1);
  assert.equal(calls.queues, 1);
  assert.equal(calls.discards, 0);
  controls.blockedByUnsaved();
  assert.equal(controls.snapshot().updateStatus, "needs-save");
  assert.equal(controls.snapshot().updateVersion, "0.1.1");
});

test("failed checks are not reported as current and do not keep an installable candidate", async () => {
  let fail = false;
  const { controls, calls } = testRig(async () => {
    if (fail) throw new Error("offline");
    return newer;
  });
  await controls.check();
  const checkedAt = controls.snapshot().checkedAt;
  assert.ok(checkedAt);
  fail = true;
  await controls.check();
  assert.equal(controls.snapshot().checkedAt, checkedAt);
  assert.equal(controls.snapshot().updateStatus, "check-failed");
  assert.equal(controls.snapshot().updateVersion, null);
  await assert.rejects(controls.install("0.1.1"), /版本/);
  assert.equal(calls.downloads, 0);
});

test("read-only updates support manual checks, persistent skip, undo and new versions, never download", async () => {
  let current = "1.2.3", skipped = null, calls = 0;
  const fail = () => assert.fail("notification cannot trigger an installer or a timer without consent");
  const init = () => createDesktopUpdater({
    version: "0.3.0", updater: { canInstall: false, check: async () => { calls++; return { version: current, notes: "新说明" }; }, download: fail },
    getAutoCheck: () => null, getSkippedVersion: () => skipped, saveSkippedVersion: (value) => { skipped = value; },
    onChange() {}, onError: assert.fail, confirm: fail, queue: fail, discard: fail, schedule: fail,
  });
  let controls = init();
  controls.configureSchedule();
  assert.equal(calls, 0);
  await controls.check();
  assert.equal(controls.snapshot().updateNotes, "新说明");
  assert.equal(controls.snapshot().canInstall, false);
  await assert.rejects(controls.install("1.2.3"), /手动/);
  assert.throws(() => controls.skip("2.0.0"), /版本/);
  controls.skip("1.2.3");
  assert.equal(controls.snapshot().showUpdateNotice, false);
  controls.dispose();
  controls = init();
  await controls.check();
  assert.equal(controls.snapshot().showUpdateNotice, false);
  assert.equal(controls.snapshot().updateVersion, "1.2.3");
  controls.restore("1.2.3");
  assert.equal(controls.snapshot().showUpdateNotice, true);
  controls.skip("1.2.3");
  current = "1.2.4";
  await controls.check();
  assert.equal(controls.snapshot().showUpdateNotice, true);
  assert.equal(calls, 3);
});

test("reminders target the displayed version; restore does not clear a newer snooze", async () => {
  let skipped = null, current = "0.4.2";
  const controls = createDesktopUpdater({
    version: "0.4.1", updater: { canInstall: false, check: async () => ({ version: current }) },
    getAutoCheck: () => false, getSkippedVersion: () => skipped,
    saveSkippedVersion: (version) => { skipped = version; }, onChange() {}, onError: assert.fail,
  });
  assert.throws(() => controls.later(current), /版本/);
  await controls.check();
  controls.skip(current);
  assert.throws(() => controls.later(current), /版本/);
  current = "0.4.3";
  const checking = controls.check();
  assert.throws(() => controls.restore("0.4.2"), /版本/);
  await checking;
  assert.throws(() => controls.later("0.4.2"), /版本/);
  assert.throws(() => controls.later(), /版本/);
  assert.throws(() => controls.skip(null), /版本/);
  assert.equal(controls.snapshot().showUpdateNotice, true);
  controls.later(current);
  controls.restore("0.4.2");
  assert.equal(skipped, null);
  assert.equal(controls.snapshot().showUpdateNotice, false);
  current = "0.4.4";
  await controls.check();
  assert.equal(controls.snapshot().showUpdateNotice, true);
  controls.skip(current);
  assert.throws(() => controls.restore("0.4.2"), /版本/);
  assert.equal(skipped, current);
  controls.dispose();
  assert.throws(() => controls.restore(current), /版本/);
  assert.equal(skipped, current);
});
