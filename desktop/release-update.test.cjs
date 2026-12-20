"use strict";

const assert = require("node:assert/strict");
const { createHash, generateKeyPairSync, sign } = require("node:crypto");
const fs = require("node:fs");
const test = require("node:test");
const { assertAuthenticode } = require("./windows-signature.cjs");

test("the correct publisher and version cannot authorize a different Windows product", () => {
  const signerSha256 = "a".repeat(64);
  const result = {
    status: "Valid", type: "Authenticode", signerSha256, hasTimestamp: true,
    productVersion: "1.2.3", productName: "Another product from the same publisher",
  };
  const required = { signerSha256, productVersion: "1.2.3", productName: "Wechat Notion Workbench" };
  assert.throws(() => assertAuthenticode(result, required), /产品/);
  assert.doesNotThrow(() => assertAuthenticode({ ...result, productName: required.productName }, required));
});

const repository = "fixture/workbench-releases";
const leaf = "b".repeat(64);
const rotated = "c".repeat(64);
const bytes = Buffer.from("isolated synthetic installer bytes");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const profile = { schema: 1, kind: "github", repository,
  manifestPublicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") };
const originalPayload = {
  schema: 1, repository, product: "wechat-notion-workbench", version: "1.2.3",
  file: "WechatNotionWorkbench-1.2.3-x64-Setup.exe", size: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"), signerSha256: leaf,
  sourceCommit: "a".repeat(40),
};
const latest = "https://github.com/" + repository + "/releases/latest/download/workbench-update.json";
const tagged = "https://github.com/" + repository + "/releases/download/v1.2.3/";

const repoUrl = "https://github.com/Doctoryian/wechat-notion-publisher/releases";
const notification = { schema: 1, kind: "notify" };
const published = {
  tag_name: "v0.10.0", draft: false, prerelease: false, html_url: repoUrl + "/tag/v0.10.0",
  body: "## 新版\r\n写稿\u202e更顺畅\u0000\n" + "好".repeat(3000),
  assets: [{ name: "WechatNotionWorkbench-0.10.0-x64-Setup.exe", state: "uploaded", size: 1000,
    browser_download_url: repoUrl + "/download/v0.10.0/WechatNotionWorkbench-0.10.0-x64-Setup.exe" }],
};

test("notify uses one fixed unauthenticated request, plain notes and no installer capability", async () => {
  const { createReleaseUpdater, releasePage } = require("./release-update.cjs");
  let calls = 0;
  const client = createReleaseUpdater(notification, "local", {
    request(url, options) {
      calls++;
      assert.equal(url, "https://api.github.com/repos/Doctoryian/wechat-notion-publisher/releases/latest");
      assert.equal(options.redirect, "error");
      assert.equal(options.credentials, "omit");
      assert.ok(options.signal instanceof AbortSignal);
      assert.deepEqual(Object.keys(options.headers).sort(), ["Accept", "User-Agent"]);
      return globalThis.Response.json(published);
    },
    runInstaller: () => assert.fail("must never install"),
  });
  assert.equal(calls, 0);
  assert.equal(client.canInstall, false);
  for (const name of ["download", "launch", "discard"]) assert.equal(client[name], undefined);
  const candidate = await client.check("0.9.9");
  assert.equal(calls, 1);
  assert.equal(candidate.version, "0.10.0");
  assert.ok(candidate.notes.startsWith("## 新版\n写稿更顺畅\n"));
  assert.ok(candidate.notes.length <= 1200);
  assert.deepEqual(Object.keys(candidate).sort(), ["notes", "version"]);
  assert.equal(releasePage(candidate.version), published.html_url);
  assert.throws(() => releasePage("../x"));
  assert.equal(await client.check("0.10.0"), null);
  assert.equal(await client.check("1.0.0"), null);
  await assert.rejects(client.check("dev"), /版本/);
  assert.equal(calls, 3);
});

test("notify fails closed for incomplete releases, bad URLs, oversized data, redirects and rate limits", async () => {
  const { createReleaseUpdater } = require("./release-update.cjs");
  assert.throws(() => createReleaseUpdater({ ...notification, repository }, "local"), /配置/);
  const fake = { ...published.assets[0], browser_download_url: "https://example.invalid/file.exe" };
  const cases = [{ tag_name: "v0.10.0-beta" }, { tag_name: "v0.10.0\n" }, { draft: true }, { prerelease: true },
    { assets: [] }, { assets: [fake] }, { assets: [{ ...published.assets[0], state: "open" }] },
    { html_url: "https://example.invalid/fake" }, { body: "a".repeat(300000) }];
  for (const reply of [...cases.map((patch) => globalThis.Response.json({ ...published, ...patch })),
    globalThis.Response.redirect("https://other.invalid"), new globalThis.Response(null, { status: 403 }), new globalThis.Response("bad json")]) {
    const client = createReleaseUpdater(notification, "local", { request: () => reply });
    await assert.rejects(client.check("0.3.0"));
  }
});

function envelope(fields = {}, untrustedKey = false) {
  const payload = Buffer.from(JSON.stringify({ ...originalPayload, ...fields }));
  const key = untrustedKey ? generateKeyPairSync("ed25519").privateKey : privateKey;
  return JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, key).toString("base64") });
}

function fixture(t, { fields = {}, document = envelope(fields), installer = bytes, signer, timestamp = true } = {}) {
  const { createReleaseUpdater } = require("./release-update.cjs");
  const requests = [];
  const signatures = [];
  let installs = 0;
  const updater = createReleaseUpdater(profile, "local-user", {
    request: (url, options) => {
      requests.push(url);
      assert.equal(options.credentials, "omit");
      assert.equal(options.headers, undefined);
      if (url === latest) return new globalThis.Response(document);
      if (url === tagged + originalPayload.file) return new globalThis.Response(installer);
      assert.fail("unexpected request: " + url);
    },
    verifyExecutable: (file, required) => {
      signatures.push(required);
      assert.equal(required.requireTimestamp, true);
      assertAuthenticode({
        status: "Valid", type: "Authenticode", productVersion: originalPayload.version,
        productName: "Wechat Notion Workbench", signerSha256: signer ?? leaf, hasTimestamp: timestamp,
      }, required);
      assert.ok(fs.existsSync(file));
    },
    runInstaller: (file, options) => { assert.ok(fs.existsSync(file)); assert.equal(options.restart, true); installs++; },
  });
  return { ...updater, requests, signatures, installs: () => installs,
    async stage(candidate) {
      const staged = await updater.download(candidate);
      t.after(() => updater.discard(staged));
      return staged;
    } };
}

test("disabled builds have no updater, and a sandbox policy cannot be used outside the guest", () => {
  const { createReleaseUpdater } = require("./release-update.cjs");
  const noTransport = { request: () => assert.fail("a disabled/invalid profile cannot reach the network") };
  assert.equal(createReleaseUpdater({ schema: 1, kind: "disabled" }, "local", noTransport), null);
  assert.throws(() => createReleaseUpdater({
    ...profile, kind: "windows-sandbox", port: 32001,
  }, "local", noTransport), /沙盒/);
  for (const patch of [{ origin: "http://127.0.0.1" }, { repository: "fixture/../elsewhere" },
    { manifestPublicKey: Buffer.from("invalid key").toString("base64") }]) {
    assert.throws(() => createReleaseUpdater({ ...profile, ...patch }, "local", noTransport), /配置|公钥/);
  }
});

test("rejects unsigned, tampered, and wrong-repository manifests before requesting any installer", async (t) => {
  const changed = JSON.parse(envelope());
  changed.payload = Buffer.from(JSON.stringify({ ...originalPayload, signerSha256: rotated })).toString("base64");
  for (const document of [JSON.stringify(originalPayload), envelope({}, true), JSON.stringify(changed),
    envelope({ repository: "unrelated/repository" }), envelope({ file: "../other.exe" }),
    envelope({ size: 512 * 1024 * 1024 + 1 }), envelope({ sourceCommit: "" }),
    envelope({ version: "1.2.3-preview" }), "x".repeat(9000)]) {
    const client = fixture(t, { document });
    await assert.rejects(() => client.check("1.2.2"), /清单|签名|大小|版本/);
    assert.deepEqual(client.requests, [latest]);
    assert.equal(client.installs(), 0);
  }
});

test("only a numerically newer stable version may be staged", async (t) => {
  const client = fixture(t);
  assert.equal(await client.check("1.2.3"), null);
  assert.equal(await client.check("1.10.0"), null);
  await assert.rejects(() => client.check("1.2.3-preview"), /版本/);
  await assert.rejects(() => client.download({ ...originalPayload }), /清单/);
  const candidate = await client.check("1.2.2");
  assert.equal(candidate.version, "1.2.3");
  assert.ok(Object.isFrozen(candidate));
  const staged = await client.stage(candidate);
  await client.launch(staged);
  assert.equal(client.signatures.length, 2);
  assert.equal(client.installs(), 1);
});

test("the original manifest key can authorize a new Windows certificate, not vice versa", async (t) => {
  const approved = fixture(t, { fields: { signerSha256: rotated }, signer: rotated });
  await approved.launch(await approved.stage(await approved.check("1.2.2")));
  assert.equal(approved.signatures[0].signerSha256, rotated);
  assert.equal(approved.installs(), 1);
  const unapproved = fixture(t, { signer: rotated });
  await assert.rejects(unapproved.download(await unapproved.check("1.2.2")), /发布者/);
  assert.equal(unapproved.installs(), 0);
  const noTimestamp = fixture(t, { timestamp: false });
  await assert.rejects(noTimestamp.download(await noTimestamp.check("1.2.2")), /时间戳/);
  assert.equal(noTimestamp.installs(), 0);
});

test("truncated, oversized, changed, and post-download tampered installers never launch", async (t) => {
  for (const installer of [bytes.subarray(1), Buffer.concat([bytes, bytes]), Buffer.alloc(bytes.length)]) {
    const client = fixture(t, { installer });
    await assert.rejects(client.download(await client.check("1.2.2")), /大小|校验/);
    assert.equal(client.signatures.length, 0);
    assert.equal(client.installs(), 0);
  }
  const client = fixture(t);
  const staged = await client.stage(await client.check("1.2.2"));
  fs.writeFileSync(staged.file, Buffer.alloc(bytes.length));
  await assert.rejects(client.launch(staged), /校验/);
  assert.equal(client.installs(), 0);
});

test("GitHub redirects remain pinned to the release repository and allowed asset origins", async () => {
  const { createReleaseUpdater } = require("./release-update.cjs");
  const cdn = "https://release-assets.githubusercontent.com/synthetic-asset?fixture=1";
  const paths = [latest, tagged + "workbench-update.json", cdn];
  const requested = [];
  const client = createReleaseUpdater(profile, "local", {
    request(url, options) {
      const step = requested.length;
      requested.push(url);
      assert.equal(options.redirect, "manual");
      assert.equal(options.credentials, "omit");
      assert.equal(url, paths[step]);
      return step < 2 ? globalThis.Response.redirect(paths[step + 1]) : new globalThis.Response(envelope());
    },
  });
  assert.equal((await client.check("1.2.2")).version, "1.2.3");
  assert.deepEqual(requested, paths);
  for (const location of ["https://github.com/unrelated/repo/releases/download/v1.2.3/workbench-update.json",
    "http://release-assets.githubusercontent.com/insecure", "https://release-assets.githubusercontent.com.evil.invalid/a",
    "https://placeholder@release-assets.githubusercontent.com/a", "blob:https://release-assets.githubusercontent.com/fixture",
    tagged + "another.json"]) {
    let count = 0;
    const hostile = createReleaseUpdater(profile, "local", {
      request: () => {
        assert.equal(++count, 1, "invalid redirect must not be followed");
        return globalThis.Response.redirect(location);
      },
    });
    await assert.rejects(hostile.check("1.2.2"), /重定向/);
  }
});

test("mixed-case GitHub identity works across configuration, signed bytes and both download redirects", async (t) => {
  const { createReleaseUpdater } = require("./release-update.cjs");
  const configured = "Doctoryian/wechat-notion-publisher";
  const canonical = configured.toLowerCase();
  const mixedTag = tagged.replace(repository, "Doctoryian/Wechat-Notion-Publisher");
  const paths = [
    latest.replace(repository, canonical), mixedTag + "workbench-update.json",
    "https://release-assets.githubusercontent.com/Manifest?x=Signature",
    tagged.replace(repository, canonical) + originalPayload.file, mixedTag + originalPayload.file,
    "https://objects.githubusercontent.com/Installer?x=Signature",
  ];
  const requests = [];
  const client = createReleaseUpdater({ ...profile, repository: configured }, "local", {
    request(url, options) {
      const step = requests.length;
      assert.equal(url, paths[step]);
      requests.push(url);
      assert.equal(options.redirect, "manual");
      if (step === 2) return new globalThis.Response(envelope({ repository: configured.toUpperCase() }));
      if (step === 5) return new globalThis.Response(bytes);
      return globalThis.Response.redirect(paths[step + 1]);
    },
    verifyExecutable: (_file, required) => assert.equal(required.signerSha256, leaf),
  });
  const candidate = await client.check("1.2.2");
  assert.equal(candidate.repository, canonical);
  const staged = await client.download(candidate);
  t.after(() => client.discard(staged));
  assert.deepEqual(requests, paths);
});

test("only owner and repository ignore ASCII case; routes, names and signed bytes stay exact", async () => {
  const { readReleasePolicy, createReleaseUpdater } = require("./release-update.cjs");
  for (const invalid of [" Fixture/repo", "fixture/repo\n", "K/repo", "a/Ｆ", "x/%2e", "a/b/c", "a/.."]) {
    assert.throws(() => readReleasePolicy({ ...profile, repository: invalid }), /配置/);
  }
  const recased = JSON.parse(envelope());
  recased.payload = Buffer.from(JSON.stringify({ ...originalPayload, repository: repository.toUpperCase() })).toString("base64");
  const forged = createReleaseUpdater(profile, "local", { request: () => new globalThis.Response(JSON.stringify(recased)) });
  await assert.rejects(forged.check("1.0.0"), /签名/);
  const at = tagged.replace(repository, repository.toUpperCase());
  const file = "workbench-update.json";
  for (const location of [
    at + file.toUpperCase(), at.replace("releases/", "Releases/") + file, at + file + "?token=no",
    at.replace("FIXTURE", "%46IXTURE") + file, at.replace("FIXTURE", "FIXTURE2") + file,
    at.replace("RELEASES/", "RELEASES-extra/") + file, at.replace("/v1", "/V1") + file, at + file + "/extra",
  ]) {
    const client = createReleaseUpdater(profile, "local", { request: (url) => {
      assert.equal(url, latest, "invalid redirect must not be followed");
      return globalThis.Response.redirect(location);
    } });
    await assert.rejects(client.check("1.0.0"), /重定向/);
  }
  for (const location of [at + originalPayload.file.toLowerCase(), at.replace("1.2.3", "1.2.4") + originalPayload.file,
    at.replace("FIXTURE", "other") + originalPayload.file, at + originalPayload.file + "#extra"]) {
    const client = createReleaseUpdater(profile, "local", { request: (url) => {
      if (url === latest) return new globalThis.Response(envelope());
      assert.equal(url, tagged + originalPayload.file);
      return globalThis.Response.redirect(location);
    } });
    await assert.rejects(client.download(await client.check("1.0.0")), /重定向/);
  }
});
