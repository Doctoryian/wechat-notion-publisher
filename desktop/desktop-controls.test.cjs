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
  assert.deepEqual(preferences.get(), { closeBehavior: "ask", autoCheck: true });
  preferences.set("closeBehavior", "tray");
  preferences.set("autoCheck", false);
  assert.throws(() => preferences.set("closeBehavior", "minimize"));
  assert.throws(() => preferences.set("autoCheck", "true"));
  assert.throws(() => preferences.set("apiKey", "not a desktop preference"));
  assert.deepEqual(createDesktopPreferences(dir, (error) => warnings.push(error)).get(), {
    closeBehavior: "tray", autoCheck: false,
  });
  const [file] = fs.readdirSync(dir);
  fs.writeFileSync(path.join(dir, file), "{ broken json");
  assert.deepEqual(createDesktopPreferences(dir, (error) => warnings.push(error)).get(), {
    closeBehavior: "ask", autoCheck: true,
  });
  assert.equal(warnings.length, 1);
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
  controls.later();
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
