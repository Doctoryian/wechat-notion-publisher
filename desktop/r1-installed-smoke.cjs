"use strict";

const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { checkR1, downloadR1 } = require("./signed-update-r1.cjs");

const sha = (value) => createHash("sha256").update(value).digest("hex");

async function fixture(policy, name) {
  const changed = await fetch(policy.origin + "/fixture/" + name, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
  });
  assert.equal(changed.status, 204);
}

async function simulate(ctx, saved) {
  const { policy, evidence, window, waitFor, rendererJson } = ctx;
  await fixture(policy, "no-newer");
  assert.equal(await checkR1(policy, evidence.version), null);
  evidence.checked.push("same-version-not-installed");

  for (const [name, error] of [["wrong-digest", /校验/], ["unsigned", /签名/]]) {
    await fixture(policy, name);
    const candidate = await checkR1(policy, evidence.version);
    assert.ok(candidate);
    await assert.rejects(downloadR1(policy, candidate), error);
    assert.equal((await rendererJson("/api/settings")).status, 200);
    evidence.checked.push("rejects-" + name + "-without-closing");
  }

  await fixture(policy, "signed-release");
  const candidate = await checkR1(policy, evidence.version);
  assert.ok(candidate);
  const staged = await downloadR1(policy, candidate);
  evidence.checked.push("downloads-exact-installer-and-verifies-sandbox-signer");

  const api = "/api/drafts/" + encodeURIComponent(saved.id);
  await window.loadURL(ctx.origin + "/editor/" + encodeURIComponent(saved.id));
  const editor = '[aria-label="Markdown 正文编辑器"]';
  await waitFor(() => window.webContents.executeJavaScript("Boolean(document.querySelector(" + JSON.stringify(editor) + "))"),
    "打开升级前草稿");
  await window.webContents.executeJavaScript("document.querySelector(" + JSON.stringify(editor) + ").focus()", true);
  const newText = "升级前仍在写作的合成文字";
  await window.webContents.insertText(newText);
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=cm6-markdown-editor]')?.__cm6Inspect?.().fullDoc.includes(" + JSON.stringify(newText) + ")"),
    "保存前的编辑已输入");
  ctx.queueInstall(staged);
  await waitFor(() => ctx.blocked() > 0, "未保存草稿阻止自动关闭", 10000);
  evidence.checked.push("update-refuses-to-close-an-unsaved-editor");

  await window.webContents.executeJavaScript("document.querySelector('[data-testid=save-draft-btn]').click()", true);
  const latest = await waitFor(async () => {
    const response = await rendererJson(api);
    return response.status === 200 && response.data.draft.markdown.includes(newText) ? response.data.draft : false;
  }, "确认保存后升级");
  await waitFor(() => window.webContents.executeJavaScript("document.querySelector('[data-testid=save-status]')?.textContent.includes('已保存')"),
    "编辑器确认该修订已保存");
  fs.writeFileSync(path.join(ctx.smokeRoot, "r1-upgrade-draft.json"),
    JSON.stringify({ id: latest.id, digest: sha(latest.markdown), revision: latest.revision, next: candidate.version }), { flag: "wx" });
  evidence.status = "workbench-checks-passed";
  ctx.queueInstall(staged);
}

async function verifyReopened(ctx) {
  const baseline = JSON.parse(fs.readFileSync(path.join(ctx.smokeRoot, "r1-upgrade-draft.json"), "utf8"));
  assert.equal(ctx.evidence.version, baseline.next);
  const record = await ctx.rendererJson("/api/drafts/" + encodeURIComponent(baseline.id));
  assert.equal(record.status, 200);
  assert.equal(record.data.draft.revision, baseline.revision);
  assert.ok(sha(record.data.draft.markdown) === baseline.digest, "saved draft changed during upgrade");
  ctx.evidence.checked.push("new-installed-version-keeps-the-exact-saved-draft");
}

module.exports = { simulate, verifyReopened };
