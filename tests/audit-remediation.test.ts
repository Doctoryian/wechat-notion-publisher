import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { load } from "cheerio";
import { NextRequest } from "next/server";
import { POST as renderPost } from "../src/app/api/render/route";
import { POST as applyPost } from "../src/app/api/ai/apply/route";
import { POST as settingsPost } from "../src/app/api/settings/route";
import { runAiTask } from "../src/lib/ai-router";
import { saveImageBufferAsAsset } from "../src/lib/assets";
import { closeDbForTest, createDraft, createPublishOperation, getDraft, getPublishOperation, listAiProviders, upsertAiProvider, upsertWechatAccount } from "../src/lib/db";
import { executePublishOperation, preparePublishOperation } from "../src/lib/publisher";
import { convertNotionBlocksToMarkdown, type NotionBlock } from "../src/lib/notion";
import { renderMarkdownToWechatHtml } from "../src/lib/renderer";
import { getOrCreateCsrfToken, sanitizeWechatHtml } from "../src/lib/security";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-remediation-test-"));
const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d646420000000049454e44ae426082", "hex");
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = dataDir;
process.env.APP_ALLOWED_MOCK_ORIGINS = "";
after(() => closeDbForTest());

function request(route: string, body: unknown) {
  return new NextRequest(`http://127.0.0.1${route}`, {
    method: "POST",
    headers: {
      host: "127.0.0.1",
      origin: "http://127.0.0.1",
      "content-type": "application/json",
      "x-workbench-csrf": getOrCreateCsrfToken(),
    },
    body: JSON.stringify(body),
  });
}

test("A02 运行时按任务角色阻止文本与生图错配，0 请求；旧空配置显式可用", async () => {
  const draft = createDraft({ title: "AI 角色夹具", markdown: "已保存的可润色正文。" });
  const makeProvider = (taskRoles: string[]) => upsertAiProvider({
    name: "隔离测试模型",
    kind: "openai_compatible",
    baseUrl: "http://127.0.0.1:49990/v1",
    apiKey: "synthetic-local-fixture",
    modelId: "fixture",
    taskRoles,
  });
  const textModel = makeProvider(["润色"]);
  const imageModel = makeProvider(["生图"]);
  const legacy = makeProvider([]);
  let calls = 0;
  const customFetch: typeof fetch = async () => {
    calls++;
    return Response.json({ choices: [{ message: { content: "模拟润色。" } }] });
  };
  const base = { draftId: draft.id, expectedRevision: draft.revision };
  await assert.rejects(runAiTask({
    ...base, providerId: imageModel.id, taskType: "polish",
  }, { customFetch }), /任务/);
  await assert.rejects(runAiTask({
    ...base, providerId: textModel.id, taskType: "generate_cover",
  }, { customFetch }), /任务/);
  assert.equal(calls, 0);
  const result = await runAiTask({
    ...base, providerId: legacy.id, taskType: "polish",
  }, { customFetch });
  assert.equal(result.polishedMarkdown, "模拟润色。");
  assert.equal(calls, 1);
  const refined = createDraft({ title: "已有精修", activeMode: "html", htmlRefined: "<p>当前 HTML</p>", markdown: "旧 Markdown。" });
  await assert.rejects(runAiTask({
    draftId: refined.id, expectedRevision: refined.revision, providerId: textModel.id, taskType: "polish",
  }, { customFetch }), /仅用于 Markdown/);
  assert.equal(calls, 1);
});

test("A02 设置拒绝未分配或错组的新配置，接受历史任务标识", async () => {
  const base = {
    action: "upsert_ai_provider", name: "设置夹具", kind: "openai_compatible",
    baseUrl: "http://127.0.0.1:49990/v1", modelId: "fixture", apiKey: "synthetic-local-fixture",
  };
  const count = listAiProviders().length;
  const empty = await settingsPost(request("/api/settings", { ...base, taskRoles: [] }));
  assert.equal(empty.status, 400);
  const mismatch = await settingsPost(request("/api/settings", {
    ...base, baseUrl: "https://api.deepseek.com/v1", modelId: "deepseek-flash", taskRoles: ["生图"],
  }));
  assert.equal(mismatch.status, 400);
  assert.equal(listAiProviders().length, count);
  const compatible = await settingsPost(request("/api/settings", {
    ...base, taskRoles: ["polish", "layout_html"],
  }));
  assert.equal(compatible.status, 200);
  assert.equal(listAiProviders().length, count + 1);
});

test("A03 净化保留内联可见空白和代码，仍压缩块间换行", () => {
  for (const eol of ["\n", "\r\n"]) {
    const html = sanitizeWechatHtml(`<p><strong>hello</strong>${eol}<em>world</em><span>!</span></p>${eol}<pre><code>a  b${eol} c</code></pre>`);
    const $ = load(html, undefined, false);
    assert.equal($("p").text(), "hello world!");
    assert.equal($("code").text().replace(/\r\n/g, "\n"), "a  b\n c");
    assert.match(html, /<\/p><section style="white-space:pre-wrap/);
    const explicit = sanitizeWechatHtml(`<p style="white-space:pre-wrap"><span>a</span>${eol}  <span>b</span></p>`);
    assert.equal(load(explicit, undefined, false)("p").text().replace(/\r\n/g, "\n"), "a\n  b");
  }
});

test("A04 空 HTML 复制不会误带旧 Markdown；未生成版本和非空稿保持可复制", async () => {
  const base = { action: "copy_richtext", mode: "html", markdown: "旧正文夹具" };
  const empty = await renderPost(request("/api/render", { ...base, htmlRefined: "" }));
  assert.equal(empty.status, 400);
  assert.doesNotMatch(await empty.text(), /旧正文夹具/);
  const missing = await renderPost(request("/api/render", { ...base, htmlRefined: null }));
  assert.equal(missing.status, 200);
  assert.match((await missing.json()).plainText, /旧正文夹具/);
  const refined = await renderPost(request("/api/render", { ...base, htmlRefined: "<p>新正文</p>" }));
  assert.equal(refined.status, 200);
  assert.equal((await refined.json()).plainText.trim(), "新正文");
});

test("A08 空正文准备及执行被拦截，合法纯图正文保留", async () => {
  const account = upsertWechatAccount({
    name: "隔离账号", appId: "wxAUDITLOCAL000000", appSecret: "synthetic-local-fixture",
  });
  const cover = saveImageBufferAsAsset({ buffer: png, sourceType: "local_upload" });
  for (const body of [
    { activeMode: "markdown" as const, markdown: " \n \n " },
    { activeMode: "html" as const, htmlRefined: "<p>&nbsp;<br/></p>" },
  ]) {
    const draft = createDraft({ ...body, title: "空稿夹具", coverAssetId: cover.id });
    const prep = await preparePublishOperation({ draftId: draft.id, accountId: account.id, expectedRevision: draft.revision });
    assert.match(prep.validationErrors.join(" "), /正文.*空/);
    let remoteCalls = 0;
    await assert.rejects(executePublishOperation({ operationId: prep.operation.operationId }, {
      wechatOptions: { customFetch: async () => {
        remoteCalls++;
        throw new Error("空稿不应外呼");
      } },
      notionClientFactory: () => {
        remoteCalls++;
        throw new Error("空稿不应回写");
      },
    }), /正文.*空/);
    assert.equal(remoteCalls, 0);
  }
  const photo = createDraft({ title: "纯图夹具", markdown: `![图片](asset://${cover.id})`, coverAssetId: cover.id });
  const prep = await preparePublishOperation({ draftId: photo.id, accountId: account.id, expectedRevision: photo.revision });
  assert.deepEqual(prep.validationErrors, []);
  const earlierRender = createPublishOperation({
    draftId: photo.id, accountId: account.id, draftRevision: photo.revision,
    snapshot: { ...prep.operation.snapshot, sanitizedHtml: "<p>先前的渲染快照，不是当前内容。</p>" },
  });
  let calls = 0;
  await assert.rejects(executePublishOperation({ operationId: earlierRender.operationId }, {
    wechatOptions: { customFetch: async () => {
      calls++;
      throw new Error("失效快照不应外呼");
    } },
  }), /渲染结果已变化.*旧确认已失效/);
  assert.equal(getPublishOperation(earlierRender.operationId)?.status, "pending_confirm");
  assert.equal(calls, 0);
});

test("A09 分页有序父项的子列表与段落不被渲染为并列块", async () => {
  const block = (type: string, id: string, text: string, has_children = false): NotionBlock =>
    ({ id, type, has_children, [type]: { rich_text: [{ plain_text: text }] } });
  const parents = Array.from({ length: 10 }, (_, i) =>
    block("numbered_list_item", `parent-${i + 1}`, `父项 ${i + 1}`, i === 0 || i === 9)
  );
  const subtrees: Record<string, NotionBlock[]> = {
    "parent-1": [block("bulleted_list_item", "child-1", "第一项的子项")],
    "parent-10": [
      block("paragraph", "child-note", "第十项的子段落"),
      block("bulleted_list_item", "child-10", "第十项的子项", true),
    ],
    "child-10": [block("numbered_list_item", "grandchild", "第三层有序子项")],
  };
  const result = await convertNotionBlocksToMarkdown({
    rootBlockId: "root",
    client: {
      async retrievePage() { return {}; },
      async listBlockChildren(id, cursor) {
        if (id === "root" && !cursor) return { results: parents.slice(0, 6), has_more: true, next_cursor: "page2" };
        return { results: id === "root" ? parents.slice(6) : subtrees[id] ?? [], has_more: false, next_cursor: null };
      },
    },
  });
  assert.equal(result.paginationComplete, true);
  const $ = load(renderMarkdownToWechatHtml({ markdown: result.markdown, themeId: "wechat-green" }).html);
  assert.equal($("section > ol > li").length, 10);
  assert.match($("section > ol > li").first().children("ul").text(), /第一项的子项/);
  const tenth = $("section > ol > li").last();
  assert.match(tenth.children("p").text(), /第十项的子段落/);
  assert.match(tenth.find("ul > li > ol").text(), /第三层有序子项/);
});

test("A05 可读源码保持净化产物等价，检查项有原源码坐标", async () => {
  const original = '<section><h2>排版夹具</h2><p><strong>Hello</strong> <span>world</span></p><p class="test" style="float:left;color:rgb(10,20,30)">正文</p><pre><code> a  b\r\n  next</code></pre></section>';
  const formatted = await renderPost(request("/api/render", { action: "format_html_source", html: original }));
  assert.equal(formatted.status, 200);
  const { source } = await formatted.json();
  assert.ok(source.includes("\r\n  <h2>"));
  assert.ok(!source.replaceAll("\r\n", "").includes("\n"));
  assert.ok(source.includes("<code> a  b\r\n  next</code>"));
  assert.equal(sanitizeWechatHtml(source), sanitizeWechatHtml(original));
  const inspected = await renderPost(request("/api/render", { action: "sanitize_html", html: source }));
  const { diagnostics } = await inspected.json();
  const css = diagnostics.find((item: { message: string }) => item.message.includes("float"));
  assert.ok(css && css.line > 1 && css.column === 3);
  assert.match(source.slice(css.from, css.to), /^<p/);
  const generated = await renderPost(request("/api/render", {
    action: "render_markdown", markdown: "## 新稿\n\n正文", formatSource: true,
  }));
  const rendered = await generated.json();
  assert.match(rendered.source, /\n  <h2/);
  assert.equal(sanitizeWechatHtml(rendered.source), rendered.html);
});

test("A06 只应用选中的方案素材，版式和图只提交一个修订；过期 409", async () => {
  const draft = createDraft({ title: "组合候选", markdown: "原 Markdown 保留。" });
  const asset = saveImageBufferAsAsset({ buffer: png, draftId: draft.id, sourceType: "local_upload" });
  const base = {
    draftId: draft.id, baseRevision: draft.revision, taskType: "layout_html", expectedMode: "html",
    suggestedHtml: "<section><h2>新排版</h2><p>正文</p></section>",
  };
  const result = await applyPost(request("/api/ai/apply", {
    ...base, visual: { assetId: asset.id, placement: "body_start" },
  }));
  assert.equal(result.status, 200);
  const saved = getDraft(draft.id);
  assert.ok(saved);
  assert.equal(saved.revision, draft.revision + 1);
  assert.equal(saved.markdown, draft.markdown);
  assert.equal(saved.coverAssetId, null);
  const $ = load(saved.htmlRefined ?? "", undefined, false);
  assert.equal($("img").attr("src"), `asset://${asset.id}`);
  assert.ok((saved.htmlRefined ?? "").indexOf("asset://") < (saved.htmlRefined ?? "").indexOf("新排版"));
  const unconfirmed = await applyPost(request("/api/ai/apply", { ...base, baseRevision: saved.revision }));
  assert.equal(unconfirmed.status, 400);
  assert.equal(getDraft(draft.id)?.htmlRefined, saved.htmlRefined);
  const expired = await applyPost(request("/api/ai/apply", {
    ...base, visual: { assetId: asset.id, placement: "cover" },
  }));
  assert.equal(expired.status, 409);
  assert.equal(getDraft(draft.id)?.coverAssetId, null);
  const another = createDraft({ title: "另一个稿件", markdown: "不可引用外稿素材" });
  const wrongAsset = await applyPost(request("/api/ai/apply", {
    ...base, draftId: another.id, baseRevision: another.revision,
    visual: { assetId: asset.id, placement: "cover" },
  }));
  assert.equal(wrongAsset.status, 400);
  assert.equal(getDraft(another.id)?.revision, another.revision);
});

test("A07 启动自检区分无构建、新构建与可能过期，均不启动应用", async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-launch-test-"));
  const launcher = path.join(fixture, "scripts", "launch.mjs");
  const buildFile = path.join(fixture, ".next", "BUILD_ID");
  const source = path.join(fixture, "src", "page.tsx");
  const nextBin = path.join(fixture, "node_modules", "next", "dist", "bin", "next");
  for (const file of [launcher, source, nextBin, buildFile]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), "scripts", "launch.mjs"), launcher);
  fs.writeFileSync(nextBin, "process.exit(97);");
  fs.writeFileSync(source, "isolated build fixture");
  const port = await new Promise<number>((resolve, reject) => {
    const listener = net.createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      listener.close((error) => {
        if (error || !address || typeof address === "string") reject(error ?? new Error("缺少临时端口"));
        else resolve(address.port);
      });
    });
  });
  const check = () => {
    const result = spawnSync(process.execPath, [launcher, "--check-only"], {
      cwd: fixture, encoding: "utf8", timeout: 10_000,
      env: { ...process.env, PORT: String(port) },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout + result.stderr;
  };
  assert.match(check(), /next dev/);
  fs.writeFileSync(buildFile, "isolated-build-id");
  const now = Date.now() / 1000;
  fs.utimesSync(source, now - 200, now - 200);
  fs.utimesSync(buildFile, now - 100, now - 100);
  const fresh = check();
  assert.match(fresh, /next start/);
  assert.doesNotMatch(fresh, /页面可能仍是旧版本/);
  fs.utimesSync(source, now, now);
  const stale = check();
  assert.match(stale, /页面可能仍是旧版本/);
  assert.match(stale, /next start/);
});
