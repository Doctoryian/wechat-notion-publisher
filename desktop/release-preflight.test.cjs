"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash, generateKeyPairSync, sign } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { version } = require("../package.json");
const { createReleaseUpdater, fileName, manifestFile } = require("./release-update.cjs");
const { assertAuthenticode } = require("./windows-signature.cjs");

const repository = "Doctoryian/wechat-notion-publisher";
const commit = "e".repeat(40);
const signer = "b".repeat(64);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-release-preflight-"));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const bytes = Buffer.from("synthetic installer");
  const env = {
    WORKBENCH_RELEASE_INSTALLER: path.join(dir, fileName(version)),
    WORKBENCH_RELEASE_SHA256: sha256(bytes),
    WORKBENCH_RELEASE_SIGNER_SHA256: signer,
    WORKBENCH_RELEASE_SOURCE_COMMIT: commit,
    WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    WORKBENCH_RELEASE_MANIFEST: path.join(dir, manifestFile),
    WORKBENCH_RELEASE_NOTES: path.join(dir, "release.md"),
  };
  fs.writeFileSync(env.WORKBENCH_RELEASE_INSTALLER, bytes, { flag: "wx" });
  fs.writeFileSync(env.WORKBENCH_RELEASE_NOTES, "# 工作台 v" + version + " · Windows\n\n- 修复升级检查。\n", { flag: "wx" });
  t.after(() => {
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  });
  const deps = {
    readSourceCommit: () => commit,
    verifySignature(file, required) {
      assert.equal(file, env.WORKBENCH_RELEASE_INSTALLER);
      assert.deepEqual(required, { productVersion: version, productName: "Wechat Notion Workbench",
        signerSha256: signer, requireTimestamp: true });
      assertAuthenticode({ status: "Valid", type: "Authenticode", signerSha256: signer, hasTimestamp: true,
        productVersion: version, productName: "Wechat Notion Workbench" }, required);
    },
  };
  function writeManifest(payload, key = privateKey) {
    const signature = sign(null, Buffer.from(payload, "base64"), key).toString("base64");
    const document = JSON.stringify({ payload, signature });
    fs.writeFileSync(env.WORKBENCH_RELEASE_MANIFEST, document);
    return document;
  }
  return { env, deps, writeManifest, bytes };
}

test("staging pins the reviewed source, public key and original repository before packaging", async (t) => {
  const { preflight } = require("./release-preflight.cjs");
  const { env, deps } = fixture(t);
  const inputs = {
    WORKBENCH_RELEASE_REPOSITORY: repository.toUpperCase(),
    WORKBENCH_RELEASE_SOURCE_COMMIT: commit,
    WORKBENCH_RELEASE_SIGNER_SHA256: signer,
    WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY: env.WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY,
  };
  assert.deepEqual(await preflight("stage", inputs, deps), {
    status: "unsigned-for-signing", repository, version, sourceCommit: commit,
    signerSha256: signer, manifestKeySha256: sha256(Buffer.from(inputs.WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY, "base64")),
  });
  for (const [patch, rule] of [
    [{ WORKBENCH_RELEASE_REPOSITORY: repository + "-releases" }, /仓/],
    [{ WORKBENCH_RELEASE_SIGNER_SHA256: "0".repeat(64) }, /指纹/],
    [{ WORKBENCH_RELEASE_SIGNER_SHA256: undefined }, /SIGNER_SHA256/],
    [{ WORKBENCH_RELEASE_SOURCE_COMMIT: "f".repeat(40) }, /提交/],
    [{ WORKBENCH_RELEASE_VERSION: "1.0.0-preview" }, /版本/],
    [{ WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY: "bad" }, /公钥/],
  ]) await assert.rejects(preflight("stage", { ...inputs, ...patch }, deps), rule);
});

test("only the staged product may embed GitHub; neither product build includes sandbox helpers", (t) => {
  const { env } = fixture(t);
  const manifestPublicKey = env.WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY;
  const profile = { schema: 1, kind: "github", repository, manifestPublicKey };
  const approved = sha256(Buffer.from(manifestPublicKey, "base64"));
  function load(release, keyHash, product = true) {
    const script = [
      "Object.assign(require(process.argv[1]), JSON.parse(process.argv[2]));",
      "const { files, publish, appId, nsis } = require(process.argv[3]);",
      "process.stdout.write(JSON.stringify({ files, publish, appId, nsis }));",
    ].join("\n");
    const pkg = { name: "wechat-notion-workbench", version, workbenchRelease: release };
    if (product) pkg.workbenchRuntime = "product";
    return spawnSync(process.execPath, ["-e", script, require.resolve("./package.json"), JSON.stringify(pkg),
      require.resolve("./builder.release.config.cjs")], { encoding: "utf8", windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, WX_RELEASE_STAGE_KEY_SHA256: keyHash } });
  }
  for (const result of [load(profile, approved), load({ schema: 1, kind: "disabled" }), load({ schema: 1, kind: "notify" })]) {
    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(result.stdout);
    assert.equal(config.publish, null);
    assert.equal(config.nsis.perMachine, false);
    assert.equal(config.nsis.packElevateHelper, false);
    assert.equal(config.appId, "com.wechatnotion.workbench");
    assert.ok(config.files.includes("release-update.cjs"));
    assert.ok(!config.files.some((name) => /smoke|r1-|preflight/.test(name)));
  }
  for (const result of [load(profile), load(profile, "c".repeat(64)), load(profile, approved, false),
    load({ schema: 1, kind: "notify" }, undefined, false), load({ schema: 1, kind: "notify", repository }),
    load({ ...profile, repository: repository + "-releases" }, approved)]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /配置|仓|staging|product/i);
  }
});

test("the signing handoff never creates a live profile or a manifest; the signed result passes the actual client", async (t) => {
  const { preflight } = require("./release-preflight.cjs");
  const { env, deps, writeManifest, bytes } = fixture(t);
  const plan = await preflight("plan", env, { ...deps, verifySignature: () => assert.fail("must not sign") });
  assert.equal(plan.status, "awaiting-authenticode");
  assert.equal(plan.repository, repository);
  assert.equal(plan.requireTimestamp, true);
  assert.equal(plan.sha256, sha256(bytes));
  assert.equal(plan.payload, undefined);
  const pending = await preflight("prepare", env, deps);
  assert.equal(pending.status, "awaiting-manifest-signature");
  assert.equal(fs.existsSync(env.WORKBENCH_RELEASE_MANIFEST), false);
  const document = writeManifest(pending.payload);
  const checked = await preflight("check", env, deps);
  assert.equal(checked.status, "local-check-only");
  assert.equal(checked.sourceCommit, commit);
  assert.equal(checked.sha256, sha256(bytes));
  assert.equal(checked.notesSha256, sha256(fs.readFileSync(env.WORKBENCH_RELEASE_NOTES)));
  assert.equal(checked.manifestSha256, sha256(document));
  assert.ok(!JSON.stringify(checked).includes(env.WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY));
  const client = createReleaseUpdater({ kind: "github", schema: 1, repository,
    manifestPublicKey: env.WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY }, "local", {
    request: (url) => new globalThis.Response(url.endsWith(manifestFile) ? document : bytes),
    verifyExecutable: (_file, required) => assert.equal(required.signerSha256, signer),
  });
  const candidate = await client.check("0.0.0");
  assert.equal(candidate.sourceCommit, commit);
  assert.equal(candidate.repository, repository.toLowerCase());
  const staged = await client.download(candidate);
  t.after(() => client.discard(staged));
  assert.equal(client.sandbox, false);
});

test("preflight rejects a mismatched source, target, installer identity, signature or public key", async (t) => {
  const { preflight } = require("./release-preflight.cjs");
  const { env, deps } = fixture(t);
  for (const [patch, rule] of [
    [{ WORKBENCH_RELEASE_SOURCE_COMMIT: "e".repeat(7) }, /提交/],
    [{ WORKBENCH_RELEASE_SOURCE_COMMIT: "f".repeat(40) }, /提交/],
    [{ WORKBENCH_RELEASE_REPOSITORY: repository + "-releases" }, /仓/],
    [{ WORKBENCH_RELEASE_VERSION: "0.0.1" }, /版本/],
    [{ WORKBENCH_RELEASE_INSTALLER: "another.exe" }, /文件名/],
    [{ WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY: "bad" }, /公钥/],
    [{ WORKBENCH_RELEASE_SIGNER_SHA256: "0".repeat(64) }, /指纹/],
    [{ WORKBENCH_RELEASE_SHA256: "c".repeat(64) }, /摘要/],
  ]) {
    await assert.rejects(preflight("plan", { ...env, ...patch }, deps), rule);
  }
  for (const mode of ["prepare", "check"]) {
    await assert.rejects(preflight(mode, env, { ...deps,
      verifySignature: () => { throw new Error("拒绝无时间戳的签名"); } }), /时间戳/);
    await assert.rejects(preflight(mode, env, { ...deps,
      readSourceCommit: () => { throw new Error("源码工作区不干净"); } }), /源码/);
  }
});

test("a valid Ed25519 signature cannot substitute another installer, signer, repo or source revision", async (t) => {
  const { preflight } = require("./release-preflight.cjs");
  const { env, deps, writeManifest } = fixture(t);
  const { payload } = await preflight("prepare", env, deps);
  const info = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  for (const patch of [{ sha256: "a".repeat(64) }, { signerSha256: "d".repeat(64) },
    { size: info.size + 1 }, { sourceCommit: "d".repeat(40) }, { repository: "Doctoryian/other" },
    { version: "9.9.9", file: fileName("9.9.9") }]) {
    writeManifest(Buffer.from(JSON.stringify({ ...info, ...patch })).toString("base64"));
    await assert.rejects(preflight("check", env, deps), /清单/);
  }
  writeManifest(payload, generateKeyPairSync("ed25519").privateKey);
  await assert.rejects(preflight("check", env, deps), /清单签名/);
  fs.writeFileSync(env.WORKBENCH_RELEASE_MANIFEST, "x".repeat(8193));
  await assert.rejects(preflight("check", env, deps), /清单/);
  writeManifest(payload);
  for (const notes of ["# v" + version, "# v" + version + "0\n- 错版", "# v" + version + "-beta\n- 预览"]) {
    fs.writeFileSync(env.WORKBENCH_RELEASE_NOTES, notes);
    await assert.rejects(preflight("check", env, deps), /发行说明/);
  }
});

test("the local CLI fails closed without revealing environment values, file paths or unknown arguments", () => {
  for (const args of [["stage"], ["check"], ["plan", "DO-NOT-PRINT"]]) {
    const result = spawnSync(process.execPath, [require.resolve("./release-preflight.cjs"), ...args], {
      encoding: "utf8", windowsHide: true, env: {
        SystemRoot: process.env.SystemRoot, WORKBENCH_RELEASE_INSTALLER: "DO-NOT-PRINT.exe",
        WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY: "DO-NOT-PRINT", GITHUB_TOKEN: "DO-NOT-PRINT",
      },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /DO-NOT-PRINT/);
    assert.match(result.stderr, args.length === 1 ? /WORKBENCH_RELEASE_SIGNER_SHA256/ : /用法/);
  }
});
