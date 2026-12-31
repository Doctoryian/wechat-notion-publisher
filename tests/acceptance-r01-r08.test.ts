import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

// Set strict test isolation BEFORE importing app modules
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-isolated-"));
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = tempDataDir;
process.env.APP_ALLOWED_MOCK_ORIGINS = "";
// Synthetic marker simulating Next.js loading root .env (R04)
process.env.WECHAT_APPID = "wx_SYNTHETIC_ENV_LEAK_MARKER";
process.env.WECHAT_APPSECRET = "SYNTHETIC_SECRET_MARKER";

import { saveImageBufferAsAsset } from "../src/lib/assets";
import {
  closeDbForTest,
  createDraft,
  getDb,
  getDraft,
  getPublishOperation,
  listWechatAccounts,
  updateDraftWithRevision,
  upsertNotionSource,
  upsertWechatAccount,
} from "../src/lib/db";
import {
  getDataDir,
  getEnvFallbackWechatCredentials,
  guardedFetch,
  IsolatedNetworkBlockedError,
} from "../src/lib/env-isolation";
import {
  convertNotionBlocksToMarkdown,
  type NotionBlock,
  type NotionBlocksClient,
} from "../src/lib/notion";
import {
  executePublishOperation,
  preparePublishOperation,
  reconcilePendingOperation,
  runWritebackForOperation,
} from "../src/lib/publisher";
import {
  buildManualCopyRichText,
  renderMarkdownToWechatHtml,
} from "../src/lib/renderer";
import { clearIsolatedSecretsForTest } from "../src/lib/secret-store";
import {
  assertSafeRemoteUrl,
  redactSecrets,
  sanitizeWechatHtml,
} from "../src/lib/security";
import { BUILTIN_THEMES } from "../src/lib/themes-builtin";
import {
  addWechatDraftOnce,
  clearWechatTokenCache,
  listWechatDrafts,
} from "../src/lib/wechat";

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d646420000000049454e44ae426082",
  "hex"
);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

after(() => {
  closeDbForTest();
  clearIsolatedSecretsForTest();
  clearWechatTokenCache();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("R04: 测试隔离与未授权外连阻断", () => {
  it("忽略环境变量中的合成 .env 标记，阻止指向真实 data 目录，并阻断未声明外连", async () => {
    assert.equal(getEnvFallbackWechatCredentials(), null);
    const accounts = listWechatAccounts();
    assert.equal(
      accounts.some((a) => a.appId.includes("SYNTHETIC_ENV_LEAK_MARKER")),
      false
    );

    // Block unmocked outbound fetch
    await assert.rejects(
      () => guardedFetch("https://api.weixin.qq.com/cgi-bin/stable_token"),
      (err: unknown) => err instanceof IsolatedNetworkBlockedError
    );

    // Block pointing APP_DATA_DIR to real workspace data/
    const prevDir = process.env.APP_DATA_DIR;
    try {
      process.env.APP_DATA_DIR = path.resolve(process.cwd(), "data");
      assert.throws(() => getDataDir(), /must not point to the real workspace/);
    } finally {
      process.env.APP_DATA_DIR = prevDir;
    }
  });
});

describe("R01: 图片硬门槛（任意必需图片失败时 draft/add 调用 0 次）", () => {
  let accountId: string;
  let coverId: string;
  let inlineAssetId: string;

  before(() => {
    const acc = upsertWechatAccount({
      name: "测试主号A",
      appId: "wx_test_r01_a",
      appSecret: "secret_r01_a",
      isDefault: true,
    });
    accountId = acc.id;
    coverId = saveImageBufferAsAsset({
      buffer: TINY_PNG,
      sourceType: "local_upload",
    }).id;
    inlineAssetId = saveImageBufferAsAsset({
      buffer: TINY_PNG,
      sourceType: "local_upload",
    }).id;
  });

  it("Markdown / HTML / Notion 来源中任一正文图上传失败时，draft/add 调用 0 次且保留已确认封面素材", async () => {
    for (const mode of ["markdown", "html"] as const) {
      let draftAddCalls = 0;
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/cgi-bin/stable_token")) {
          return jsonResponse({ access_token: "tok_r01", expires_in: 7200 });
        }
        if (url.includes("/cgi-bin/material/add_material")) {
          return jsonResponse({ media_id: "thumb_ok_001" });
        }
        if (url.includes("/cgi-bin/media/uploadimg")) {
          return jsonResponse({ errcode: 40005, errmsg: "invalid file type" });
        }
        if (url.includes("/cgi-bin/draft/add")) {
          draftAddCalls += 1;
          return jsonResponse({ media_id: "SHOULD_NOT_HAPPEN" });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const draft = createDraft({
        sourceType: mode === "markdown" ? "local" : "notion_page",
        title: `R01 测试-${mode}`,
        coverAssetId: coverId,
        markdown: `# 标题\n\n![图](asset://${inlineAssetId})`,
        htmlRefined:
          mode === "html"
            ? `<section><p>正文</p><img src="asset://${inlineAssetId}" /></section>`
            : null,
        activeMode: mode,
      });

      const prep = await preparePublishOperation({
        draftId: draft.id,
        expectedRevision: draft.revision,
        accountId,
      });
      const res = await executePublishOperation(
        { operationId: prep.operation.operationId },
        { wechatOptions: { customFetch: mockFetch } }
      );

      assert.equal(draftAddCalls, 0, "draft/add MUST be called 0 times");
      assert.equal(res.operation.status, "asset_failed");
      assert.equal(res.operation.wechatDraftId, null);
      assert.equal(res.operation.writebackStatus, "not_applicable");
      // Cover upload was confirmed and recorded
      assert.equal(
        res.operation.assetResults.some(
          (r) => r.role === "cover" && r.status === "confirmed" && r.thumbMediaId === "thumb_ok_001"
        ),
        true
      );
    }
  });

  it("封面上传未返回有效 media_id 时，draft/add 调用 0 次", async () => {
    let draftAddCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cgi-bin/stable_token")) {
        return jsonResponse({ access_token: "tok_r01_cov", expires_in: 7200 });
      }
      if (url.includes("/cgi-bin/material/add_material")) {
        return jsonResponse({ url: "http://mmbiz.qpic.cn/no-media-id" });
      }
      if (url.includes("/cgi-bin/draft/add")) {
        draftAddCalls += 1;
        return jsonResponse({ media_id: "SHOULD_NOT_HAPPEN" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const draft = createDraft({
      title: "R01 无效封面",
      coverAssetId: coverId,
      markdown: "纯文字正文",
    });
    const prep = await preparePublishOperation({
      draftId: draft.id,
      expectedRevision: draft.revision,
      accountId,
    });
    const res = await executePublishOperation(
      { operationId: prep.operation.operationId },
      { wechatOptions: { customFetch: mockFetch } }
    );
    assert.equal(draftAddCalls, 0);
    assert.equal(res.operation.status, "asset_failed");
  });
});

describe("R02: 令牌隔离与有限重试", () => {
  it("不同账号令牌隔离；读请求失效最多补发 1 次；draft/add 永不自动重发并区分拒绝与未知", async () => {
    clearWechatTokenCache();
    const seenTokens: Record<string, string> = {};
    let batchgetCalls = 0;

    const mockReadFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/cgi-bin/stable_token")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { appid: string };
        const tok = `tok_for_${body.appid}_${Date.now()}`;
        seenTokens[body.appid] = tok;
        return jsonResponse({ access_token: tok, expires_in: 7200 });
      }
      if (url.includes("/cgi-bin/draft/batchget")) {
        batchgetCalls += 1;
        // Always return 40001 token invalid to test retry cap
        return jsonResponse({ errcode: 40001, errmsg: "invalid credential" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await assert.rejects(
      () =>
        listWechatDrafts(
          { accountId: "acc1", appId: "wx_acc1", appSecret: "sec1" },
          {},
          { customFetch: mockReadFetch }
        ),
      /40001/
    );
    // Initial call + at most 1 retry = 2 calls total
    assert.equal(batchgetCalls, 2);

    // Account 2 gets its own isolated token
    let acc2TokenUsed = "";
    const mockAcc2Fetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/cgi-bin/stable_token")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { appid: string };
        return jsonResponse({ access_token: `isolated_${body.appid}`, expires_in: 7200 });
      }
      if (url.includes("/cgi-bin/draft/batchget")) {
        acc2TokenUsed = new URL(url).searchParams.get("access_token") ?? "";
        return jsonResponse({ total_count: 0, item_count: 0, item: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    await listWechatDrafts(
      { accountId: "acc2", appId: "wx_acc2", appSecret: "sec2" },
      {},
      { customFetch: mockAcc2Fetch }
    );
    assert.equal(acc2TokenUsed, "isolated_wx_acc2");

    // draft/add: ZERO automatic retries on 40001 -> explicit rejected
    let draftAddCalls = 0;
    const mockRejectFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cgi-bin/stable_token")) {
        return jsonResponse({ access_token: "tok_write", expires_in: 7200 });
      }
      if (url.includes("/cgi-bin/draft/add")) {
        draftAddCalls += 1;
        return jsonResponse({ errcode: 40001, errmsg: "invalid token" });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const rejected = await addWechatDraftOnce(
      { accountId: "acc3", appId: "wx_acc3", appSecret: "sec3" },
      { title: "T", author: "A", digest: "D", content: "<p>C</p>", thumbMediaId: "m1" },
      { customFetch: mockRejectFetch }
    );
    assert.equal(draftAddCalls, 1);
    assert.equal(rejected.kind, "rejected");

    // draft/add: network error -> ambiguous (pending_verification), 0 retries
    let timeoutCalls = 0;
    const mockTimeoutFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cgi-bin/stable_token")) {
        return jsonResponse({ access_token: "tok_timeout", expires_in: 7200 });
      }
      if (url.includes("/cgi-bin/draft/add")) {
        timeoutCalls += 1;
        throw new Error("socket hang up / timeout");
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const ambig = await addWechatDraftOnce(
      { accountId: "acc4", appId: "wx_acc4", appSecret: "sec4" },
      { title: "T", author: "A", digest: "D", content: "<p>C</p>", thumbMediaId: "m1" },
      { customFetch: mockTimeoutFetch }
    );
    assert.equal(timeoutCalls, 1);
    assert.equal(ambig.kind, "ambiguous");
  });
});

describe("R03: 持久化、防并发重复与重启恢复", () => {
  it("落盘失败不发请求；并发双击最多建稿 1 次；发送中崩溃重启后待核对；回写失败仅补回写不重建", async () => {
    const acc = upsertWechatAccount({
      name: "测试号R03",
      appId: "wx_r03",
      appSecret: "sec_r03",
    });
    const ntn = upsertNotionSource({
      name: "测试库R03",
      databaseId: "db_r03",
      dataSourceId: "ds_r03",
      token: "ntn_fake_token_r03",
      fieldMapping: { statusProperty: "Status", statusPropertyType: "status" },
      writebackEnabled: true,
      targetStatusValue: "已入草稿箱",
    });
    const cover = saveImageBufferAsAsset({
      buffer: TINY_PNG,
      sourceType: "local_upload",
    });

    const draft = createDraft({
      sourceType: "notion_db",
      sourceRef: {
        notionSourceId: ntn.id,
        pageId: "11111111-1111-1111-1111-111111111111",
        statusProperty: "Status",
        statusPropertyType: "status",
        statusValueAtImport: "待发布",
        lastEditedTime: "2026-11-26T00:00:00.000Z",
      },
      title: "R03 持久化测试",
      coverAssetId: cover.id,
      markdown: "测试内容",
    });

    // 1. Persist 'sending' fails -> 0 draft/add calls
    let calls1 = 0;
    const okWechatFetch = (counter: () => void, draftIdToReturn: string): typeof fetch =>
      async (input) => {
        const url = String(input);
        if (url.includes("/cgi-bin/stable_token")) {
          return jsonResponse({ access_token: "tok_r03", expires_in: 7200 });
        }
        if (url.includes("/cgi-bin/material/add_material")) {
          return jsonResponse({ media_id: "thumb_r03" });
        }
        if (url.includes("/cgi-bin/draft/add")) {
          counter();
          return jsonResponse({ media_id: draftIdToReturn });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

    let draftAddCount = 0;
    let notionUpdateCalls = 0;
    let shouldFailNotionUpdate = true;
    const mockNotionClient: NotionBlocksClient = {
      async listBlockChildren() {
        return { results: [], has_more: false, next_cursor: null };
      },
      async retrievePage() {
        return {
          id: "11111111-1111-1111-1111-111111111111",
          parent: { data_source_id: "ds_r03" },
          last_edited_time: "2026-11-26T00:00:00.000Z",
          properties: { Status: { type: "status", status: { name: "待发布" } } },
        };
      },
      async retrieveDataSource() {
        return {
          parent: { database_id: "db_r03" },
          properties: { Status: { type: "status", status: { options: [{ name: "已入草稿箱" }] } } },
        };
      },
      async updatePageProperties() {
        notionUpdateCalls += 1;
        if (shouldFailNotionUpdate) {
          throw new Error("notion 502 bad gateway");
        }
        return { ok: true };
      },
    };
    const notionClientFactory = () => mockNotionClient;

    const prep1 = await preparePublishOperation({
      draftId: draft.id,
      expectedRevision: draft.revision,
      accountId: acc.id,
    }, { notionClientFactory });
    const res1 = await executePublishOperation(
      { operationId: prep1.operation.operationId },
      {
        wechatOptions: { customFetch: okWechatFetch(() => { calls1++; }, "draft_never") },
        beforePersistSending: () => {
          throw new Error("disk full simulated");
        },
      }
    );
    assert.equal(calls1, 0);
    assert.equal(res1.operation.status, "asset_failed");

    // 2. Crash after draft/add returns media_id BEFORE persisting media_id -> restart recovers to pending_verification
    const prepCrash = await preparePublishOperation({
      draftId: draft.id,
      expectedRevision: draft.revision,
      accountId: acc.id,
    }, { notionClientFactory });
    let callsCrash = 0;
    await assert.rejects(
      () =>
        executePublishOperation(
          { operationId: prepCrash.operation.operationId },
          {
            wechatOptions: {
              customFetch: okWechatFetch(() => { callsCrash++; }, "draft_lost_before_commit"),
            },
            beforePersistDraftId: () => {
              throw new Error("simulated process crash before media_id commit");
            },
          }
        ),
      /simulated process crash/
    );
    assert.equal(callsCrash, 1);
    assert.equal(getPublishOperation(prepCrash.operation.operationId)?.status, "sending");

    // Simulate process restart -> DB recovery transitions 'sending' -> 'pending_verification'
    closeDbForTest();
    getDb();
    const recovered = getPublishOperation(prepCrash.operation.operationId);
    assert.ok(recovered);
    assert.equal(recovered.status, "pending_verification");
    // Blocks creating new op while pending_verification exists
    await assert.rejects(
      () =>
        preparePublishOperation({
          draftId: draft.id,
          expectedRevision: draft.revision,
          accountId: acc.id,
        }, { notionClientFactory }),
      /待核对/
    );

    // Reconcile pending operation so we can test concurrent submit + writeback retry
    const reconciled = reconcilePendingOperation({
      operationId: recovered.operationId,
      action: "acknowledge_risk_allow_new",
      riskAcknowledged: true,
      note: "测试人工确认允许另建",
    });
    assert.equal(reconciled.status, "pending_verification");
    assert.equal(reconciled.reconciliationAction, "acknowledged_risk_allow_new");

    // 3. Concurrent double-submit + Notion writeback failure -> draft/add called ONCE; retry writeback calls draft/add 0 more times
    const prep2 = await preparePublishOperation({
      draftId: draft.id,
      expectedRevision: draft.revision,
      accountId: acc.id,
    }, { notionClientFactory });
    const [rA, rB] = await Promise.all([
      executePublishOperation(
        { operationId: prep2.operation.operationId },
        {
          wechatOptions: {
            customFetch: okWechatFetch(() => { draftAddCount++; }, "draft_committed_100"),
          },
          notionClientFactory: () => mockNotionClient,
        }
      ),
      executePublishOperation(
        { operationId: prep2.operation.operationId },
        {
          wechatOptions: {
            customFetch: okWechatFetch(() => { draftAddCount++; }, "draft_committed_100"),
          },
          notionClientFactory: () => mockNotionClient,
        }
      ),
    ]);

    assert.equal(draftAddCount, 1, "Concurrent double-submit must call draft/add at most once");
    assert.equal(rA.duplicate !== rB.duplicate, true);
    const opAfterWbFail = getPublishOperation(prep2.operation.operationId);
    assert.ok(opAfterWbFail);
    assert.equal(opAfterWbFail.wechatDraftId, "draft_committed_100");
    assert.equal(opAfterWbFail.status, "writeback_failed");
    assert.equal(opAfterWbFail.writebackStatus, "failed");

    // Retry ONLY writeback -> draft/add MUST NOT be called again
    shouldFailNotionUpdate = false;
    const retried = await runWritebackForOperation(opAfterWbFail, {
      notionClientFactory: () => mockNotionClient,
    });
    assert.equal(draftAddCount, 1, "Writeback retry must NOT re-call draft/add");
    assert.equal(notionUpdateCalls, 2);
    assert.equal(retried.status, "completed");
    assert.equal(retried.writebackStatus, "succeeded");
  });
});

describe("R05: 修订号乐观并发冲突", () => {
  it("两标签页从同一版本保存时，旧版本不覆盖新版本且返回最新稿", () => {
    const draft = createDraft({ title: "初始标题", markdown: "v1" });
    assert.equal(draft.revision, 1);

    const tabA = updateDraftWithRevision(draft.id, 1, {
      title: "标签页A的新标题",
      markdown: "v2 from A",
    });
    assert.equal(tabA.ok, true);
    if (tabA.ok) assert.equal(tabA.draft.revision, 2);

    const tabB = updateDraftWithRevision(draft.id, 1, {
      title: "标签页B的过期保存",
      markdown: "stale from B",
    });
    assert.equal(tabB.ok, false);
    if (!tabB.ok && "conflict" in tabB) {
      assert.equal(tabB.conflict, true);
      assert.equal(tabB.latest.revision, 2);
      assert.equal(tabB.latest.title, "标签页A的新标题");
    }

    // DB remains at Tab A's v2
    const persisted = getDraft(draft.id);
    assert.ok(persisted);
    assert.equal(persisted.revision, 2);
    assert.equal(persisted.title, "标签页A的新标题");
  });
});

describe("R06: 富文本复制（手工补图，零网络副作用）", () => {
  it("备用纯文字将 Markdown 标题和相邻段落分开，不把行末空格当分隔符", () => {
    const { html } = renderMarkdownToWechatHtml({
      markdown: "## 过渡段\r\n\r\n从青山写到河流。  \r\n\r\n测试结束。",
      themeId: "wechat-green",
    });
    const copy = buildManualCopyRichText({ sanitizedHtml: html, hasCover: false });
    assert.equal(copy.plainText, "过渡段\n\n从青山写到河流。\n\n测试结束。");
    assert.equal(copy.html, html);
  });

  it("精修 HTML 按块分段，保留显式换行、行内空格与实体，不叠加容器空行", () => {
    const html = "<section><h3>河岸</h3><p>清<strong>晨</strong> <em>A &amp; B</em>，" +
      '<a href="https://example.com/">沿河走</a><br>遇见桥。<br><br>停一停。</p></section>' +
      "<hr><blockquote><p>引文一</p><p>引文二</p></blockquote><section>尾声</section>";
    const copy = buildManualCopyRichText({ sanitizedHtml: html, hasCover: false });
    assert.equal(copy.plainText, "河岸\n\n清晨 A & B，沿河走\n遇见桥。\n\n停一停。\n\n引文一\n\n引文二\n\n尾声");
    assert.equal(copy.html, html);
  });

  it("保留中文全角缩进和不换行空格，空白段不重复叠加行距", () => {
    const html = "<p>序</p><p><br></p><p>\u3000\u3000正文</p><p>&nbsp;&nbsp;题记</p>" +
      '<section>上<span style="display:block">中</span>下</section>';
    const copy = buildManualCopyRichText({ sanitizedHtml: html, hasCover: false });
    assert.equal(copy.plainText, "序\n\n\u3000\u3000正文\n\n\u00a0\u00a0题记\n\n上\n\n中\n\n下");
  });

  it("列表各项及表格各行单独换行，空单元格不导致后续列左移", () => {
    const html = "<p>计划</p><ol><li>出发<ul><li>向北</li></ul></li><li><p>返程</p></li></ol>" +
      "<table><thead><tr><th>地点</th><th>时间</th><th>天气</th></tr></thead>" +
      "<tbody><tr><td><p>桥</p></td><td></td><td>晴</td></tr><tr><td>山</td><td><p>晚</p></td><td>雨</td></tr></tbody></table><p>结束</p>";
    const copy = buildManualCopyRichText({ sanitizedHtml: html, hasCover: false });
    assert.equal(copy.plainText, "计划\n\n出发\n向北\n返程\n\n地点\t时间\t天气\n桥\t\t晴\n山\t晚\t雨\n\n结束");
  });

  it("不把代码当普通段落压缩，保留缩进、连续空行及字面标签", () => {
    const html = "<pre>  首行\n    次行</pre><p>行内 <code>x  y</code> 示例</p>" +
      "<section><code>  <span>const</span> x = 1;\n\n\n    &lt;br&gt;</code></section>";
    const copy = buildManualCopyRichText({ sanitizedHtml: html, hasCover: false });
    assert.equal(copy.plainText, "  首行\n    次行\n\n行内 x  y 示例\n\n  const x = 1;\n\n\n    <br>");
  });

  it("含本地、临时签名、外链图片和封面时替换为补图提示，不含图片引用且零下载/写入", () => {
    const rendered = renderMarkdownToWechatHtml({
      markdown: [
        "# 标题",
        "![本地图](asset://asset_123)",
        "![临时图](https://prod-files-secure.s3.us-west-2.amazonaws.com/a/b.png?X-Amz-Signature=secret)",
        "![外链图](https://example.com/c.png)",
      ].join("\n\n"),
      themeId: "wechat-green",
    });

    const copy = buildManualCopyRichText({
      sanitizedHtml: rendered.html,
      hasCover: true,
    });

    assert.equal(copy.missingImageCount, 3);
    assert.equal(copy.hasCoverReminder, true);
    assert.equal(copy.html.includes("<img"), false);
    assert.equal(copy.html.includes("asset://"), false);
    assert.equal(copy.html.includes("X-Amz-Signature"), false);
    assert.equal(copy.html.includes("【请在此处手动补图 #1（本地图）】"), true);
    assert.equal(copy.html.includes("【请在此处手动补图 #3（外链图）】"), true);
    assert.equal(copy.plainText, [
      "标题", "【请在此处手动补图 #1（本地图）】", "【请在此处手动补图 #2（临时图）】", "【请在此处手动补图 #3（外链图）】",
    ].join("\n\n"));
  });

  it("段落内图片使用合法的块级 span 补图提示，不生成嵌套段落", () => {
    const copy = buildManualCopyRichText({
      sanitizedHtml: '<p>图片前<img src="asset://inline" alt="行内图">图片后</p>',
      hasCover: false,
    });
    assert.equal(copy.html.includes("<p><p"), false);
    assert.match(copy.html, /<span[^>]*display:block[^>]*>【请在此处手动补图 #1（行内图）】<\/span>/);
    assert.equal(copy.plainText, "图片前\n\n【请在此处手动补图 #1（行内图）】\n\n图片后");
  });
});

describe("R07: 重推另建草稿语义与旧操作 ID 防重放", () => {
  it("修改已推稿件后需显式确认另建才生成新草稿 ID；提交旧操作 ID 返回原记录且不新建", async () => {
    const acc = upsertWechatAccount({
      name: "测试号R07",
      appId: "wx_r07",
      appSecret: "sec_r07",
    });
    const cover = saveImageBufferAsAsset({
      buffer: TINY_PNG,
      sourceType: "local_upload",
    });
    const draft = createDraft({
      title: "R07 原稿",
      coverAssetId: cover.id,
      markdown: "第一版内容",
    });

    let seq = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cgi-bin/stable_token")) {
        return jsonResponse({ access_token: "tok_r07", expires_in: 7200 });
      }
      if (url.includes("/cgi-bin/material/add_material")) {
        return jsonResponse({ media_id: "thumb_r07" });
      }
      if (url.includes("/cgi-bin/draft/add")) {
        seq += 1;
        return jsonResponse({ media_id: `wx_draft_seq_${seq}` });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const prep1 = await preparePublishOperation({
      draftId: draft.id,
      expectedRevision: 1,
      accountId: acc.id,
    });
    assert.equal(prep1.requiresRepublishConfirm, false);
    const exec1 = await executePublishOperation(
      { operationId: prep1.operation.operationId },
      { wechatOptions: { customFetch: mockFetch } }
    );
    assert.equal(exec1.operation.wechatDraftId, "wx_draft_seq_1");

    // Re-submit old operation_id -> returns original record, NO new draft
    const replayOld = await executePublishOperation(
      { operationId: prep1.operation.operationId },
      { wechatOptions: { customFetch: mockFetch } }
    );
    assert.equal(replayOld.duplicate, true);
    assert.equal(replayOld.operation.wechatDraftId, "wx_draft_seq_1");
    assert.equal(seq, 1);

    // Edit draft to v2 and re-prepare -> requires explicit "另建草稿" confirmation
    const updated = updateDraftWithRevision(draft.id, 1, { markdown: "第二版内容" });
    assert.equal(updated.ok, true);
    const prep2 = await preparePublishOperation({
      draftId: draft.id,
      expectedRevision: 2,
      accountId: acc.id,
    });
    assert.equal(prep2.requiresRepublishConfirm, true);
    assert.deepEqual(prep2.priorDraftIds, ["wx_draft_seq_1"]);

    // Without confirmCreateNewDraft -> rejected before draft/add
    await assert.rejects(
      () =>
        executePublishOperation(
          { operationId: prep2.operation.operationId, confirmCreateNewDraft: false },
          { wechatOptions: { customFetch: mockFetch } }
        ),
      /另建草稿/
    );
    assert.equal(seq, 1);

    // With confirmCreateNewDraft: true -> creates NEW draft ID
    const exec2 = await executePublishOperation(
      { operationId: prep2.operation.operationId, confirmCreateNewDraft: true },
      { wechatOptions: { customFetch: mockFetch } }
    );
    assert.equal(exec2.operation.wechatDraftId, "wx_draft_seq_2");
    assert.equal(seq, 2);
  });
});

describe("R08: Notion Blocks 唯一主转换路径（多页、嵌套、Callout、Toggle、分栏、表格、图片、未知块）", () => {
  it("完整保留顺序、层级、分栏降级警告、未知块位置与第二页图片，不泄露 Notion 专有标签", async () => {
    const childrenMap: Record<
      string,
      Array<{ results: NotionBlock[]; has_more: boolean; next_cursor: string | null }>
    > = {
      root_page: [
        {
          results: [
            { id: "b1", type: "heading_1", heading_1: { rich_text: [{ plain_text: "主标题" }] } },
            {
              id: "b2",
              type: "bulleted_list_item",
              has_children: true,
              bulleted_list_item: { rich_text: [{ plain_text: "父项" }] },
            },
            {
              id: "b3",
              type: "callout",
              has_children: true,
              callout: { rich_text: [{ plain_text: "提示卡片标题" }] },
            },
            {
              id: "b4",
              type: "toggle",
              has_children: true,
              toggle: { rich_text: [{ plain_text: "折叠标题" }] },
            },
          ],
          has_more: true,
          next_cursor: "cursor_page_2",
        },
        {
          results: [
            { id: "b5", type: "column_list", has_children: true, column_list: {} },
            { id: "b6", type: "table", has_children: true, table: { table_width: 2 } },
            {
              id: "b7",
              type: "image",
              image: {
                type: "file",
                file: { url: "https://example.com/page2-img.png" },
                caption: [{ plain_text: "分页后图片" }],
              },
            },
            { id: "b8", type: "synced_block_unknown", synced_block_unknown: {} },
          ],
          has_more: false,
          next_cursor: null,
        },
      ],
      b2: [
        {
          results: [
            {
              id: "b2_1",
              type: "bulleted_list_item",
              bulleted_list_item: { rich_text: [{ plain_text: "嵌套子项" }] },
            },
          ],
          has_more: false,
          next_cursor: null,
        },
      ],
      b3: [
        {
          results: [
            { id: "b3_1", type: "paragraph", paragraph: { rich_text: [{ plain_text: "卡片子段落" }] } },
          ],
          has_more: false,
          next_cursor: null,
        },
      ],
      b4: [
        {
          results: [
            { id: "b4_1", type: "paragraph", paragraph: { rich_text: [{ plain_text: "折叠展开内容" }] } },
          ],
          has_more: false,
          next_cursor: null,
        },
      ],
      b5: [
        {
          results: [
            { id: "col1", type: "column", has_children: true, column: {} },
            { id: "col2", type: "column", has_children: true, column: {} },
          ],
          has_more: false,
          next_cursor: null,
        },
      ],
      col1: [
        {
          results: [{ id: "c1p", type: "paragraph", paragraph: { rich_text: [{ plain_text: "左栏内容" }] } }],
          has_more: false,
          next_cursor: null,
        },
      ],
      col2: [
        {
          results: [{ id: "c2p", type: "paragraph", paragraph: { rich_text: [{ plain_text: "右栏内容" }] } }],
          has_more: false,
          next_cursor: null,
        },
      ],
      b6: [
        {
          results: [
            {
              id: "tr1",
              type: "table_row",
              table_row: { cells: [[{ plain_text: "字段" }], [{ plain_text: "说明" }]] },
            },
            {
              id: "tr2",
              type: "table_row",
              table_row: { cells: [[{ plain_text: "A" }], [{ plain_text: "值A" }]] },
            },
          ],
          has_more: false,
          next_cursor: null,
        },
      ],
    };

    const mockNotion: NotionBlocksClient = {
      async listBlockChildren(blockId, startCursor) {
        const pages = childrenMap[blockId] ?? [{ results: [], has_more: false, next_cursor: null }];
        if (!startCursor) return pages[0];
        return pages[1] ?? { results: [], has_more: false, next_cursor: null };
      },
      async retrievePage() {
        return {};
      },
    };

    const res = await convertNotionBlocksToMarkdown({
      client: mockNotion,
      rootBlockId: "root_page",
      imageFetcher: async (_url, blockId) => `asset://cached_${blockId}`,
    });

    assert.equal(res.paginationComplete, true);
    assert.ok(res.markdown.includes("# 主标题"));
    assert.ok(res.markdown.includes("- 父项\n  - 嵌套子项"));
    assert.ok(res.markdown.includes("> 提示卡片标题\n> 卡片子段落"));
    assert.ok(res.markdown.includes("**折叠标题**\n\n折叠展开内容"));
    assert.ok(res.markdown.indexOf("左栏内容") < res.markdown.indexOf("右栏内容"));
    assert.ok(res.markdown.includes("| 字段 | 说明 |"));
    assert.ok(res.markdown.includes("| A | 值A |"));
    assert.ok(res.markdown.includes("![分页后图片](asset://cached_b7)"));
    assert.equal(res.markdown.includes("<callout"), false);

    assert.ok(res.warnings.some((w) => w.code === "COLUMN_DEGRADED"));
    assert.ok(
      res.warnings.some(
        (w) => w.code === "UNSUPPORTED_BLOCK" && w.message.includes("synced_block_unknown")
      )
    );
  });
});

describe("安全与 6 套主题验证", () => {
  it("6 套内置主题均正确渲染内联样式；XSS 脚本被清除；SSRF 私有地址被拒绝；密钥日志脱敏", async () => {
    for (const theme of BUILTIN_THEMES) {
      const rendered = renderMarkdownToWechatHtml({
        markdown: "# 标题\n\n正文段落",
        themeId: theme.id,
        primaryColor: "#123456",
        fontSize: 16,
      });
      assert.ok(rendered.html.includes("style="), `Theme ${theme.id} should inline styles`);
    }

    const dirty = `<p onclick="alert(1)">安全</p><script>alert(2)</script><iframe src="https://evil.com"></iframe><a href="javascript:alert(3)">点我</a>`;
    const clean = sanitizeWechatHtml(dirty);
    assert.equal(clean.includes("<script"), false);
    assert.equal(clean.includes("<iframe"), false);
    assert.equal(clean.includes("onclick"), false);
    assert.equal(clean.includes("javascript:"), false);

    await assert.rejects(() => assertSafeRemoteUrl("http://127.0.0.1:3000/a.png"));
    await assert.rejects(() => assertSafeRemoteUrl("http://169.254.169.254/latest/meta-data/"));
    await assert.rejects(() => assertSafeRemoteUrl("http://192.168.1.10/pic.png"));
    await assert.rejects(() => assertSafeRemoteUrl("file:///C:/Windows/win.ini"));

    const redacted = redactSecrets(
      "url?access_token=abc123&X-Amz-Signature=sig999 Bearer tok_xyz ntn_secret_123 sk-1234567890abcdef"
    );
    assert.equal(redacted.includes("abc123"), false);
    assert.equal(redacted.includes("sig999"), false);
    assert.equal(redacted.includes("ntn_secret_123"), false);
    assert.equal(redacted.includes("sk-1234567890abcdef"), false);
  });
});
