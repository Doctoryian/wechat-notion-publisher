import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-pub-phase3-"));
process.env.APP_ISOLATED_TEST = "1";
process.env.APP_DATA_DIR = tempDataDir;
process.env.APP_ALLOWED_MOCK_ORIGINS = "";
delete process.env.APP_LOCAL_API_TOKEN;

import { GET as v1DraftsGet, POST as v1DraftsPost } from "../src/app/api/v1/drafts/route";
import { GET as v1OpsGet } from "../src/app/api/v1/operations/route";
import { POST as v1PublishPost } from "../src/app/api/v1/publish/route";
import { POST as v1RenderPost } from "../src/app/api/v1/render/route";
import { saveImageBufferAsAsset } from "../src/lib/assets";
import { closeDbForTest, upsertWechatAccount } from "../src/lib/db";
import { revokeLocalApiToken, rotateLocalApiToken } from "../src/lib/local-api-auth";
import { clearIsolatedSecretsForTest } from "../src/lib/secret-store";
import { clearWechatTokenCache } from "../src/lib/wechat";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d646420000000049454e44ae426082",
  "hex"
);

let apiToken = "";
let mockWechat: http.Server;
let mockOrigin = "";
const stats = {
  uploadCalls: 0,
  draftAddCalls: 0,
  failInlineUpload: false,
  draftAddTimeout: false,
};

function makeV1Req(
  urlPath: string,
  method: "GET" | "POST",
  opts: { token?: string | null; body?: unknown; host?: string } = {}
): NextRequest {
  const headers: Record<string, string> = {
    host: opts.host ?? "127.0.0.1:3000",
  };
  const tok = opts.token === undefined ? apiToken : opts.token;
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(`http://127.0.0.1:3000${urlPath}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

before(async () => {
  apiToken = rotateLocalApiToken();

  mockWechat = http.createServer((req, res) => {
    const url = req.url ?? "";
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (url.startsWith("/cgi-bin/stable_token")) {
        res.end(JSON.stringify({ access_token: "v1_mock_tok", expires_in: 7200 }));
        return;
      }
      if (url.startsWith("/cgi-bin/material/add_material")) {
        stats.uploadCalls += 1;
        res.end(JSON.stringify({ media_id: "v1_mock_thumb" }));
        return;
      }
      if (url.startsWith("/cgi-bin/media/uploadimg")) {
        stats.uploadCalls += 1;
        if (stats.failInlineUpload) {
          res.end(JSON.stringify({ errcode: 40005, errmsg: "bad image" }));
          return;
        }
        res.end(JSON.stringify({ url: "https://mmbiz.qpic.cn/v1/ok.png" }));
        return;
      }
      if (url.startsWith("/cgi-bin/draft/add")) {
        stats.draftAddCalls += 1;
        if (stats.draftAddTimeout) {
          res.statusCode = 502;
          res.end("<html>gateway timeout</html>");
          return;
        }
        res.end(JSON.stringify({ media_id: `v1_draft_${stats.draftAddCalls}` }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "unhandled" }));
    });
  });

  await new Promise<void>((resolve) => mockWechat.listen(0, "127.0.0.1", () => resolve()));
  const addr = mockWechat.address();
  assert.ok(addr && typeof addr !== "string");
  mockOrigin = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => mockWechat.close(() => resolve()));
  revokeLocalApiToken();
  closeDbForTest();
  clearIsolatedSecretsForTest();
  clearWechatTokenCache();
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

describe("三期: OpenCode / 本地脚本受保护 API 边界与状态机复用", () => {
  it("强制 Bearer 鉴权、拒绝 URL 传密钥、拒绝非回环 Host，轮换令牌后旧令牌立即失效", async () => {
    // Missing token -> 401
    const noAuth = await v1DraftsGet(makeV1Req("/api/v1/drafts", "GET", { token: null }));
    assert.equal(noAuth.status, 401);

    // Token in URL query -> 400
    const queryTok = await v1DraftsGet(
      makeV1Req(`/api/v1/drafts?token=${apiToken}`, "GET", { token: apiToken })
    );
    assert.equal(queryTok.status, 400);

    // Non-loopback host -> 403
    const badHost = await v1DraftsGet(
      makeV1Req("/api/v1/drafts", "GET", { host: "evil.example:3000" })
    );
    assert.equal(badHost.status, 403);

    // Valid token -> 200
    const ok = await v1DraftsGet(makeV1Req("/api/v1/drafts", "GET"));
    assert.equal(ok.status, 200);

    // Rotate token -> old token immediately gets 401
    const oldToken = apiToken;
    apiToken = rotateLocalApiToken();
    const stale = await v1DraftsGet(makeV1Req("/api/v1/drafts", "GET", { token: oldToken }));
    assert.equal(stale.status, 401);
    const fresh = await v1DraftsGet(makeV1Req("/api/v1/drafts", "GET", { token: apiToken }));
    assert.equal(fresh.status, 200);
  });

  it("调用方无法跳过确认与账号核对；R01 硬门槛与防重放及超时查单完全复用", async () => {
    process.env.APP_ALLOWED_MOCK_ORIGINS = mockOrigin;
    process.env.APP_MOCK_WECHAT_BASE_URL = mockOrigin;
    stats.uploadCalls = 0;
    stats.draftAddCalls = 0;
    stats.failInlineUpload = false;
    stats.draftAddTimeout = false;

    const acc = upsertWechatAccount({
      name: "脚本目标号",
      appId: "wx_v1_acc",
      appSecret: "sec_v1_acc",
    });
    const cover = saveImageBufferAsAsset({ buffer: TINY_PNG, sourceType: "local_upload" });
    const inlineImg = saveImageBufferAsAsset({ buffer: TINY_PNG, sourceType: "local_upload" });

    // Create draft & render via /api/v1
    const createRes = await v1DraftsPost(
      makeV1Req("/api/v1/drafts", "POST", {
        body: {
          title: "OpenCode 脚本测试稿",
          coverAssetId: cover.id,
          markdown: `# 标题\n\n![插图](asset://${inlineImg.id})`,
        },
      })
    );
    assert.equal(createRes.status, 201);
    const { draft } = (await createRes.json()) as { draft: { id: string; revision: number } };

    const renderRes = await v1RenderPost(
      makeV1Req("/api/v1/render", "POST", {
        body: { draftId: draft.id, expectedRevision: draft.revision },
      })
    );
    assert.equal(renderRes.status, 200);

    // Prepare publish
    const prepRes = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "prepare",
          draftId: draft.id,
          expectedRevision: draft.revision,
          accountId: acc.id,
        },
      })
    );
    assert.equal(prepRes.status, 200);
    const { operation } = (await prepRes.json()) as {
      operation: { operationId: string };
    };
    assert.equal(stats.uploadCalls, 0);
    assert.equal(stats.draftAddCalls, 0);

    // 1. Attempt execute WITHOUT userConfirmed: true -> 400, 0 uploads, 0 draft/add
    const noConfirm = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "execute",
          operationId: operation.operationId,
          confirmAccountId: acc.id,
        },
      })
    );
    assert.equal(noConfirm.status, 400);
    assert.equal(stats.uploadCalls, 0);
    assert.equal(stats.draftAddCalls, 0);

    // 2. Attempt execute WITH wrong confirmAccountId -> 400, 0 uploads, 0 draft/add
    const wrongAcc = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "execute",
          operationId: operation.operationId,
          userConfirmed: true,
          confirmAccountId: "wx_wrong_id",
        },
      })
    );
    assert.equal(wrongAcc.status, 400);
    assert.equal(stats.uploadCalls, 0);
    assert.equal(stats.draftAddCalls, 0);

    // 3. R01 via /api/v1/publish: inline image fails -> draft/add MUST be called 0 times!
    stats.failInlineUpload = true;
    const imgFailRes = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "execute",
          operationId: operation.operationId,
          userConfirmed: true,
          confirmAccountId: acc.id,
        },
      })
    );
    assert.equal(imgFailRes.status, 200);
    const imgFailBody = (await imgFailRes.json()) as { operation: { status: string } };
    assert.equal(imgFailBody.operation.status, "asset_failed");
    assert.equal(stats.draftAddCalls, 0);

    // 4. Valid confirm -> creates draft ONCE; replay same operationId returns duplicate: true with 0 new draft/add!
    stats.failInlineUpload = false;
    const prep2Res = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "prepare",
          draftId: draft.id,
          expectedRevision: draft.revision,
          accountId: acc.id,
        },
      })
    );
    const { operation: op2 } = (await prep2Res.json()) as {
      operation: { operationId: string };
    };
    const execOk = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "execute",
          operationId: op2.operationId,
          userConfirmed: true,
          confirmAccountId: acc.id,
        },
      })
    );
    assert.equal(execOk.status, 200);
    assert.equal(stats.draftAddCalls, 1);

    const replayRes = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "execute",
          operationId: op2.operationId,
          userConfirmed: true,
          confirmAccountId: acc.id,
        },
      })
    );
    const replayBody = (await replayRes.json()) as { duplicate: boolean };
    assert.equal(replayBody.duplicate, true);
    assert.equal(stats.draftAddCalls, 1);

    // 5. Query operation status via GET /api/v1/operations?operationId=...
    const queryOp = await v1OpsGet(
      makeV1Req(`/api/v1/operations?operationId=${op2.operationId}`, "GET")
    );
    assert.equal(queryOp.status, 200);
    const queryBody = (await queryOp.json()) as { operation: { wechatDraftId: string } };
    assert.equal(queryBody.operation.wechatDraftId, "v1_draft_1");

    // 6. Timeout / gateway error enters pending_verification (never auto-retries) and requires explicit reconcile
    stats.draftAddTimeout = true;
    const prep3Res = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "prepare",
          draftId: draft.id,
          expectedRevision: draft.revision,
          accountId: acc.id,
        },
      })
    );
    assert.equal(prep3Res.status, 200);
    const { operation: op3 } = (await prep3Res.json()) as {
      operation: { operationId: string };
    };
    const timeoutExec = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "execute",
          operationId: op3.operationId,
          userConfirmed: true,
          confirmAccountId: acc.id,
          confirmCreateNewDraft: true,
        },
      })
    );
    assert.equal(timeoutExec.status, 200);
    const timeoutBody = (await timeoutExec.json()) as { operation: { status: string } };
    assert.equal(timeoutBody.operation.status, "pending_verification");
    assert.equal(stats.draftAddCalls, 2);

    // Invalid reconcile action must be rejected (400)
    const badReconcile = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "reconcile",
          operationId: op3.operationId,
          reconcileAction: "invalid_action",
        },
      })
    );
    assert.equal(badReconcile.status, 400);

    // Valid reconcile preserves status === "pending_verification" while recording reconciliation
    const okReconcile = await v1PublishPost(
      makeV1Req("/api/v1/publish", "POST", {
        body: {
          action: "reconcile",
          operationId: op3.operationId,
          reconcileAction: "acknowledge_risk_allow_new",
          riskAcknowledged: true,
          note: "已在微信后台人工核对未生成草稿",
        },
      })
    );
    assert.equal(okReconcile.status, 200);
    const okReconcileBody = (await okReconcile.json()) as {
      operation: { status: string; reconciliationAction: string };
    };
    assert.equal(okReconcileBody.operation.status, "pending_verification");
    assert.equal(okReconcileBody.operation.reconciliationAction, "acknowledged_risk_allow_new");
  });
});
