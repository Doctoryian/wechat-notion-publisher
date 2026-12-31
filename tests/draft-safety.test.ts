import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/drafts/route";
import { closeDbForTest, createDraft, getDb, getDraft, listDrafts, updateDraftWithRevision } from "../src/lib/db";
import { readAssetBuffer, saveImageBufferAsAsset } from "../src/lib/assets";
import { getOrCreateCsrfToken } from "../src/lib/security";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-safety-test-"));
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = dir;
after(() => {
  closeDbForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

const url = "http://127.0.0.1:3000/api/drafts";
function post(body: Record<string, unknown>, csrf = true) {
  return POST(new NextRequest(url, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000",
      "content-type": "application/json",
      ...(csrf ? { "x-workbench-csrf": getOrCreateCsrfToken() } : {}),
    },
    body: JSON.stringify(body),
  }));
}

async function call(action: string, data: Record<string, unknown> = {}) {
  const response = await post({ action, ...data });
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  return result;
}

test("历史与正文同事务，冲突不添历史，最多 30 版；恢复只新建本地副本", async () => {
  const d = createDraft({ title: "初稿", markdown: "# 初版", sourceType: "notion_db", sourceRef: { pageId: "private-page" } });
  const draftId = d.id;
  for (let rev = 1; rev <= 33; rev++) {
    assert.ok(updateDraftWithRevision(draftId, rev, { markdown: "第" + rev + "稿" }).ok);
  }
  assert.equal(updateDraftWithRevision(draftId, 1, { markdown: "冲突" }).ok, false);
  const { versions } = await call("versions", { draftId });
  assert.equal(versions.length, 30);
  assert.equal(versions[0].revision, 33);
  assert.equal(versions.at(-1).revision, 4);
  assert.ok(!("markdown" in versions[0]));
  assert.equal((await call("version_preview", { draftId, revision: 33 })).content.markdown, "第32稿");
  const { id } = await call("version_copy", { draftId, revision: 33 });
  assert.equal(getDraft(id)?.sourceRef, null);
  assert.equal(getDraft(id)?.markdown, "第32稿");
  assert.equal(getDraft(draftId)?.markdown, "第33稿");
});

test("异常快照持久化，按窗口和序号防迟到，恢复不覆盖其他窗口已保存稿", async () => {
  const d = createDraft({ title: "原稿", markdown: "原有" });
  const session = "12345678-1234-1234-1234-123456789012";
  const key = { draftId: d.id, session, seq: 2, baseRevision: 1 };
  const saved = { ...d, markdown: "未保存输入" };
  await call("checkpoint", { ...key, content: saved });
  await call("checkpoint", { ...key, seq: 1, content: d });
  closeDbForTest();
  assert.ok(updateDraftWithRevision(d.id, 1, { markdown: "另一个窗口" }).ok);
  assert.equal((await call("versions", { draftId: d.id })).recoveries.length, 1);
  const { id } = await call("version_copy", key);
  assert.equal(getDraft(id)?.markdown, "未保存输入");
  assert.equal(getDraft(d.id)?.markdown, "另一个窗口");
  await call("checkpoint", { ...key, content: saved });
  assert.equal((await call("versions", { draftId: d.id })).recoveries.length, 0);
  await call("checkpoint", { ...key, seq: 4, content: saved });
  await call("retire_checkpoint", { ...key, seq: 3 });
  assert.equal((await call("versions", { draftId: d.id })).recoveries[0].seq, 4);
  await call("retire_checkpoint", { ...key, seq: 4 });
  assert.equal((await call("versions", { draftId: d.id })).recoveries.length, 0);
});

test("稿件导出和独立自动备份保留本地图片、元信息与 CRLF；丢弃连接、密钥与回写身份", async () => {
  const buffer = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d646420000000049454e44ae426082", "hex");
  const image = saveImageBufferAsAsset({ buffer, sourceType: "notion_file", sourceRef: "private-img-ref" });
  const d = createDraft({ title: "归档文章", coverAssetId: image.id, markdown: "第一行  \r\n![图](asset://" + image.id + ")\r\n",
    htmlRefined: '<p><img src="asset://' + image.id + '"></p>', activeMode: "html", sourceType: "notion_db",
    sourceRef: { notionSourceId: "private-src-id", pageId: "private-page" } });
  await call("manage", { operation: "organize", items: [{ id: d.id, revision: 1 }], category: "归档", tags: ["随笔"] });
  const { archive } = await call("export_archive", { items: [{ id: d.id, revision: 2 }] });
  assert.equal(archive.articles.length, 1);
  assert.equal(archive.assets.length, 1);
  assert.doesNotMatch(JSON.stringify(archive), /private-img-ref|private-src-id|private-page|sourceRef|wechatCache|publish_operations|secretRef|token/i);
  const restored = await call("restore_archive", { archive });
  const copy = getDraft(restored.firstId)!;
  assert.notEqual(copy.id, d.id);
  assert.notEqual(copy.coverAssetId, image.id);
  assert.deepEqual(readAssetBuffer(copy.coverAssetId!).buffer, buffer);
  assert.equal(copy.markdown, d.markdown.replace(image.id, copy.coverAssetId!));
  assert.equal(copy.htmlRefined, d.htmlRefined!.replace(image.id, copy.coverAssetId!));
  assert.equal(copy.sourceRef, null);
  assert.equal(copy.sourceType, "local");
  assert.equal(getDb().prepare("SELECT category FROM drafts WHERE id = ?").get(copy.id)?.category, "归档");
  const automatic = await call("daily_backup");
  assert.ok(automatic.created);
  assert.equal((await call("daily_backup")).created, false);
  closeDbForTest();
  const { backups } = await call("backup_list");
  assert.equal(backups.length, 1);
  assert.equal((await call("restore_backup", { day: backups[0].day })).count, backups[0].count);
  assert.equal(getDraft(d.id)?.revision, 2);
});

test("拒绝越界备份、孤立图片、无效媒体、损坏档案与未授权还原；零残留", async () => {
  const { archive } = await call("export_archive");
  const n = listDrafts().length;
  const images = () => Number(getDb().prepare("SELECT count(*) n FROM assets").get()?.n);
  const old = images();
  assert.equal((await post({ action: "restore_archive", archive }, false)).status, 403);
  for (const change of [{ version: 99 }, { articles: [{}] }, { assets: [] },
    { assets: [{ ...archive.assets[0], base64: "ZmFrZQ==" }] },
    { assets: [{ ...archive.assets[0], id: "../bad" }] }]) {
    assert.equal((await post({ action: "restore_archive", archive: { ...archive, ...change } })).status, 400);
  }
  assert.equal((await post({ action: "restore_backup", day: "../app.db" })).status, 400);
  assert.equal(listDrafts().length, n);
  assert.equal(images(), old);
});

test("另一窗口回收后输入仍可独立另存，保留安全提示，但不得读取、覆盖或重新关联原件", async () => {
  const original = createDraft({ title: "已打开", markdown: "原始正文", sourceType: "notion_db",
    sourceRef: { pageId: "private-page" }, warnings: [{ code: "IMAGE_MISSING", message: "需要补图", blocking: true }] });
  await call("manage", { operation: "trash", items: [{ id: original.id, revision: 1 }] });
  const rescue = { action: "save_editor_copy", sourceDraftId: original.id, sourceRevision: 1,
    title: "救援稿", markdown: "另一窗口仍在写", htmlRefined: "<p>本地输入</p>", activeMode: "html", warnings: [] };
  assert.equal((await post(rescue, false)).status, 403);
  assert.equal((await post({ ...rescue, sourceRevision: 2 })).status, 409);
  assert.equal((await post({ ...rescue, sourceDraftId: "draft_missing" })).status, 409);
  assert.equal((await post({ action: "versions", draftId: original.id })).status, 409);
  const key = { draftId: original.id, baseRevision: 1, session: "87654321-1234-1234-1234-123456789012", seq: 2 };
  await call("checkpoint", { ...key, content: original });
  await call("retire_checkpoint", key);
  await call("checkpoint", { ...key, content: original });
  const response = await post(rescue);
  assert.equal(response.status, 201);
  const { draft } = await response.json();
  assert.equal(draft.markdown, rescue.markdown);
  assert.equal(draft.htmlRefined, rescue.htmlRefined);
  assert.equal(draft.sourceRef, null);
  assert.equal(draft.sourceType, "local");
  assert.equal(draft.warnings[0].blocking, true);
  assert.equal(getDraft(original.id), null);
  assert.equal(updateDraftWithRevision(original.id, 1, { markdown: "不允许写入" }).ok, false);
  await call("manage", { operation: "restore", items: [{ id: original.id, revision: 2 }] });
  assert.equal(getDraft(original.id)?.markdown, original.markdown);
  assert.equal((await call("versions", { draftId: original.id })).recoveries.length, 0);
});

test("备份与还原保留阻断和降级两类确认语义，不携带原始警告或平台身份", async () => {
  for (const blocked of [false, true]) {
    const draft = createDraft({ title: "降级的分栏", markdown: "部分段落", warnings: [
      { code: "COLUMN_DEGRADED", message: "不转存上游描述", location: "private-column", blocking: false },
      ...(blocked ? [{ code: "IMAGE_MISSING" as const, message: "private-image", blocking: true }] : []),
    ] });
    const { archive } = await call("export_archive", { items: [{ id: draft.id, revision: draft.revision }] });
    assert.doesNotMatch(JSON.stringify(archive), /不转存上游描述|private-column|private-image/);
    const restored = await call("restore_archive", { archive });
    const warnings = getDraft(restored.firstId)?.warnings;
    assert.ok(warnings);
    assert.ok(warnings.some((item) => !item.blocking));
    assert.equal(warnings.some((item) => item.blocking), blocked);
    const legacy = structuredClone(archive);
    delete legacy.articles[0].degraded;
    const copy = await call("restore_archive", { archive: legacy });
    assert.ok(getDraft(copy.firstId)?.warnings.some((item) => !item.blocking));
  }
});

test("文本导入和稿件包使用同一正文限额，换行转义不重复计费", async () => {
  const markdown = ("一行内容\n").repeat(500000);
  assert.ok(Buffer.byteLength(markdown) < 8 * 1024 * 1024);
  const exact = markdown.padEnd(markdown.length + 8 * 1024 * 1024 - Buffer.byteLength(markdown), "a");
  assert.equal(Buffer.byteLength(exact), 8 * 1024 * 1024);
  const imported = await post({ action: "import_text", title: "边界文本", markdown: exact });
  assert.equal(imported.status, 201);
  const { draft } = await imported.json();
  const { archive } = await call("export_archive", { items: [{ id: draft.id, revision: 1 }] });
  assert.equal(archive.articles[0].markdown, exact);
  assert.equal((await post({ action: "import_text", title: "超长文本", markdown: exact + "a" })).status, 400);
  const stale = await post({ action: "export_archive", items: [{ id: draft.id, revision: 2 }] });
  assert.equal(stale.status, 409);
});
