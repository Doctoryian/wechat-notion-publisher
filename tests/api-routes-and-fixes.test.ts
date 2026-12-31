import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";

// Strict isolated environment BEFORE importing app modules
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-routes-"));
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = tempDataDir;
process.env.APP_ALLOWED_MOCK_ORIGINS = "";
process.env.WECHAT_APPID = "wx_SHOULD_NEVER_LOAD";
process.env.WECHAT_APPSECRET = "secret_SHOULD_NEVER_LOAD";

import { POST as draftPost } from "../src/app/api/drafts/route";
import { PATCH as draftIdPatch } from "../src/app/api/drafts/[id]/route";
import { POST as notionPost } from "../src/app/api/notion/route";
import { GET as publishGet, POST as publishPost } from "../src/app/api/publish/route";
import { POST as renderPost } from "../src/app/api/render/route";
import { GET as sessionGet } from "../src/app/api/session/route";
import { GET as settingsGet, POST as settingsPost } from "../src/app/api/settings/route";
import { GET as wechatDraftsGet } from "../src/app/api/wechat/drafts/route";
import { saveImageBufferAsAsset } from "../src/lib/assets";
import {
  beginWechatReadCheck,
  closeDbForTest,
  commitWechatReadCheck,
  createDraft,
  deleteWechatAccount,
  getDb,
  getDraft,
  getPublishOperation,
  getWechatAccountCredentials,
  listWechatAccounts,
  upsertNotionSource,
  upsertWechatAccount,
  upsertWechatAccountWithResult,
} from "../src/lib/db";
import { clearIsolatedSecretsForTest, getSecret, saveSecret } from "../src/lib/secret-store";
import { safeDownloadImage } from "../src/lib/security";
import { clearWechatTokenCache, verifyWechatDraftReadAccess } from "../src/lib/wechat";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d646420000000049454e44ae426082",
  "hex"
);

let csrfToken = "";
let mockServer: http.Server;
let mockOrigin = "";

const mockStats = {
  withNotionCover: false,
  wechatTokenCalls: 0,
  wechatTokenForceRefreshCalls: 0,
  wechatBatchgetCalls: 0,
  wechatCoverUploadCalls: 0,
  wechatInlineUploadCalls: 0,
  wechatDraftAddCalls: 0,
  tokenResponse: null as { status: number; body: string } | null,
  tokenHandler: null as
    | ((body: Record<string, unknown>) => Promise<{ status: number; body: string }>)
    | null,
  draftListResponse: null as { status: number; body: string } | null,
  notionDbRetrievePaths: [] as string[],
  notionDsQueryPaths: [] as string[],
  notionDsQueryBodies: [] as Array<Record<string, unknown>>,
  notionPageReads: 0,
  notionPageUpdateCalls: 0,
  draftAddMode: "ok" as "ok" | "invalid_json" | "null_json" | "gateway_json",
  notionPageHasStatus: true,
  notionHasTargetStatus: true,
  notionUpdateShouldFail: false,
};

function resetMockStats() {
  mockStats.wechatTokenCalls = 0;
  mockStats.wechatTokenForceRefreshCalls = 0;
  mockStats.wechatBatchgetCalls = 0;
  mockStats.wechatCoverUploadCalls = 0;
  mockStats.wechatInlineUploadCalls = 0;
  mockStats.wechatDraftAddCalls = 0;
  mockStats.tokenResponse = null;
  mockStats.tokenHandler = null;
  mockStats.draftListResponse = null;
  mockStats.notionDbRetrievePaths = [];
  mockStats.notionDsQueryPaths = [];
  mockStats.notionDsQueryBodies = [];
  mockStats.notionPageReads = 0;
  mockStats.notionPageUpdateCalls = 0;
  mockStats.draftAddMode = "ok";
  mockStats.notionPageHasStatus = true;
  mockStats.notionHasTargetStatus = true;
  mockStats.notionUpdateShouldFail = false;
}

function makeReq(
  urlPath: string,
  method: "GET" | "POST" | "PATCH",
  body?: unknown,
  withCsrf = true
): NextRequest {
  const headers: Record<string, string> = {
    host: "127.0.0.1:3000",
    origin: "http://127.0.0.1:3000",
  };
  if (withCsrf && method !== "GET") {
    headers["x-workbench-csrf"] = csrfToken;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return new NextRequest(`http://127.0.0.1:3000${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

before(async () => {
  const sessRes = await sessionGet(makeReq("/api/session", "GET", undefined, false));
  const sessJson = (await sessRes.json()) as { csrfToken: string };
  csrfToken = sessJson.csrfToken;

  mockServer = http.createServer((req, res) => {
    const url = req.url ?? "";
    const method = req.method ?? "GET";

    // Drain request body
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      res.setHeader("Content-Type", "application/json");
      const rawBodyStr = Buffer.concat(chunks).toString("utf8");

      if (url.startsWith("/cgi-bin/stable_token")) {
        mockStats.wechatTokenCalls += 1;
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = JSON.parse(rawBodyStr || "{}") as Record<string, unknown>;
        } catch {
          parsedBody = {};
        }
        if (parsedBody.force_refresh === true) {
          mockStats.wechatTokenForceRefreshCalls += 1;
        }
        if (mockStats.tokenHandler) {
          const out = await mockStats.tokenHandler(parsedBody);
          res.statusCode = out.status;
          res.end(out.body);
          return;
        }
        if (mockStats.tokenResponse) {
          res.statusCode = mockStats.tokenResponse.status;
          res.end(mockStats.tokenResponse.body);
          return;
        }
        res.end(JSON.stringify({ access_token: "mock_tok", expires_in: 7200 }));
        return;
      }
      if (url.startsWith("/cgi-bin/material/add_material")) {
        mockStats.wechatCoverUploadCalls += 1;
        res.end(JSON.stringify({ media_id: "mock_thumb_001" }));
        return;
      }
      if (url.startsWith("/cgi-bin/media/uploadimg")) {
        mockStats.wechatInlineUploadCalls += 1;
        res.end(JSON.stringify({ url: "https://mmbiz.qpic.cn/mock/inline.png" }));
        return;
      }
      if (url.startsWith("/cgi-bin/draft/batchget")) {
        mockStats.wechatBatchgetCalls += 1;
        if (mockStats.draftListResponse) {
          res.statusCode = mockStats.draftListResponse.status;
          res.end(mockStats.draftListResponse.body);
          return;
        }
        res.end(JSON.stringify({ total_count: 0, item_count: 0, item: [] }));
        return;
      }
      if (url.startsWith("/cgi-bin/draft/add")) {
        mockStats.wechatDraftAddCalls += 1;
        if (mockStats.draftAddMode === "invalid_json") {
          res.statusCode = 502;
          res.end("<html>upstream timeout</html>");
          return;
        }
        if (mockStats.draftAddMode === "null_json") return res.end("null");
        if (mockStats.draftAddMode === "gateway_json") {
          res.statusCode = 502;
          return res.end(JSON.stringify({ errcode: -1, errmsg: "模拟网关错误" }));
        }
        res.end(JSON.stringify({ media_id: `mock_draft_${mockStats.wechatDraftAddCalls}` }));
        return;
      }

      // Mock Notion endpoints
      if (method === "GET" && url.startsWith("/v1/databases/")) {
        mockStats.notionDbRetrievePaths.push(url);
        if (url.includes("db_single")) {
          res.end(
            JSON.stringify({
              object: "database",
              id: "db_single",
              data_sources: [{ id: "ds_resolved_single", name: "主选题数据源" }],
            })
          );
          return;
        }
        if (url.includes("db_multi")) {
          res.end(
            JSON.stringify({
              object: "database",
              id: "db_multi",
              data_sources: [
                { id: "ds_a", name: "数据源A" },
                { id: "ds_b", name: "数据源B" },
              ],
            })
          );
          return;
        }
      }
      if (method === "POST" && url.startsWith("/v1/data_sources/")) {
        mockStats.notionDsQueryPaths.push(url);
        mockStats.notionDsQueryBodies.push(JSON.parse(rawBodyStr || "{}") as Record<string, unknown>);
        res.end(
          JSON.stringify({
            object: "list",
            results: [
              {
                id: "22222222-2222-2222-2222-222222222222",
                url: "https://notion.so/mock-page",
                last_edited_time: "2026-11-26T10:00:00.000Z",
                properties: {
                  Name: { type: "title", title: [{ plain_text: "解析数据源后的文章" }] },
                  Status: { type: "status", status: { name: "待发布" } },
                },
              },
            ],
            has_more: false,
            next_cursor: null,
          })
        );
        return;
      }
      if (method === "GET" && url.startsWith("/v1/data_sources/")) {
        res.end(JSON.stringify({
          object: "data_source", id: "ds_resolved_single", parent: { type: "database_id", database_id: "db_single" },
          properties: { Status: { id: "status_prop", type: "status", status: {
            options: [{ name: mockStats.notionHasTargetStatus ? "已入草稿箱" : "待发布" }],
          } } },
        }));
        return;
      }
      if (method === "GET" && url.startsWith("/v1/blocks/")) {
        res.end(JSON.stringify({
          results: [{ id: "p", type: "paragraph", paragraph: { rich_text: [{ plain_text: "来自 Notion 的最新正文" }] } }],
          has_more: false, next_cursor: null,
        }));
        return;
      }
      if (method === "GET" && url === "/fixture.png") {
        res.setHeader("content-type", "image/png");
        res.end(TINY_PNG);
        return;
      }
      if (method === "GET" && url.startsWith("/v1/pages/")) {
        mockStats.notionPageReads++;
        res.end(
          JSON.stringify({
            cover: mockStats.withNotionCover ? { type: "external", external: { url: mockOrigin + "/fixture.png" } } : null,
            id: "22222222-2222-2222-2222-222222222222",
            last_edited_time: "2026-11-26T10:00:00.000Z",
            parent: { type: "data_source_id", data_source_id: "ds_resolved_single", database_id: "db_single" },
            properties: mockStats.notionPageHasStatus
              ? { Status: { id: "status_prop", type: "status", status: { name: "待发布" } } }
              : {},
          })
        );
        return;
      }
      if (method === "PATCH" && url.startsWith("/v1/pages/")) {
        mockStats.notionPageUpdateCalls += 1;
        if (mockStats.notionUpdateShouldFail) {
          res.statusCode = 502;
          res.end(JSON.stringify({ object: "error", status: 502, message: "bad gateway" }));
          return;
        }
        res.end(JSON.stringify({ id: "22222222-2222-2222-2222-222222222222" }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: `unhandled mock route: ${method} ${url}` }));
    });
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = mockServer.address();
  assert.ok(addr && typeof addr !== "string");
  mockOrigin = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  closeDbForTest();
  clearIsolatedSecretsForTest();
  clearWechatTokenCache();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("微信草稿列表响应", () => {
  async function readList(status: number, body: string) {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    const account = upsertWechatAccount({
      name: "草稿列表模拟号",
      appId: "wx_list_fixture",
      appSecret: "fixture_list",
    });
    mockStats.draftListResponse = { status, body };
    const response = await wechatDraftsGet(
      makeReq(`/api/wechat/drafts?accountId=${account.id}`, "GET")
    );
    assert.equal(mockStats.wechatTokenCalls, 1, "非令牌失效不重新取令牌");
    assert.equal(mockStats.wechatCoverUploadCalls, 0);
    assert.equal(mockStats.wechatInlineUploadCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);
    return response;
  }

  it("区分有效空列表与不含正文的有效草稿页", async () => {
    const empty = await readList(200, JSON.stringify({ total_count: 0, item_count: 0, item: [] }));
    assert.equal(empty.status, 200);
    const emptyBody = await empty.json();
    assert.equal(emptyBody.totalCount, 0);
    assert.deepEqual(emptyBody.items, []);

    const emptyPage = await readList(200, JSON.stringify({ total_count: 1, item_count: 0 }));
    assert.equal(emptyPage.status, 200);
    const emptyPageBody = await emptyPage.json();
    assert.equal(emptyPageBody.totalCount, 1);
    assert.deepEqual(emptyPageBody.items, []);

    const page = await readList(200, JSON.stringify({
      total_count: 1, item_count: 1, item: [{ media_id: "mock_draft_item", update_time: 1 }],
    }));
    assert.equal(page.status, 200);
    const pageBody = await page.json();
    assert.equal(pageBody.itemCount, 1);
    assert.equal(pageBody.items[0].media_id, "mock_draft_item");
  });

  const failures = [
    { name: "上游 HTTP 失败即使带空页字段也不视为成功", status: 503,
      body: JSON.stringify({ total_count: 0, item_count: 0, item: [] }), message: /HTTP 503/ },
    { name: "缺少计数字段不会变成空草稿箱", status: 200,
      body: JSON.stringify({ item_count: 0, item: [] }), message: /响应格式无效/ },
    { name: "页内计数和返回条目不一致时拒绝", status: 200,
      body: JSON.stringify({ total_count: 1, item_count: 1, item: [] }), message: /响应格式无效/ },
    { name: "非 JSON 回执不透出上游原文", status: 200,
      body: "<html>synthetic upstream response</html>", message: /非 JSON/ },
    { name: "平台拒绝仍保留白名单错误码", status: 200,
      body: JSON.stringify({ errcode: 40164, errmsg: "fixture IP not allowed" }), message: /40164/ },
  ];

  for (const { name, status, body, message } of failures) {
    it(name, async () => {
      const response = await readList(status, body);
      assert.equal(response.status, 502);
      const data = await response.json();
      assert.match(data.error, message);
      assert.equal("totalCount" in data, false);
      assert.doesNotMatch(data.error, /synthetic upstream response/);
    });
  }
});

describe("P0: 依赖安全版本校验 (CVE-2025-66478)", () => {
  it("Next.js 已升级至受支持的安全补丁版本 (15.5.29) 且同步到锁文件", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")
    ) as { dependencies: { next: string } };
    const installed = JSON.parse(
      fs.readFileSync(
        path.resolve(process.cwd(), "node_modules/next/package.json"),
        "utf8"
      )
    ) as { version: string };
    assert.equal(pkg.dependencies.next, "15.5.29");
    assert.equal(installed.version, "15.5.29");
  });
});

describe("P1: 推稿校验在 API 路由层强制兜底（拒绝时不上传素材、不建稿）", () => {
  it("直接绕过前端调用 POST /api/publish execute：缺封面或未确认降级警告均被拒绝且 0 素材上传、0 建稿", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;

    const acc = upsertWechatAccount({
      name: "路由测试号",
      appId: "wx_route_1",
      appSecret: "sec_route_1",
    });

    // Case 1: Missing cover
    const draftNoCover = createDraft({
      title: "无封面稿件",
      coverAssetId: null,
      markdown: "测试正文",
    });
    const prep1 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draftNoCover.id,
        expectedRevision: draftNoCover.revision,
        accountId: acc.id,
      })
    );
    const prep1Body = (await prep1.json()) as {
      operation: { operationId: string };
      validationErrors: string[];
    };
    assert.ok(prep1Body.validationErrors.length > 0);

    const exec1 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: prep1Body.operation.operationId,
      })
    );
    assert.equal(exec1.status, 400);
    assert.equal(mockStats.wechatCoverUploadCalls, 0);
    assert.equal(mockStats.wechatInlineUploadCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);

    // Case 2: Degraded warning present, execute without confirmDegradedContent -> rejected BEFORE any upload
    const cover = saveImageBufferAsAsset({
      buffer: TINY_PNG,
      sourceType: "local_upload",
    });
    const draftDegraded = createDraft({
      title: "含分栏降级稿件",
      coverAssetId: cover.id,
      markdown: "正文内容",
      warnings: [
        {
          code: "COLUMN_DEGRADED",
          message: "分栏布局已线性展开",
          blocking: false,
        },
      ],
    });
    const prep2 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draftDegraded.id,
        expectedRevision: draftDegraded.revision,
        accountId: acc.id,
      })
    );
    const prep2Body = (await prep2.json()) as {
      operation: { operationId: string };
      degradedWarnings: string[];
    };
    assert.equal(prep2Body.degradedWarnings.length, 1);

    const exec2Blocked = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: prep2Body.operation.operationId,
        confirmDegradedContent: false,
      })
    );
    assert.equal(exec2Blocked.status, 400);
    assert.equal(mockStats.wechatCoverUploadCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);

    // Case 3: With confirmDegradedContent: true -> succeeds
    const exec2Ok = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: prep2Body.operation.operationId,
        confirmDegradedContent: true,
      })
    );
    assert.equal(exec2Ok.status, 200);
    assert.equal(mockStats.wechatDraftAddCalls, 1);
  });
});

describe("创作者工作台：连接诊断、工作偏好与推稿记录", () => {
  it("Notion 显式只读检查拒绝同机跨端口，成功不返回文章标题或写入", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_NOTION_BASE_URL = mockOrigin;
    const source = upsertNotionSource({ name: "只读测试", databaseId: "db_single", token: "ntn_mock_read_only" });
    const body = { action: "check_notion_read", sourceId: source.id };
    const cross = makeReq("/api/settings", "POST", body);
    cross.headers.set("origin", "http://127.0.0.1:3001");
    assert.equal((await settingsPost(cross)).status, 403);
    assert.equal((await settingsPost(makeReq("/api/settings", "POST", body, false))).status, 403);
    assert.equal(mockStats.notionDsQueryBodies.length, 0);
    const result = await settingsPost(makeReq("/api/settings", "POST", body));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { readable: true });
    assert.equal(mockStats.notionDsQueryBodies[0].page_size, 1);
    assert.equal(mockStats.notionPageUpdateCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);
  });

  it("偏好局部保存，拒绝未知键与伪造值，切换本机服务端口也不丢失", async () => {
    const change = (patch: Record<string, unknown>) =>
      settingsPost(makeReq("/api/settings", "POST", { action: "update_preferences", patch }));
    assert.equal((await change({ pageSize: 5, guideDismissed: true })).status, 200);
    assert.equal((await change({ favoriteThemes: ["tech-blue"], focusOnOpen: true })).status, 200);
    assert.equal((await change({ autoBackup: "yes" })).status, 400);
    assert.equal((await change({ pageSize: 500 })).status, 400);
    assert.equal((await change({ undocumented: true })).status, 400);
    closeDbForTest();
    const res = await settingsGet(new NextRequest("http://127.0.0.1:3991/api/settings"));
    assert.deepEqual((await res.json()).creatorPreferences, {
      pageSize: 5, guideDismissed: true, favoriteThemes: ["tech-blue"], focusOnOpen: true, autoBackup: true,
    });
  });

  it("待处理推稿摘要按原账号和状态筛选，仅返回必要元数据，无正文/凭据/原始错误", async () => {
    const draft = createDraft({ title: "追踪记录" });
    const db = getDb();
    const insert = db.prepare(`INSERT INTO publish_operations (operation_id,draft_id,draft_revision,account_id,snapshot_json,
      status,writeback_status,wechat_error,created_at,updated_at) VALUES (?,?,1,?,?,?,?,?,'2026','2026')`);
    const snapshot = JSON.stringify({ title: "追踪记录", accountName: "合成账号", sanitizedHtml: "隐私正文",
      accountAppId: "不可出现在摘要里" });
    insert.run("op_x_unknown", draft.id, "archive_account", snapshot, "pending_verification", "pending", "上游隐私");
    insert.run("op_x_done", draft.id, "archive_account", snapshot, "completed", "succeeded", "");
    insert.run("op_y", draft.id, "another", snapshot, "asset_failed", "pending", "");
    const result = await publishGet(makeReq("/api/publish?view=activity&accountId=archive_account&pending=1&page=1", "GET"));
    assert.equal(result.status, 200);
    const data = await result.json();
    assert.equal(data.total, 1);
    assert.equal(data.items[0].operationId, "op_x_unknown");
    assert.equal(data.items[0].accountName, "合成账号");
    assert.doesNotMatch(JSON.stringify(data), /隐私|不可出现在摘要里|snapshot|sourceRef/);
    assert.equal((await publishGet(makeReq("/api/publish?view=activity&page=-1", "GET"))).status, 400);
  });
});

describe("P1: 配置变更后旧确认失效（公众号配置变更 & Notion 回写配置变更）", () => {
  it("确认后修改公众号凭据或关闭/修改 Notion 回写配置，旧确认 execute 返回 409 且 0 上传、0 建稿；补回写也跳过", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    process.env.APP_MOCK_NOTION_BASE_URL = mockOrigin;

    const acc = upsertWechatAccount({
      name: "原始公众号名",
      appId: "wx_cfg_old",
      appSecret: "sec_cfg_old",
    });
    const ntn = upsertNotionSource({
      name: "回写配置测试源",
      databaseId: "db_single",
      dataSourceId: "ds_resolved_single",
      token: "ntn_fake_cfg",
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
        pageId: "22222222-2222-2222-2222-222222222222",
        statusProperty: "Status",
        statusPropertyType: "status",
        statusValueAtImport: "待发布",
        lastEditedTime: "2026-11-26T10:00:00.000Z",
      },
      title: "配置失效测试",
      coverAssetId: cover.id,
      markdown: "正文",
    });

    // 1. Prepare, then change WeChat AppID via settings API -> old confirmation MUST fail with 409
    const prepWx = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draft.id,
        expectedRevision: draft.revision,
        accountId: acc.id,
      })
    );
    const opWxId = ((await prepWx.json()) as { operation: { operationId: string } }).operation.operationId;

    await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_wechat",
        id: acc.id,
        name: "原始公众号名",
        appId: "wx_cfg_CHANGED",
        appSecret: "sec_cfg_old",
      })
    );

    const execStaleWx = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: opWxId,
      })
    );
    assert.equal(execStaleWx.status, 409);
    assert.equal(mockStats.wechatCoverUploadCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);

    // 2. Prepare again, then disable Notion writeback -> old confirmation MUST fail with 409
    const prepNtn = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draft.id,
        expectedRevision: draft.revision,
        accountId: acc.id,
      })
    );
    const opNtnId = ((await prepNtn.json()) as { operation: { operationId: string } }).operation.operationId;

    await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_notion",
        id: ntn.id,
        name: ntn.name,
        databaseId: ntn.databaseId,
        dataSourceId: ntn.dataSourceId,
        fieldMapping: ntn.fieldMapping,
        writebackEnabled: false,
        targetStatusValue: "已入草稿箱",
      })
    );

    const execStaleNtn = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: opNtnId,
      })
    );
    assert.equal(execStaleNtn.status, 409);
    assert.equal(mockStats.wechatDraftAddCalls, 0);

    // 3. Re-enable writeback, execute with simulated writeback failure -> then disable writeback -> retry_writeback skips cleanly (0 Notion PATCH calls)
    await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_notion",
        id: ntn.id,
        name: ntn.name,
        databaseId: ntn.databaseId,
        dataSourceId: ntn.dataSourceId,
        fieldMapping: ntn.fieldMapping,
        writebackEnabled: true,
        targetStatusValue: "已入草稿箱",
      })
    );
    mockStats.notionUpdateShouldFail = true;
    const prepWb = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draft.id,
        expectedRevision: draft.revision,
        accountId: acc.id,
      })
    );
    const opWbId = ((await prepWb.json()) as { operation: { operationId: string } }).operation.operationId;
    const execWb = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: opWbId,
      })
    );
    assert.equal(execWb.status, 200);
    assert.equal(mockStats.wechatDraftAddCalls, 1);
    assert.equal(mockStats.notionPageUpdateCalls, 1);

    // Now turn OFF writeback in settings, then call retry_writeback
    mockStats.notionUpdateShouldFail = false;
    await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_notion",
        id: ntn.id,
        name: ntn.name,
        databaseId: ntn.databaseId,
        dataSourceId: ntn.dataSourceId,
        fieldMapping: ntn.fieldMapping,
        writebackEnabled: false,
        targetStatusValue: "已入草稿箱",
      })
    );

    const retryRes = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "retry_writeback",
        operationId: opWbId,
      })
    );
    const retryJson = (await retryRes.json()) as {
      operation: { writebackStatus: string; writebackError: string };
    };
    assert.equal(retryRes.status, 200);
    assert.equal(retryJson.operation.writebackStatus, "skipped_conflict");
    assert.match(retryJson.operation.writebackError, /已关闭/);
    assert.equal(mockStats.notionPageUpdateCalls, 1, "No additional Notion PATCH when disabled");
    assert.equal(mockStats.wechatDraftAddCalls, 1, "Never re-calls draft/add");
  });
});

describe("P1: 超时待核对人工核对后保留原始未知状态并解除阻断", () => {
  it("draft/add 异常进入 pending_verification -> 核对允许另建后原 status 仍为 pending_verification 且解除阻断", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    mockStats.draftAddMode = "invalid_json";

    const acc = upsertWechatAccount({
      name: "核对测试号",
      appId: "wx_recon_1",
      appSecret: "sec_recon_1",
    });
    const cover = saveImageBufferAsAsset({
      buffer: TINY_PNG,
      sourceType: "local_upload",
    });
    const draft = createDraft({
      title: "超时核对测试",
      coverAssetId: cover.id,
      markdown: "正文",
    });

    const prep1 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draft.id,
        expectedRevision: draft.revision,
        accountId: acc.id,
      })
    );
    const opId = ((await prep1.json()) as { operation: { operationId: string } }).operation.operationId;
    const exec1 = await publishPost(
      makeReq("/api/publish", "POST", { action: "execute", operationId: opId })
    );
    const exec1Json = (await exec1.json()) as { operation: { status: string } };
    assert.equal(exec1Json.operation.status, "pending_verification");

    // Blocked before reconciliation
    const prepBlocked = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draft.id,
        expectedRevision: draft.revision,
        accountId: acc.id,
      })
    );
    assert.equal(prepBlocked.status, 400);

    // Reconcile via API route
    const reconRes = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "reconcile",
        operationId: opId,
        reconcileAction: "acknowledge_risk_allow_new",
        riskAcknowledged: true,
        note: "人工检查微信后台未见该草稿，自担重复风险",
      })
    );
    assert.equal(reconRes.status, 200);
    const reconOp = getPublishOperation(opId)!;
    // CRITICAL P1 FIX: status remains 'pending_verification' (NEVER mutated to 'rejected')!
    assert.equal(reconOp.status, "pending_verification");
    assert.equal(reconOp.reconciliationAction, "acknowledged_risk_allow_new");
    assert.ok(reconOp.reconciledAt);
    assert.match(reconOp.reconciliationNote ?? "", /自担重复风险/);

    // Now unblocked to prepare a fresh operation
    mockStats.draftAddMode = "ok";
    const prepUnblocked = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draft.id,
        expectedRevision: draft.revision,
        accountId: acc.id,
      })
    );
    assert.equal(prepUnblocked.status, 200);
  });
});

describe("P1 & P2: 正式 Notion SDK 断网隔离 (R04) + Database ID 与 Data Source ID 区分解析", () => {
  it("R04: 未放行任何外连时，调用真实 /api/notion 路由会被 guardedFetch 拦截返回 403", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = "";
    process.env.APP_MOCK_NOTION_BASE_URL = "";

    const ntn = upsertNotionSource({
      name: "断网测试源",
      databaseId: "db_isolated_test",
      dataSourceId: "ds_isolated_test",
      token: "ntn_fake_isolated",
    });

    const res = await notionPost(
      makeReq("/api/notion", "POST", {
        action: "list_database",
        sourceId: ntn.id,
      })
    );
    assert.equal(res.status, 403);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /ISOLATION|blocked/i);
  });

  it("P2: 仅填 Database ID 时先通过 databases.retrieve 解析 Data Source ID，多数据源返回 409 列表", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_NOTION_BASE_URL = mockOrigin;

    // Single data source inside database
    const singleSrc = upsertNotionSource({
      name: "单数据源数据库",
      databaseId: "db_single",
      dataSourceId: "",
      token: "ntn_fake_single",
      fieldMapping: { titleProperty: "Name", statusProperty: "Status", statusPropertyType: "status" },
    });

    const resSingle = await notionPost(
      makeReq("/api/notion", "POST", {
        action: "list_database",
        sourceId: singleSrc.id,
      })
    );
    assert.equal(resSingle.status, 200);
    const jsonSingle = (await resSingle.json()) as {
      resolvedDataSourceId: string;
      items: Array<{ title: string }>;
    };
    assert.equal(jsonSingle.resolvedDataSourceId, "ds_resolved_single");
    assert.equal(jsonSingle.items[0]?.title, "解析数据源后的文章");
    assert.equal(mockStats.notionDsQueryBodies[0]?.page_size, 10);
    assert.equal(mockStats.notionDbRetrievePaths.length, 1);
    assert.equal(
      mockStats.notionDsQueryPaths.some((p) => p.includes("ds_resolved_single")),
      true
    );
    assert.equal(
      mockStats.notionDsQueryPaths.some((p) => p.includes("db_single")),
      false,
      "Must NEVER pass raw databaseId directly as data_source_id"
    );

    // Multi data sources inside database -> returns 409 listing options
    const multiSrc = upsertNotionSource({
      name: "多数据源数据库",
      databaseId: "db_multi",
      dataSourceId: "",
      token: "ntn_fake_multi",
    });

    const resMulti = await notionPost(
      makeReq("/api/notion", "POST", {
        action: "list_database",
        sourceId: multiSrc.id,
      })
    );
    assert.equal(resMulti.status, 409);
    const jsonMulti = (await resMulti.json()) as {
      dataSources: Array<{ id: string; name: string }>;
    };
    assert.equal(jsonMulti.dataSources.length, 2);
  });
});

describe("Notion 重复导入保护", () => {
  const pageId = "22222222-2222-2222-2222-222222222222";
  function source() {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_NOTION_BASE_URL = mockOrigin;
    return upsertNotionSource({
      name: "合成选题库", dataSourceId: "ds_resolved_single", token: "ntn_local_fixture",
      writebackEnabled: true,
    }).id;
  }
  function request(sourceId: string, args: Record<string, unknown> = {}) {
    return notionPost(makeReq("/api/notion", "POST", {
      action: "import_page", pageUrlOrId: pageId, sourceId, fromDatabase: true, ...args,
    }));
  }

  it("先按来源和规范化 ID 查重，取消不读取远端；确认的最新副本不继承回写身份", async () => {
    resetMockStats();
    const id = source();
    const original = createDraft({
      sourceType: "notion_db", sourceRef: { notionSourceId: id, pageId },
      title: "保留本机修改", markdown: "本机未发布版本",
    });
    const duplicate = await request(id, {
      pageUrlOrId: "https://www.notion.so/article-" + pageId.replaceAll("-", ""), fromDatabase: false,
    });
    assert.equal(duplicate.status, 409);
    const { existingDraft } = await duplicate.json();
    assert.deepEqual(existingDraft, { id: original.id, title: original.title, updatedAt: original.updatedAt });
    assert.equal((await request(id, { copyOfDraftId: "draft_stale" })).status, 409);
    assert.equal(mockStats.notionPageReads, 0);
    const listing = await request(id, { action: "list_database" });
    assert.equal((await listing.json()).items[0].existingDraft.id, original.id);
    const copied = await request(id, { copyOfDraftId: original.id });
    assert.equal(copied.status, 201);
    const copy = (await copied.json()).draft;
    assert.notEqual(copy.id, original.id);
    assert.equal(copy.sourceType, "local");
    assert.equal(copy.sourceRef, null);
    assert.match(copy.markdown, /来自 Notion 的最新正文/);
    assert.deepEqual(getDraft(original.id), original);
    assert.equal(mockStats.notionPageReads, 1);
    const other = source();
    assert.equal((await request(other, { copyOfDraftId: original.id })).status, 409);
    assert.equal(mockStats.notionPageReads, 1);
    const imported = await request(other);
    assert.equal(imported.status, 201);
    assert.equal((await imported.json()).draft.sourceRef.notionSourceId, other);
    assert.equal(mockStats.notionPageUpdateCalls, 0);
  });

  it("并发首次导入最多落下一份关联稿，并保留原来的单页/数据库语义", async () => {
    const id = source();
    const results = await Promise.all([request(id), request(id, { fromDatabase: false })]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
    const createdResponse = results.find((r) => r.status === 201);
    assert.ok(createdResponse);
    const winner = (await createdResponse.json()).draft;
    const conflict = await results.find((r) => r.status === 409)?.json();
    assert.equal(conflict.existingDraft.id, winner.id);
    assert.equal(winner.sourceType, results[0].status === 201 ? "notion_db" : "notion_page");
    assert.equal(winner.sourceRef.pageId, pageId);
  });

  it("并发导入和写入回滚不产生多余封面，也不影响已提交的素材", async () => {
    const id = source();
    const dir = path.join(tempDataDir, "assets");
    const paths = () => fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    const count = () => Number(getDb().prepare("SELECT count(*) n FROM assets").get()?.n);
    const n = count(), files = paths();
    mockStats.withNotionCover = true;
    try {
      const results = await Promise.all([request(id), request(id)]);
      assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
      const createdResponse = results.find((r) => r.status === 201);
      assert.ok(createdResponse);
      const draft = (await createdResponse.json()).draft;
      assert.ok(draft.coverAssetId);
      const winnerFiles = paths();
      assert.equal(winnerFiles.length, files.length + 1);
      assert.equal(count(), n + 1);
      getDb().exec("CREATE TEMP TRIGGER fail_import BEFORE INSERT ON drafts BEGIN SELECT RAISE(ABORT, 'fixture'); END");
      try {
        const response = await request(source());
        assert.ok(response.status >= 400);
      } finally {
        getDb().exec("DROP TRIGGER fail_import");
      }
      assert.equal(count(), n + 1);
      assert.deepEqual(paths(), winnerFiles);
      assert.equal(getDraft(draft.id)?.coverAssetId, draft.coverAssetId);
    } finally {
      mockStats.withNotionCover = false;
    }
  });
});

describe("B1: 审计发现的闭环回归", () => {
  function fixture() {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    process.env.APP_MOCK_NOTION_BASE_URL = mockOrigin;
    const account = upsertWechatAccount({ name: "模拟号 B1", appId: "wx_b1", appSecret: "fixture_b1" });
    const cover = saveImageBufferAsAsset({ buffer: TINY_PNG, sourceType: "local_upload" });
    const draft = createDraft({ title: "B1 合成稿", coverAssetId: cover.id, markdown: "正文" });
    return { account, cover, draft };
  }
  const post = (data: Record<string, unknown>) => publishPost(makeReq("/api/publish", "POST", data));
  async function prepare(draft: { id: string; revision: number }, accountId: string) {
    const response = await post({ action: "prepare", draftId: draft.id, expectedRevision: draft.revision, accountId });
    assert.equal(response.status, 200);
    return await response.json() as { operation: { operationId: string }; validationErrors: string[] };
  }
  const execute = (operationId: string) => post({ action: "execute", operationId });

  it("srcset 和缺失本地资源在上传前拦截", async () => {
    const { account, cover } = fixture();
    for (const htmlRefined of [
      `<img src="asset://${cover.id}" srcset="https://cdn.invalid/retina.png 2x">`,
      '<img src="asset://asset_missing">',
    ]) {
      const draft = createDraft({ title: "图片预检", coverAssetId: cover.id, htmlRefined, activeMode: "html" });
      const prepared = await prepare(draft, account.id);
      assert.ok(prepared.validationErrors.length > 0);
      assert.equal((await execute(prepared.operation.operationId)).status, 400);
    }
    assert.equal(mockStats.wechatCoverUploadCalls + mockStats.wechatInlineUploadCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);
  });

  for (const mode of ["null_json", "gateway_json"] as const) {
    it(`非预期回执 ${mode} 进入待核对且不会重发`, async () => {
      const { account, draft } = fixture();
      mockStats.draftAddMode = mode;
      const { operation: { operationId } } = await prepare(draft, account.id);
      assert.equal((await execute(operationId)).status, 200);
      assert.equal(getPublishOperation(operationId)?.status, "pending_verification");
      assert.equal((await (await execute(operationId)).json()).duplicate, true);
      const next = await post({ action: "prepare", draftId: draft.id, expectedRevision: draft.revision, accountId: account.id });
      assert.equal(next.status, 400);
      assert.equal(mockStats.wechatDraftAddCalls, 1);
    });
  }

  it("核对仅接受明确选择，且不覆盖已有核对记录", async () => {
    const { account, draft } = fixture();
    mockStats.draftAddMode = "invalid_json";
    const { operation: { operationId } } = await prepare(draft, account.id);
    await execute(operationId);
    const ack = (reconcileAction: string, riskAcknowledged: boolean) =>
      post({ action: "reconcile", operationId, reconcileAction, riskAcknowledged, note: "已人工核对合成草稿" });
    assert.equal((await ack("unknown", true)).status, 400);
    assert.equal((await ack("acknowledge_risk_allow_new", false)).status, 400);
    assert.equal(getPublishOperation(operationId)?.reconciliationAction, null);
    assert.equal((await ack("acknowledge_risk_allow_new", true)).status, 200);
    assert.equal((await ack("acknowledge_risk_allow_new", true)).status, 409);
    assert.equal(getPublishOperation(operationId)?.status, "pending_verification");
  });

  it("核对列表锁定原账号，AppID 替换后不查新账号", async () => {
    const { account, draft } = fixture();
    const other = upsertWechatAccount({ name: "另一个模拟账号", appId: "wx_other", appSecret: "fixture_other" });
    mockStats.draftAddMode = "invalid_json";
    const { operation: { operationId } } = await prepare(draft, account.id);
    await execute(operationId);
    const req = makeReq(`/api/wechat/drafts?operationId=${operationId}&accountId=${other.id}`, "GET");
    const response = await wechatDraftsGet(req);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).accountId, account.id);
    upsertWechatAccount({
      id: account.id,
      name: account.name,
      appId: "wx_replaced",
      appSecret: "fixture_replaced_secret",
    });
    assert.equal((await wechatDraftsGet(req)).status, 409);
  });

  function notionDraft(coverAssetId: string) {
    const source = upsertNotionSource({
      name: "模拟回写源", dataSourceId: "ds_resolved_single", token: "fixture_original",
      writebackEnabled: true, targetStatusValue: "已入草稿箱",
      fieldMapping: { statusProperty: "Status", statusPropertyType: "status" },
    });
    return { source, draft: createDraft({
      sourceType: "notion_db", title: "模拟 Notion 文章", markdown: "正文", coverAssetId,
      sourceRef: { notionSourceId: source.id, pageId: "22222222-2222-2222-2222-222222222222",
        statusValueAtImport: "待发布", lastEditedTime: "2026-11-26T10:00:00.000Z" },
    }) };
  }

  it("Notion 字段或目标值不匹配时，未上传、未建稿、未回写", async () => {
    const { account, cover } = fixture();
    const { draft } = notionDraft(cover.id);
    mockStats.notionPageHasStatus = false;
    const first = await prepare(draft, account.id);
    assert.ok(first.validationErrors.some(error => /字段/.test(error)));
    assert.equal((await execute(first.operation.operationId)).status, 400);
    mockStats.notionPageHasStatus = true;
    mockStats.notionHasTargetStatus = false;
    const second = await prepare(draft, account.id);
    assert.ok(second.validationErrors.some(error => /目标状态/.test(error)));
    assert.equal((await execute(second.operation.operationId)).status, 400);
    assert.equal(mockStats.wechatCoverUploadCalls + mockStats.wechatDraftAddCalls + mockStats.notionPageUpdateCalls, 0);
  });

  it("Notion 只更换凭据也会使旧确认失效", async () => {
    const { account, cover } = fixture();
    const { source, draft } = notionDraft(cover.id);
    const prepared = await prepare(draft, account.id);
    assert.deepEqual(prepared.validationErrors, []);
    upsertNotionSource({ ...source, token: "fixture_replacement" });
    assert.equal((await execute(prepared.operation.operationId)).status, 409);
    assert.equal(mockStats.wechatCoverUploadCalls + mockStats.wechatDraftAddCalls + mockStats.notionPageUpdateCalls, 0);
  });

  it("另存保留编辑字段而不继承 Notion 回写身份", async () => {
    const { cover } = fixture();
    const { draft } = notionDraft(cover.id);
    const res = await draftPost(makeReq("/api/drafts", "POST", {
      sourceDraftId: draft.id, title: "本地副本", markdown: "未保存的 Markdown",
      htmlRefined: "<p>未保存的 HTML</p>", coverAssetId: cover.id, activeMode: "html",
      themePrimaryColor: "#006644", themeFontSize: 16,
    }));
    assert.equal(res.status, 201);
    const { draft: copy } = await res.json();
    assert.notEqual(copy.id, draft.id);
    assert.equal(copy.sourceType, "local");
    assert.equal(copy.sourceRef, null);
    assert.equal(copy.markdown, "未保存的 Markdown");
    assert.equal(copy.htmlRefined, "<p>未保存的 HTML</p>");
    assert.equal(copy.coverAssetId, cover.id);
    assert.equal(copy.activeMode, "html");
    assert.equal(copy.themePrimaryColor, "#006644");
    assert.equal(copy.themeFontSize, 16);
  });

  it("隔离模式在未放行图片目标的 DNS 查询前停止", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = "";
    let lookups = 0;
    await assert.rejects(safeDownloadImage("https://fixture.invalid/image.png", {
      dnsLookup: async () => { lookups++; return []; },
    }), /ISOLATION/);
    assert.equal(lookups, 0);
  });
});

describe("A3: 本机公众号只读检测、完整同源校验、原子换凭据与并发淘汰", () => {
  it("无有效 CSRF 或同机不同端口（即使带有效 CSRF）均返回 403 且零外连", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    const acc = upsertWechatAccount({
      name: "A3 同源校验号",
      appId: "wx_a3_origin_001",
      appSecret: "sec_a3_origin_001",
    });

    // Missing CSRF
    const noCsrf = await settingsPost(
      makeReq("/api/settings", "POST", { action: "check_wechat_read", accountId: acc.id }, false)
    );
    assert.equal(noCsrf.status, 403);

    // Same loopback host, DIFFERENT port, WITH valid CSRF -> MUST return 403 and 0 WeChat calls!
    const diffPortReq = new NextRequest("http://127.0.0.1:3000/api/settings", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:4999",
        "x-workbench-csrf": csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "check_wechat_read", accountId: acc.id }),
    });
    const diffPortRes = await settingsPost(diffPortReq);
    assert.equal(diffPortRes.status, 403);

    // Missing Origin header -> 403
    const noOriginReq = new NextRequest("http://127.0.0.1:3000/api/settings", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000",
        "x-workbench-csrf": csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "check_wechat_read", accountId: acc.id }),
    });
    const noOriginRes = await settingsPost(noOriginReq);
    assert.equal(noOriginRes.status, 403);

    assert.equal(mockStats.wechatTokenCalls, 0);
    assert.equal(mockStats.wechatBatchgetCalls, 0);
  });

  it("只读检测永不强刷令牌（含令牌失效 40001/42001），并按请求阶段严格分类错误且不透出上游原文", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    clearWechatTokenCache();

    const acc = upsertWechatAccount({
      name: "A3 错误分类号",
      appId: "wx_a3_stage_001",
      appSecret: "sec_a3_stage_secret_xyz",
    });

    const runCheck = async () => {
      const res = await settingsPost(
        makeReq("/api/settings", "POST", { action: "check_wechat_read", accountId: acc.id })
      );
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.equal(text.includes("mock_tok"), false, "Must never expose access_token");
      assert.equal(text.includes("sec_a3_stage_secret_xyz"), false, "Must never expose appSecret");
      assert.equal(text.includes("RAW_UPSTREAM_LEAK"), false, "Must never expose raw upstream text");
      return JSON.parse(text) as {
        account: { draftReadCheck: { status: string; errorStage: string | null; errorCategory: string | null; errcode: number | null; errorMessage: string | null } };
        checkApplied: boolean;
      };
    };

    // Token stage: 40125 -> credentials
    mockStats.tokenResponse = { status: 200, body: JSON.stringify({ errcode: 40125, errmsg: "RAW_UPSTREAM_LEAK_40125" }) };
    const r40125 = await runCheck();
    assert.equal(r40125.account.draftReadCheck.errorStage, "token");
    assert.equal(r40125.account.draftReadCheck.errorCategory, "credentials");

    // Token stage: 40002 -> upstream (NOT misclassified as bad AppSecret!)
    mockStats.tokenResponse = { status: 200, body: JSON.stringify({ errcode: 40002, errmsg: "RAW_UPSTREAM_LEAK_40002" }) };
    const r40002 = await runCheck();
    assert.equal(r40002.account.draftReadCheck.errorStage, "token");
    assert.equal(r40002.account.draftReadCheck.errorCategory, "upstream");

    // Token stage: 40164 -> ip_whitelist
    mockStats.tokenResponse = { status: 200, body: JSON.stringify({ errcode: 40164, errmsg: "RAW_UPSTREAM_LEAK_40164" }) };
    const r40164 = await runCheck();
    assert.equal(r40164.account.draftReadCheck.errorStage, "token");
    assert.equal(r40164.account.draftReadCheck.errorCategory, "ip_whitelist");

    // Token stage: non-JSON HTML -> upstream, zero raw HTML leak
    mockStats.tokenResponse = { status: 200, body: "<html>RAW_UPSTREAM_LEAK_TOKEN_HTML</html>" };
    const rTokHtml = await runCheck();
    assert.equal(rTokHtml.account.draftReadCheck.errorStage, "token");
    assert.equal(rTokHtml.account.draftReadCheck.errorCategory, "upstream");

    // Draft list stage: 42001 token invalid -> MUST NOT send force_refresh=true and MUST NOT classify as credentials!
    mockStats.tokenResponse = null;
    clearWechatTokenCache(acc.id);
    mockStats.draftListResponse = { status: 200, body: JSON.stringify({ errcode: 42001, errmsg: "RAW_UPSTREAM_LEAK_42001" }) };
    const r42001 = await runCheck();
    assert.equal(mockStats.wechatTokenForceRefreshCalls, 0, "Read check MUST NEVER force_refresh token");
    assert.equal(r42001.account.draftReadCheck.errorStage, "draft_list");
    assert.equal(r42001.account.draftReadCheck.errorCategory, "token_invalid");

    // Draft list stage: 48001 -> unauthorized
    mockStats.draftListResponse = { status: 200, body: JSON.stringify({ errcode: 48001, errmsg: "RAW_UPSTREAM_LEAK_48001" }) };
    const r48001 = await runCheck();
    assert.equal(r48001.account.draftReadCheck.errorStage, "draft_list");
    assert.equal(r48001.account.draftReadCheck.errorCategory, "unauthorized");

    // Draft list stage: 61007 -> upstream (not directly mapped to official account draft permission)
    mockStats.draftListResponse = { status: 200, body: JSON.stringify({ errcode: 61007, errmsg: "RAW_UPSTREAM_LEAK_61007" }) };
    const r61007 = await runCheck();
    assert.equal(r61007.account.draftReadCheck.errorStage, "draft_list");
    assert.equal(r61007.account.draftReadCheck.errorCategory, "upstream");

    // Zero write side effects across all checks
    assert.equal(mockStats.wechatCoverUploadCalls, 0);
    assert.equal(mockStats.wechatInlineUploadCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);
    assert.equal(mockStats.notionPageUpdateCalls, 0);
  });

  it("以最近发起的检测为准：旧检测慢成功不得覆盖新检测（含新检测仍在跑或换凭据后失败）及删号场景", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    clearWechatTokenCache();

    const acc = upsertWechatAccount({
      name: "A3 并发竞态号",
      appId: "wx_a3_race_001",
      appSecret: "sec_race_v1",
    });

    // Scenario A: Same credential version — Check #1 starts, Check #2 starts and is STILL running,
    // Check #1 returns SUCCESS early -> MUST be superseded immediately (never flashes green!)
    const t1 = beginWechatReadCheck(acc.id);
    assert.ok(t1);
    const t2 = beginWechatReadCheck(acc.id);
    assert.ok(t2);
    const lateT1 = commitWechatReadCheck(t1, { ok: true, totalCount: 99 });
    assert.equal(lateT1.applied, false);
    assert.equal(lateT1.reason, "superseded");
    const midAccount = listWechatAccounts().find((a) => a.id === acc.id);
    assert.notEqual(midAccount?.draftReadCheck.status, "verified", "Superseded check must never flash green");

    // Check #2 finishes failed -> applied cleanly
    const resT2 = commitWechatReadCheck(t2, {
      ok: false,
      stage: "draft_list",
      category: "unauthorized",
      errcode: 48001,
      message: "未授权",
    });
    assert.equal(resT2.applied, true);
    assert.equal(listWechatAccounts().find((a) => a.id === acc.id)?.draftReadCheck.status, "failed");

    // Scenario B: Real HTTP race — slow v1 check -> rotate secret to v2 -> fast v2 check fails -> slow v1 succeeds -> stays failed!
    let releaseV1!: () => void;
    const v1Gate = new Promise<void>((resolve) => {
      releaseV1 = resolve;
    });
    mockStats.tokenHandler = async (body) => {
      if (body.secret === "sec_race_v1") {
        await v1Gate;
        return { status: 200, body: JSON.stringify({ access_token: "mock_tok_v1", expires_in: 7200 }) };
      }
      return { status: 200, body: JSON.stringify({ errcode: 40125, errmsg: "bad v2 secret" }) };
    };
    mockStats.draftListResponse = { status: 200, body: JSON.stringify({ total_count: 3, item_count: 0, item: [] }) };
    clearWechatTokenCache(acc.id);

    const slowV1Promise = settingsPost(
      makeReq("/api/settings", "POST", { action: "check_wechat_read", accountId: acc.id })
    );
    await new Promise((r) => setTimeout(r, 40));

    // Rotate secret to v2 while v1 check is in flight
    const rotateRes = await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_wechat",
        id: acc.id,
        name: acc.name,
        appId: acc.appId,
        appSecret: "sec_race_v2_bad",
      })
    );
    assert.equal(rotateRes.status, 200);

    // Fast v2 check fails
    const fastV2Res = await settingsPost(
      makeReq("/api/settings", "POST", { action: "check_wechat_read", accountId: acc.id })
    );
    assert.equal(fastV2Res.status, 200);
    const fastV2Data = await fastV2Res.json();
    assert.equal(fastV2Data.checkApplied, true);
    assert.equal(fastV2Data.account.draftReadCheck.status, "failed");

    // Release slow v1 check -> returns success from mock, MUST be discarded!
    releaseV1();
    const slowV1Res = await slowV1Promise;
    const slowV1Data = await slowV1Res.json();
    assert.equal(slowV1Data.checkApplied, false);
    assert.equal(slowV1Data.discardedReason, "credentials_changed");
    assert.equal(slowV1Data.account.draftReadCheck.status, "failed");
    assert.equal(listWechatAccounts().find((a) => a.id === acc.id)?.draftReadCheck.status, "failed");

    // Scenario C: Account deleted while check in flight -> discarded!
    const tDel = beginWechatReadCheck(acc.id);
    assert.ok(tDel);
    assert.equal(deleteWechatAccount(acc.id), true);
    const commitAfterDel = commitWechatReadCheck(tDel, { ok: true, totalCount: 1 });
    assert.equal(commitAfterDel.applied, false);
    assert.equal(commitAfterDel.reason, "account_deleted");
  });

  it("换凭据区分保存失败保旧与旧密钥清理失败提示，且仅改元信息保留有效检测", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    clearWechatTokenCache();

    const acc = upsertWechatAccount({
      name: "A3 原子换密钥号",
      appId: "wx_a3_atomic_001",
      appSecret: "sec_atomic_old",
      defaultAuthor: "原作者",
    });

    // Mark verified first
    const checkRes = await settingsPost(
      makeReq("/api/settings", "POST", { action: "check_wechat_read", accountId: acc.id })
    );
    assert.equal((await checkRes.json()).account.draftReadCheck.status, "verified");

    // 1. Metadata-only edit preserves valid check & makes 0 network calls
    resetMockStats();
    const metaRes = await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_wechat",
        id: acc.id,
        name: "A3 原子换密钥号（改名）",
        appId: acc.appId,
        defaultAuthor: "新作者",
        isDefault: true,
      })
    );
    assert.equal(metaRes.status, 200);
    assert.equal(mockStats.wechatTokenCalls, 0);
    assert.equal((await metaRes.json()).account.draftReadCheck.status, "verified");

    // 2. Changing AppID without AppSecret MUST fail (400) and keep old config + verified check
    const badAppIdRes = await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_wechat",
        id: acc.id,
        name: "A3 原子换密钥号（改名）",
        appId: "wx_a3_atomic_002",
      })
    );
    assert.equal(badAppIdRes.status, 400);
    assert.equal(getWechatAccountCredentials(acc.id)?.appId, "wx_a3_atomic_001");
    assert.equal(getWechatAccountCredentials(acc.id)?.appSecret, "sec_atomic_old");
    assert.equal(listWechatAccounts().find((a) => a.id === acc.id)?.draftReadCheck.status, "verified");

    // 3. DB commit failure before COMMIT: rolls back cleanly, keeps old appId, old secret, old verified check!
    assert.throws(() => {
      upsertWechatAccountWithResult(
        {
          id: acc.id,
          name: "回滚测试",
          appId: "wx_a3_atomic_rolled_back",
          appSecret: "sec_atomic_uncommitted",
        },
        {
          beforeCommit: () => {
            throw new Error("simulated SQLite failure before commit");
          },
        }
      );
    }, /simulated SQLite failure/);
    assert.equal(getWechatAccountCredentials(acc.id)?.appId, "wx_a3_atomic_001");
    assert.equal(getWechatAccountCredentials(acc.id)?.appSecret, "sec_atomic_old");
    assert.equal(listWechatAccounts().find((a) => a.id === acc.id)?.draftReadCheck.status, "verified");

    // 3b. SQLite locked (BEGIN IMMEDIATE throws before transaction starts):
    // MUST clean up the newly written secret ref so secrets.vault.json does NOT accumulate orphan entries!
    const vaultPath = path.join(tempDataDir, "secrets.vault.json");
    const vaultBeforeLock = JSON.parse(fs.readFileSync(vaultPath, "utf8")) as {
      entries: Record<string, string>;
    };
    const vaultCountBeforeLock = Object.keys(vaultBeforeLock.entries).length;

    const lockerDb = new DatabaseSync(path.join(tempDataDir, "app.db"));
    lockerDb.exec("BEGIN IMMEDIATE");
    try {
      assert.throws(() => {
        upsertWechatAccountWithResult({
          id: acc.id,
          name: "锁表失败测试",
          appId: "wx_a3_atomic_locked",
          appSecret: "sec_atomic_orphan_must_be_cleaned",
        });
      });
    } finally {
      try {
        lockerDb.exec("ROLLBACK");
      } catch {
        // ignore
      }
      lockerDb.close();
    }

    const vaultAfterLock = JSON.parse(fs.readFileSync(vaultPath, "utf8")) as {
      entries: Record<string, string>;
    };
    assert.equal(
      Object.keys(vaultAfterLock.entries).length,
      vaultCountBeforeLock,
      "SQLite BEGIN IMMEDIATE lock failure must clean up uncommitted new secret ref (no orphan entries)"
    );
    assert.equal(getWechatAccountCredentials(acc.id)?.appId, "wx_a3_atomic_001");
    assert.equal(getWechatAccountCredentials(acc.id)?.appSecret, "sec_atomic_old");
    assert.equal(listWechatAccounts().find((a) => a.id === acc.id)?.draftReadCheck.status, "verified");

    // 4. DB committed, old secret cleanup fails -> succeeds with new credentials, clears old check, returns warning!
    let failedOldRef = "";
    const rotated = upsertWechatAccountWithResult(
      {
        id: acc.id,
        name: "已提交但旧密钥清理失败",
        appId: "wx_a3_atomic_002",
        appSecret: "sec_atomic_new",
      },
      {
        deleteOldSecret: (ref) => {
          failedOldRef = ref;
          throw new Error("simulated vault cleanup lock");
        },
      }
    );
    assert.ok(failedOldRef, "Should attempt cleanup on old secret ref");
    assert.equal(rotated.oldSecretCleanupPending, true);
    assert.equal(rotated.warning, "已保存，旧本地凭据清理待处理");
    assert.equal(rotated.account.draftReadCheck.status, "unverified");
    assert.equal(getWechatAccountCredentials(acc.id)?.appId, "wx_a3_atomic_002");
    assert.equal(getWechatAccountCredentials(acc.id)?.appSecret, "sec_atomic_new");
  });

  it("env_default 服务端强制只读、凭据摘要不外泄，并用注入合成凭据验证版本失效", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;

    // Server refuses upsert & delete on env_default
    const editEnvRes = await settingsPost(
      makeReq("/api/settings", "POST", {
        action: "upsert_wechat",
        id: "env_default",
        name: "试图覆盖环境号",
        appId: "wx_hack",
        appSecret: "sec_hack",
      })
    );
    assert.equal(editEnvRes.status, 403);
    const delEnvRes = await settingsPost(
      makeReq("/api/settings", "POST", { action: "delete_wechat", id: "env_default" })
    );
    assert.equal(delEnvRes.status, 403);

    // Inject synthetic env credentials WITHOUT disabling APP_ISOLATED_TEST
    assert.equal(process.env.APP_ISOLATED_TEST, "1");
    const envV1 = { appId: "wx_synth_env_001", appSecret: "sec_synth_env_v1" };
    const envV2 = { appId: "wx_synth_env_001", appSecret: "sec_synth_env_v2" };

    const ticket = beginWechatReadCheck("env_default", { envFallbackOverride: envV1 });
    assert.ok(ticket);
    const outcome = await verifyWechatDraftReadAccess(
      { accountId: "env_default", appId: envV1.appId, appSecret: envV1.appSecret },
      { baseUrl: mockOrigin }
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      const committed = commitWechatReadCheck(
        ticket,
        { ok: true, totalCount: outcome.totalCount },
        { envFallbackOverride: envV1 }
      );
      assert.equal(committed.applied, true);
    }

    const listV1 = listWechatAccounts({ envFallbackOverride: envV1 });
    const envPubV1 = listV1.find((a) => a.id === "env_default");
    assert.ok(envPubV1);
    assert.equal(envPubV1.draftReadCheck.status, "verified");
    const serialized = JSON.stringify(envPubV1);
    assert.equal(serialized.includes("env:"), false, "env_default digest MUST NOT leak into public response");
    assert.equal(serialized.includes("sec_synth_env_v1"), false);
    assert.equal(serialized.includes("credentialVersion"), false);

    // Process restarts with rotated synthetic env credentials -> immediately stale!
    const listV2 = listWechatAccounts({ envFallbackOverride: envV2 });
    const envPubV2 = listV2.find((a) => a.id === "env_default");
    assert.ok(envPubV2);
    assert.equal(envPubV2.draftReadCheck.status, "stale");
    assert.equal(envPubV2.draftReadCheck.draftCountAtCheck, null);
  });

  it("合成旧版 SQLite 数据库（无 credential_version 列及检测表）可安全升级并使用", async () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-legacy-db-"));
    const prevDataDir = process.env.APP_DATA_DIR;
    try {
      closeDbForTest();
      process.env.APP_DATA_DIR = legacyDir;

      // Create synthetic legacy app.db with ONLY the pre-A3 wechat_accounts schema
      const legacyDb = new DatabaseSync(path.join(legacyDir, "app.db"));
      legacyDb.exec(`
        CREATE TABLE wechat_accounts (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          app_id TEXT NOT NULL,
          default_author TEXT NOT NULL DEFAULT '',
          secret_ref TEXT NOT NULL DEFAULT '',
          is_default INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const legacySecretRef = saveSecret("sec_legacy_001");
      legacyDb
        .prepare(
          `INSERT INTO wechat_accounts (id, name, app_id, default_author, secret_ref, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          "wx_legacy_001",
          "合成旧库公众号",
          "wx_legacy_app_001",
          "旧库作者",
          legacySecretRef,
          1,
          "2026-11-01T00:00:00.000Z",
          "2026-11-01T00:00:00.000Z"
        );
      legacyDb.close();

      // Open via getDb() -> triggers safe additive migration
      const migratedDb = getDb();
      const cols = migratedDb
        .prepare(`PRAGMA table_info(wechat_accounts)`)
        .all() as Array<{ name: string }>;
      assert.ok(cols.some((c) => c.name === "credential_version"));

      const accounts = listWechatAccounts();
      const legacyAcc = accounts.find((a) => a.id === "wx_legacy_001");
      assert.ok(legacyAcc);
      assert.equal(legacyAcc.hasSecret, true);
      assert.equal(legacyAcc.draftReadCheck.status, "unverified");
      assert.equal(getSecret(legacySecretRef), "sec_legacy_001");

      // Can run check and rotate credentials cleanly on upgraded legacy DB
      const ticket = beginWechatReadCheck("wx_legacy_001");
      assert.ok(ticket);
      assert.equal(commitWechatReadCheck(ticket, { ok: true, totalCount: 4 }).applied, true);
      assert.equal(
        listWechatAccounts().find((a) => a.id === "wx_legacy_001")?.draftReadCheck.status,
        "verified"
      );

      const rotated = upsertWechatAccountWithResult({
        id: "wx_legacy_001",
        name: "合成旧库公众号（已换密钥）",
        appId: "wx_legacy_app_001",
        appSecret: "sec_legacy_002",
        isDefault: true,
      });
      assert.equal(rotated.account.draftReadCheck.status, "unverified");
      assert.equal(getWechatAccountCredentials("wx_legacy_001")?.appSecret, "sec_legacy_002");
    } finally {
      closeDbForTest();
      process.env.APP_DATA_DIR = prevDataDir;
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

describe("微信 draft/add 官方限制预检与外链转脚注持久化", () => {
  it("作者超 16 字（含默认作者兜底）或正文 HTML 达 20,000 字符上限时在上传前拦截（0 上传、0 建稿）", async () => {
    resetMockStats();
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;

    const accNormal = upsertWechatAccount({
      name: "限制预检号",
      appId: "wx_limit_001",
      appSecret: "sec_limit_001",
      defaultAuthor: "合规作者名",
    });
    const accLongDefaultAuthor = upsertWechatAccount({
      name: "超长默认作者号",
      appId: "wx_limit_002",
      appSecret: "sec_limit_002",
      defaultAuthor: "一二三四五六七八九十十一十二十三十四", // 17 chars
    });
    const cover = saveImageBufferAsAsset({
      buffer: TINY_PNG,
      sourceType: "local_upload",
    });

    // 1. Draft author > 16 chars -> blocked with 0 uploads and 0 draft/add
    const draftLongAuthor = createDraft({
      title: "作者超长测试",
      author: "12345678901234567", // 17 chars
      coverAssetId: cover.id,
      markdown: "正常短正文",
    });
    const prep1 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draftLongAuthor.id,
        expectedRevision: draftLongAuthor.revision,
        accountId: accNormal.id,
      })
    );
    const prep1Body = (await prep1.json()) as {
      operation: { operationId: string };
      validationErrors: string[];
    };
    assert.ok(prep1Body.validationErrors.some((e) => /16 字/.test(e)));
    const exec1 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: prep1Body.operation.operationId,
      })
    );
    assert.equal(exec1.status, 400);

    // 2. Empty draft author + account defaultAuthor > 16 chars -> blocked before upload
    const draftFallbackAuthor = createDraft({
      title: "默认作者超长测试",
      author: "",
      coverAssetId: cover.id,
      markdown: "正常短正文",
    });
    const prep2 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draftFallbackAuthor.id,
        expectedRevision: draftFallbackAuthor.revision,
        accountId: accLongDefaultAuthor.id,
      })
    );
    const prep2Body = (await prep2.json()) as {
      operation: { operationId: string };
      validationErrors: string[];
    };
    assert.ok(prep2Body.validationErrors.some((e) => /16 字/.test(e)));
    const exec2 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: prep2Body.operation.operationId,
      })
    );
    assert.equal(exec2.status, 400);

    // 3. Content HTML >= 20,000 chars -> blocked before upload
    const draftTooLong = createDraft({
      title: "正文超长测试",
      author: "十六个字以内的作者名字一二三四五", // exactly 16 chars
      coverAssetId: cover.id,
      markdown: "超长正文测试内容。".repeat(2600),
    });
    const prep3 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draftTooLong.id,
        expectedRevision: draftTooLong.revision,
        accountId: accNormal.id,
      })
    );
    const prep3Body = (await prep3.json()) as {
      operation: { operationId: string };
      validationErrors: string[];
    };
    assert.equal(prep3Body.validationErrors.some((e) => /16 字/.test(e)), false);
    assert.ok(prep3Body.validationErrors.some((e) => /20,000 字符/.test(e)));
    const exec3 = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: prep3Body.operation.operationId,
      })
    );
    assert.equal(exec3.status, 400);
    assert.equal(mockStats.wechatCoverUploadCalls, 0);
    assert.equal(mockStats.wechatInlineUploadCalls, 0);
    assert.equal(mockStats.wechatDraftAddCalls, 0);

    // 4. Draft with externalLinksAsFootnotes persisted via PATCH + /api/render + /api/publish snapshot
    const draftFn = createDraft({
      title: "外链脚注推稿测试",
      author: "正好十六个字以内的合法作者名称啊", // 16 chars
      coverAssetId: cover.id,
      markdown: "查看 [外链站点](https://example.org/docs) 获取详情。",
    });
    assert.equal(draftFn.externalLinksAsFootnotes, false);

    const patchRes = await draftIdPatch(
      makeReq(`/api/drafts/${draftFn.id}`, "PATCH", {
        expectedRevision: draftFn.revision,
        externalLinksAsFootnotes: true,
      }),
      { params: Promise.resolve({ id: draftFn.id }) }
    );
    assert.equal(patchRes.status, 200);
    const patched = ((await patchRes.json()) as { draft: { revision: number; externalLinksAsFootnotes: boolean } }).draft;
    assert.equal(patched.externalLinksAsFootnotes, true);

    const renderRes = await renderPost(
      makeReq("/api/render", "POST", {
        action: "render_markdown",
        markdown: draftFn.markdown,
        themeId: draftFn.themeId,
        externalLinksAsFootnotes: true,
      })
    );
    assert.equal(renderRes.status, 200);
    const renderBody = (await renderRes.json()) as { html: string };
    assert.ok(renderBody.html.includes("参考链接"));
    assert.equal(renderBody.html.includes('href="https://example.org/docs"'), false);

    const prepOk = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "prepare",
        draftId: draftFn.id,
        expectedRevision: patched.revision,
        accountId: accNormal.id,
      })
    );
    assert.equal(prepOk.status, 200);
    const prepOkBody = (await prepOk.json()) as {
      operation: { operationId: string; snapshot: { sanitizedHtml: string; externalLinksAsFootnotes?: boolean } };
      validationErrors: string[];
    };
    assert.deepEqual(prepOkBody.validationErrors, []);
    assert.equal(prepOkBody.operation.snapshot.externalLinksAsFootnotes, true);
    assert.ok(prepOkBody.operation.snapshot.sanitizedHtml.includes("参考链接"));
    assert.equal(
      prepOkBody.operation.snapshot.sanitizedHtml.includes('href="https://example.org/docs"'),
      false
    );

    const execOk = await publishPost(
      makeReq("/api/publish", "POST", {
        action: "execute",
        operationId: prepOkBody.operation.operationId,
      })
    );
    assert.equal(execOk.status, 200);
    assert.equal(mockStats.wechatDraftAddCalls, 1);
  });
});
