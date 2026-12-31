import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { NextRequest } from "next/server";
import { GET, POST } from "../src/app/api/drafts/route";
import { closeDbForTest, createDraft, getDb, listDrafts, publishActivity } from "../src/lib/db";
import { draftDownloadName, inspectDraftFile } from "../src/lib/draft-library";
import { getOrCreateCsrfToken } from "../src/lib/security";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-library-test-"));
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = dir;
after(() => {
  closeDbForTest();
  fs.rmSync(dir, { recursive: true, force: true });
});

const url = "http://127.0.0.1:3000/api/drafts";

test("单篇下载名保留标题与日期，过滤 Windows 路径、控制字符、方向覆盖与设备名", () => {
  const day = "2026-12-27";
  assert.equal(draftDownloadName(" ..河边/的:早晨? \u202e\u0000", true, day), "文章-河边 的 早晨-2026-12-27.md");
  assert.equal(draftDownloadName(" CON. ", false, day), "工作台稿件-CON-2026-12-27.json");
  assert.equal(draftDownloadName(undefined, false, day), "工作台稿件-2026-12-27.json");
  assert.equal(draftDownloadName("🌲".repeat(128), true, day), "文章-" + "🌲".repeat(60) + "-" + day + ".md");
  assert.equal(draftDownloadName(" ".repeat(179) + "🌲", true, day), "文章-🌲-2026-12-27.md");
});

test("文件预览保留原始 CRLF 和尾空白，拒绝空文、二进制、多余扩展和超限文件", async () => {
  const markdown = "## 标题\r\n" + "沿河走  \r\n".repeat(500);
  const file = await inspectDraftFile(new File(["\ufeff", markdown], "我的稿件.MARKDOWN"));
  assert.equal(file.action, "import_text");
  assert.deepEqual(file.body, { title: "我的稿件", markdown });
  assert.equal(file.preview, markdown.slice(0, 500) + "…");
  const emoji = "🌊".repeat(500);
  assert.equal((await inspectDraftFile(new File([emoji + "海边"], "海.md"))).preview, emoji + "…");
  for (const raw of ["", "  \n", "\u0000内容"]) {
    await assert.rejects(inspectDraftFile(new File([raw], "正文.txt")), /文件为空/);
  }
  await assert.rejects(inspectDraftFile(new File(["正文"], "图片.png")), /请选择 Markdown/);
  await assert.rejects(inspectDraftFile(new File([new Uint8Array([255])], "稿.md")), /UTF-8/);
  for (const [name, limit] of [["稿.md", 8], ["备份.json", 64]] as const) {
    const oversized = new File(["a"], name);
    Object.defineProperty(oversized, "size", { value: limit * 1024 * 1024 + 1 });
    oversized.arrayBuffer = () => { throw new Error("不应读取超限文件"); };
    await assert.rejects(inspectDraftFile(oversized), new RegExp(limit + " MB"));
  }
});

test("稿件包只预览前三篇纯文本，逐项防空值与损坏的精修正文", async () => {
  const make = (articles: unknown[]) => new File([JSON.stringify({
    format: "wx-workbench-articles", version: 1, articles, assets: [],
  })], "本机备份.json");
  const html = { title: "读书", markdown: "旧的正文", htmlRefined: "<img src='https://example.invalid/p'>", activeMode: "html" };
  const a = { title: "旅行", markdown: "散步", activeMode: "markdown" };
  const inspected = await inspectDraftFile(make([html, a, a, { ...a, title: "第四篇" }]));
  assert.equal(inspected.count, 4);
  assert.match(inspected.preview, /<img src=/);
  assert.doesNotMatch(inspected.preview, /第四篇|旧的正文/);
  for (const invalid of [null, false, {}, { ...html, htmlRefined: null }, { ...a, markdown: 12 }]) {
    await assert.rejects(inspectDraftFile(make([a, a, a, invalid])), /不完整/);
  }
  await assert.rejects(inspectDraftFile(make([])), /不支持|不受支持/);
  await assert.rejects(inspectDraftFile(make(Array(5001).fill(a))), /不受支持/);
});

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

async function search(options: Record<string, unknown> = {}) {
  const response = await post({ action: "list_summaries", ...options });
  assert.equal(response.status, 200);
  return response.json();
}

test("升级旧库并重启：原稿、HTML 精修、修订号、警告与置顶状态保持可用", async () => {
  const legacy = fs.mkdtempSync(path.join(os.tmpdir(), "wx-library-before-040-"));
  const id = "draft_0123456789abcdefabcd";
  const markdown = "# 旧稿\r\n保留两个空格  \r\n";
  const html = "<p>旧稿精修</p>";
  const warning = { code: "COLUMN_DEGRADED", message: "确认版式", blocking: false };
  try {
    process.env.APP_DATA_DIR = legacy;
    const original = new DatabaseSync(path.join(legacy, "app.db"));
    try {
      original.exec(`CREATE TABLE drafts (
        id TEXT PRIMARY KEY, source_type TEXT, source_ref_json TEXT, revision INTEGER, title TEXT, author TEXT,
        digest TEXT, cover_asset_id TEXT, markdown TEXT, html_refined TEXT, active_mode TEXT, html_base_revision INTEGER,
        theme_id TEXT, theme_primary_color TEXT, theme_font_size INTEGER, warnings_json TEXT, created_at TEXT, updated_at TEXT)`);
      original.prepare(`INSERT INTO drafts VALUES (?,?,NULL,13,'旧稿','编辑','摘要',NULL,?,?,'html',12,
        'wechat-green','#07c160',15,?,'2025-01-01','2026-01-01')`).run(id, "local", markdown, html, JSON.stringify([warning]));
    } finally { original.close(); }
    const list = await search();
    assert.equal(list.total, 1);
    assert.equal(list.items[0].pinned, false);
    assert.deepEqual(list.items[0].tags, []);
    assert.equal(list.items[0].trashedAt, null);
    assert.equal((await post({ action: "manage", operation: "pin", pinned: true, items: [{ id, revision: 13 }] })).status, 200);
    closeDbForTest();
    const [draft] = listDrafts();
    assert.equal(draft.markdown, markdown);
    assert.equal(draft.htmlRefined, html);
    assert.equal(draft.activeMode, "html");
    assert.equal(draft.revision, 14);
    assert.equal(draft.htmlBaseRevision, 12);
    assert.equal(draft.externalLinksAsFootnotes, false);
    assert.deepEqual(draft.warnings, [warning]);
    assert.equal((await search()).items[0].pinned, true);
  } finally {
    closeDbForTest();
    process.env.APP_DATA_DIR = dir;
    fs.rmSync(legacy, { recursive: true, force: true });
  }
});

test("both entry points can request a genuinely blank local draft without changing legacy creates", async () => {
  const blank = await post({ action: "create_blank" });
  assert.equal(blank.status, 201);
  const { draft } = await blank.json();
  assert.equal(draft.title, "");
  assert.equal(draft.markdown, "");
  assert.equal(draft.sourceRef, null);
  assert.equal(draft.sourceType, "local");
  const legacy = await post({ markdown: "保留旧正文" });
  assert.equal((await legacy.json()).draft.title, "未命名本地草稿");
});

test("summary windows are bounded, stable at equal timestamps and never include body or source identity", async () => {
  const originals = listDrafts().length;
  const inserted = Array.from({ length: 28 }, (_, i) => createDraft({
    title: "分页样稿 " + i,
    author: i === 8 ? "Café" : "测试作者",
    digest: i === 9 ? "100%_原文" : "摘要",
    markdown: "正文不得出现在列表".repeat(40),
    htmlRefined: "<section>精修秘密</section>",
    sourceType: i % 2 ? "notion_db" : "local",
    sourceRef: i % 2 ? { pageId: "not-for-listing" } : null,
  })).reverse();
  getDb().prepare("UPDATE drafts SET updated_at = ? WHERE title LIKE '分页样稿 %'").run("2030-01-01T00:00:00.000Z");
  const first = await search({ pageSize: 6 });
  assert.equal(first.total, originals + 28);
  assert.equal(first.items.length, 6);
  for (const row of first.items) {
    for (const key of ["markdown", "htmlRefined", "sourceRef", "warnings"]) assert.ok(!(key in row));
  }
  assert.doesNotMatch(JSON.stringify(first), /正文不得|精修秘密|not-for-listing/);
  const pages = await Promise.all([1, 2, 3].map((page) => search({ query: "分页样稿", page, pageSize: 10 })));
  assert.deepEqual(pages.map((page) => page.items.length), [10, 10, 8]);
  assert.deepEqual(pages.flatMap((page) => page.items.map((row: { id: string }) => row.id)), inserted.map((d) => d.id));
  const filtered = await search({ query: " 分页样稿 ", source: "notion", page: 99, pageSize: 10 });
  assert.equal(filtered.total, originals + 28);
  assert.equal(filtered.matching, 14);
  assert.equal(filtered.page, 2);
  assert.equal(filtered.items.length, 4);
  assert.equal((await search({ query: "CAFÉ", source: "local" })).matching, 1);
  assert.equal((await search({ query: "%_" })).matching, 1);
  assert.equal((await search({ query: "正文不得" })).matching, 0);
  assert.equal((await search({ query: "' OR 1=1 --" })).matching, 0);
  const legacy = await GET(new NextRequest(url));
  assert.equal((await legacy.json()).drafts.length, originals + 28);
  assert.equal(listDrafts().length, originals + 28);
});

test("invalid summary requests and missing CSRF never create an accidental draft", async () => {
  const count = listDrafts().length;
  for (const bad of [{ page: -1 }, { page: 1.5 }, { pageSize: 0 }, { pageSize: 101 }, { source: "other" }, { query: [] }]) {
    assert.equal((await post({ action: "list_summaries", ...bad })).status, 400);
  }
  assert.equal((await post({ action: "list_summaries" }, false)).status, 403);
  assert.equal((await post({ action: "create_blank" }, false)).status, 403);
  assert.equal((await post({ action: "invalid_action" })).status, 400);
  assert.equal(listDrafts().length, count);
});

test("文章管理批量按修订号提交，归档可恢复，副本不继承来源或推稿身份", async () => {
  const first = createDraft({ title: "管理原稿", sourceType: "notion_db", sourceRef: { pageId: "original" },
    markdown: "# 保留", htmlRefined: "<h2>保留</h2>", activeMode: "html" });
  const second = createDraft({ title: "管理稿二" });
  const ref = (id: string, revision = 1) => ({ id, revision });
  const manage = (operation: string, items: ReturnType<typeof ref>[], fields = {}) =>
    post({ action: "manage", operation, items, ...fields });
  assert.equal((await post({ action: "manage", operation: "trash", items: [ref(first.id)] }, false)).status, 403);
  assert.equal((await manage("trash", [ref(first.id), ref(second.id, 99)])).status, 409);
  assert.equal((await manage("trash", [ref(first.id), ref(first.id)])).status, 400);
  assert.equal((await manage("organize", [ref(first.id), ref(second.id)], {
    category: "选题", tags: ["故事", "阅读", "故事"],
  })).status, 200);
  assert.equal((await manage("pin", [ref(first.id, 2)], { pinned: true })).status, 200);
  const organized = await search({ category: "选题", tag: "阅读" });
  assert.equal(organized.matching, 2);
  assert.equal(organized.items[0].id, first.id);
  assert.equal(organized.items[0].pinned, true);
  assert.deepEqual(organized.items[0].tags, ["故事", "阅读"]);
  assert.equal((await manage("rename", [ref(first.id, 3)], { title: "新名字" })).status, 200);
  const copy = await manage("copy", [ref(first.id, 4)]);
  assert.equal(copy.status, 200);
  const duplicate = listDrafts().find((x) => x.id === (getDb().prepare(
    "SELECT id FROM drafts WHERE title = ?").get("新名字（副本）")?.id));
  assert.ok(duplicate);
  assert.equal(duplicate.sourceRef, null);
  assert.equal(duplicate.activeMode, "html");
  assert.equal(duplicate.htmlRefined, first.htmlRefined);
  assert.equal((await manage("trash", [ref(first.id, 4), ref(second.id, 2)])).status, 200);
  assert.equal(listDrafts().some((d) => d.id === first.id), false);
  const trash = await search({ trash: true });
  assert.ok(trash.items.some((x: { id: string }) => x.id === first.id));
  assert.equal((await manage("restore", [ref(first.id, 5)])).status, 200);
  assert.equal(listDrafts().find((x) => x.id === first.id)?.revision, 6);
  assert.equal((await manage("trash", [ref(first.id, 4)])).status, 409);
});

test("任意账号存在未核对的发送时整批拒绝回收，人工核对后才允许", async () => {
  const a = createDraft({ title: "在途稿" });
  const b = createDraft({ title: "同行稿" });
  const db = getDb();
  db.prepare(`INSERT INTO publish_operations
    (operation_id, draft_id, draft_revision, account_id, snapshot_json, status, created_at, updated_at)
    VALUES ('op_inflight', ?, 1, 'other_account', '{}', 'pending_verification', 'today', 'today')`).run(a.id);
  const body = { action: "manage", operation: "trash", items: [b, a].map(({ id, revision }) => ({ id, revision })) };
  assert.equal((await post(body)).status, 409);
  assert.ok(listDrafts().some((d) => d.id === b.id));
  db.exec("UPDATE publish_operations SET reconciliation_action = 'acknowledged_risk_allow_new' WHERE operation_id='op_inflight'");
  assert.equal((await post(body)).status, 200);
});

test("已人工关联草稿仍需补回写时，不得隐藏任务或回收原稿", async () => {
  const draft = createDraft({ title: "人工关联后待补回写" });
  const db = getDb();
  const key = "op_linked_writeback";
  const account = "synthetic_linked";
  db.prepare(`INSERT INTO publish_operations
    (operation_id, draft_id, draft_revision, account_id, snapshot_json, status, created_at, updated_at,
      reconciliation_action, wechat_draft_id, writeback_status)
    VALUES (?, ?, 1, ?, '{}', 'pending_verification', 'today', 'today', 'linked_verified_draft', 'synthetic-media', 'pending')`)
    .run(key, draft.id, account);
  const trash = () => post({ action: "manage", operation: "trash", items: [{ id: draft.id, revision: 1 }] });
  for (const status of ["pending", "failed", "ambiguous"]) {
    db.prepare("UPDATE publish_operations SET writeback_status=? WHERE operation_id=?").run(status, key);
    const activity = publishActivity(1, account, true);
    assert.equal(activity.total, 1);
    assert.doesNotMatch(JSON.stringify(activity), /synthetic-media/);
    assert.equal((await trash()).status, 409);
  }
  db.prepare("UPDATE publish_operations SET writeback_status='succeeded' WHERE operation_id=?").run(key);
  assert.equal(publishActivity(1, account, true).total, 0);
  assert.equal((await trash()).status, 200);
});
