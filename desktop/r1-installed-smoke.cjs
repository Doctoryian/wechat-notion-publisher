"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const sha = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(update, name) {
  const changed = await fetch(update.origin + "/fixture/" + name, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
  });
  assert.equal(changed.status, 204);
}

function evalPage(ctx, script) {
  return ctx.window.webContents.executeJavaScript(script, true);
}

function click(ctx, selector) {
  return evalPage(ctx, `document.querySelector(${JSON.stringify(selector)})?.click()`);
}

function desktopAction(ctx, action, value) {
  return evalPage(ctx, `window.workbenchDesktop[${JSON.stringify(action)}](${JSON.stringify(value) ?? ""})`);
}

const readBody = (ctx) => evalPage(ctx, "document.querySelector('[data-testid=cm6-markdown-editor]')?.__cm6Inspect?.().fullDoc");

async function stats(update) {
  const response = await fetch(`${update.origin}/fixture/stats`, { redirect: "error", signal: AbortSignal.timeout(4000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function expectStatus(ctx, status) {
  await ctx.waitFor(() => evalPage(ctx,
    `document.querySelector('[data-testid=desktop-update-status]')?.dataset.status === ${JSON.stringify(status)}`),
  `桌面更新状态 ${status}`);
}

function expectVisibility(ctx, visible, label) {
  return ctx.waitFor(() => !ctx.window.isDestroyed() && ctx.window.isVisible() === visible, label);
}

async function closeViaWindow(ctx) {
  let fired = false;
  const observe = () => { fired = true; };
  ctx.window.once("close", observe);
  try {
    ctx.window.close();
    await ctx.waitFor(() => fired, "收到桌面关闭窗口事件");
  } finally {
    ctx.window.removeListener("close", observe);
  }
}

async function exerciseDesktop(ctx, saved) {
  const { evidence, window, waitFor, update, origin, testChoices } = ctx;
  await window.loadURL(`${origin}/settings`);
  await waitFor(() => evalPage(ctx, `document.querySelector('[data-testid=desktop-current-version]')?.textContent.includes(${JSON.stringify(evidence.version)})`),
    "显示真实安装版本");
  await expectStatus(ctx, "current");
  assert.ok((await desktopAction(ctx, "getState")).checkedAt > 0, "startup did not check automatically");
  await click(ctx, "[data-testid=desktop-auto-check]");
  await waitFor(async () => !(await desktopAction(ctx, "getState")).autoCheck, "设置页暂停自动检查");
  await fixture(update, "unavailable");
  await click(ctx, "[data-testid=desktop-check-update]");
  await expectStatus(ctx, "check-failed");
  await fixture(update, "no-newer");
  await click(ctx, "[data-testid=desktop-check-update]");
  await expectStatus(ctx, "current");
  evidence.checked.push("desktop-about-version-auto-and-manual-checks");

  await window.loadURL(`${origin}/editor/${encodeURIComponent(saved.id)}`);
  await waitFor(async () => (await readBody(ctx)) === saved.markdown, "托盘试验稿件载入");
  window.show();
  await expectVisibility(ctx, true, "关闭测试前显示 Windows 窗口");
  await closeViaWindow(ctx); // The isolated confirmation supplies Cancel on the first close.
  assert.equal(window.isVisible(), true, "cancel must keep the shown window open");
  assert.equal((await desktopAction(ctx, "getState")).closeBehavior, "ask");
  testChoices.close = 0;
  await closeViaWindow(ctx);
  await expectVisibility(ctx, false, "选择托盘后隐藏窗口");
  assert.equal(ctx.tray()?.isDestroyed(), false);
  assert.equal((await desktopAction(ctx, "getState")).closeBehavior, "tray");

  const initialStats = await stats(update);
  await fixture(update, "signed-release");
  await desktopAction(ctx, "setAutoCheck", true);
  await waitFor(async () => (await desktopAction(ctx, "getState")).updateStatus === "available", "缩到托盘时自动发现新版");
  assert.equal(window.isVisible(), false, "automatic update stole focus");
  const detected = await stats(update);
  assert.ok(detected.manifestReads > initialStats.manifestReads);
  assert.equal(detected.transferred, initialStats.transferred);
  ctx.tray().emit("double-click");
  await expectVisibility(ctx, true, "托盘双击恢复窗口");
  assert.equal(await readBody(ctx), saved.markdown);
  await waitFor(() => evalPage(ctx, "Boolean(document.querySelector('[data-testid=desktop-update-notice]'))"), "原稿显示非模态更新提醒");
  evidence.checked.push("tray-detected-update-without-download-and-restored-same-draft");

  await evalPage(ctx, "Array.from(document.querySelectorAll('[data-testid=desktop-update-notice] button')).find(b=>b.textContent==='稍后').click()");
  await waitFor(() => evalPage(ctx, "!document.querySelector('[data-testid=desktop-update-notice]')"), "用户选择稍后");
  await window.loadURL(`${origin}/settings`);
  await expectStatus(ctx, "available");
  const confirmed = testChoices.confirmations;
  await click(ctx, "[data-testid=desktop-install-update]");
  await waitFor(() => testChoices.confirmations > confirmed, "下载前获得原生确认结果");
  await expectStatus(ctx, "available");
  assert.equal((await stats(update)).transferred, initialStats.transferred);
  await click(ctx, "[data-testid=desktop-auto-check]");
  await waitFor(async () => !(await desktopAction(ctx, "getState")).autoCheck, "升级前记住关闭自动检查");
  evidence.checked.push("postpone-and-decline-leave-installer-undownloaded");
}

async function simulate(ctx, saved) {
  const { update, evidence, window, waitFor, rendererJson, sandboxRelease } = ctx;
  if (sandboxRelease) await exerciseDesktop(ctx, saved);
  await fixture(update, "no-newer");
  assert.equal(await update.check(evidence.version), null);
  evidence.checked.push("same-version-not-installed");
  if (sandboxRelease) {
    await fixture(update, "downgrade");
    assert.equal(await update.check(evidence.version), null);
    evidence.checked.push("rejects-downgrade");
    await fixture(update, "bad-manifest-signature");
    await assert.rejects(update.check(evidence.version), /清单签名/);
    evidence.checked.push("rejects-tampered-manifest-before-download");
  }

  const negatives = [["wrong-digest", /校验/], ["unsigned", /签名/]];
  if (sandboxRelease) negatives.push(["wrong-signer", /发布者/]);
  for (const [name, error] of negatives) {
    await fixture(update, name);
    const candidate = await update.check(evidence.version);
    assert.ok(candidate);
    await assert.rejects(update.download(candidate), error);
    assert.equal((await rendererJson("/api/settings")).status, 200);
    evidence.checked.push("rejects-" + name + "-without-closing");
  }

  await fixture(update, "signed-release");
  const candidate = await update.check(evidence.version);
  assert.ok(candidate);
  const staged = sandboxRelease ? null : await update.download(candidate);
  if (!sandboxRelease) evidence.checked.push("downloads-exact-installer-and-verifies-sandbox-signer");

  const api = "/api/drafts/" + encodeURIComponent(saved.id);
  await window.loadURL(ctx.origin + "/editor/" + encodeURIComponent(saved.id));
  const editor = '[aria-label="Markdown 正文编辑器"]';
  await waitFor(() => window.webContents.executeJavaScript("Boolean(document.querySelector(" + JSON.stringify(editor) + "))"),
    "打开升级前草稿");
  if (sandboxRelease) {
    assert.equal((await rendererJson(api, "PATCH", { expectedRevision: saved.revision, author: "Sandbox concurrent edit" })).status, 200);
  }
  await window.webContents.executeJavaScript("document.querySelector(" + JSON.stringify(editor) + ").focus()", true);
  const newText = "升级前仍在写作的合成文字";
  await window.webContents.insertText(newText);
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=cm6-markdown-editor]')?.__cm6Inspect?.().fullDoc.includes(" + JSON.stringify(newText) + ")"),
    "保存前的编辑已输入");
  if (sandboxRelease) {
    await waitFor(() => evalPage(ctx, "document.querySelector('[data-testid=conflict-alert]')?.textContent.includes('修订号冲突')"),
      "升级下载期间保持可验证的未保存状态");
    const beforeHide = await readBody(ctx);
    await closeViaWindow(ctx);
    await expectVisibility(ctx, false, "记住的托盘行为隐藏冲突中的稿件");
    ctx.tray().emit("double-click");
    await expectVisibility(ctx, true, "恢复冲突中的原稿窗口");
    assert.equal(await readBody(ctx), beforeHide);
    await desktopAction(ctx, "check");
    ctx.testChoices.install = true;
    await desktopAction(ctx, "install", candidate.version);
  } else ctx.queueInstall(staged);
  await waitFor(() => ctx.blocked() > 0, "未保存草稿阻止自动关闭", 10000);
  evidence.checked.push("update-refuses-to-close-an-unsaved-editor");

  if (sandboxRelease) {
    assert.equal((await desktopAction(ctx, "getState")).updateStatus, "needs-save");
    assert.equal(window.isVisible(), true, "an update attempt must neither quit nor hide a dirty editor");
    evidence.checked.push("downloads-exact-installer-and-verifies-sandbox-signer", "signed-manifest-authorizes-new-windows-signer",
      "update-close-takes-priority-over-remembered-tray");
    await evalPage(ctx, "Array.from(document.querySelectorAll('[data-testid=conflict-alert] button')).find(b=>b.textContent==='另存当前内容为新本地副本').click()");
  } else await click(ctx, "[data-testid=save-draft-btn]");
  const latest = await waitFor(async () => {
    const id = new URL(window.webContents.getURL()).pathname.split("/").at(-1);
    if (!id || (sandboxRelease && id === saved.id)) return false;
    const response = await rendererJson(`/api/drafts/${encodeURIComponent(id)}`);
    return response.status === 200 && response.data.draft.markdown.includes(newText) ? response.data.draft : false;
  }, "确认保存后升级");
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=save-status]')?.textContent.includes('已保存')"),
    "编辑器确认该修订已保存");
  fs.writeFileSync(path.join(ctx.smokeRoot, "r1-upgrade-draft.json"),
    JSON.stringify({ id: latest.id, digest: sha(latest.markdown), revision: latest.revision, next: candidate.version }), { flag: "wx" });
  evidence.status = "workbench-checks-passed";
  if (sandboxRelease) {
    // The old renderer will be destroyed on success; the guest verifies the actual installed files and reopens the new process.
    await evalPage(ctx, `void window.workbenchDesktop.install(${JSON.stringify(candidate.version)}).catch(() => {
      document.documentElement.setAttribute('data-test-update-command-failed', 'true');
    }); true`);
  } else ctx.queueInstall(staged);
}

async function verifyReopened(ctx) {
  const baseline = JSON.parse(fs.readFileSync(path.join(ctx.smokeRoot, "r1-upgrade-draft.json"), "utf8"));
  assert.equal(ctx.evidence.version, baseline.next);
  const record = await ctx.rendererJson("/api/drafts/" + encodeURIComponent(baseline.id));
  assert.equal(record.status, 200);
  assert.equal(record.data.draft.revision, baseline.revision);
  assert.ok(sha(record.data.draft.markdown) === baseline.digest, "saved draft changed during upgrade");
  ctx.evidence.checked.push("new-installed-version-keeps-the-exact-saved-draft");
  if (ctx.sandboxRelease) {
    const desktop = await desktopAction(ctx, "getState");
    assert.equal(desktop.closeBehavior, "tray");
    assert.equal(desktop.autoCheck, false);
    ctx.window.show();
    await expectVisibility(ctx, true, "升级后显示 Windows 窗口");
    await closeViaWindow(ctx);
    await expectVisibility(ctx, false, "升级后保留托盘关闭方式");
    ctx.tray().emit("double-click");
    await expectVisibility(ctx, true, "升级后托盘恢复当前窗口");
    ctx.evidence.checked.push("tray-and-auto-check-preferences-survive-installed-upgrade");
  }
}

module.exports = { simulate, verifyReopened };

