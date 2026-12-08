"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const fingerprint = "a".repeat(64);
const otherFingerprint = "b".repeat(64);
const manifest = {
  schema: 1, version: "0.1.0-r1.2",
  file: "WechatNotionWorkbenchR1Test-0.1.0-r1.2-x64-Setup.exe",
  size: 42, sha256: "c".repeat(64),
};

test("Authenticode must be embedded, valid and from the fixed signer; formal verification requires a timestamp", () => {
  const { assertAuthenticode } = require("./windows-signature.cjs");
  const valid = {
    status: "Valid", type: "Authenticode", signerSha256: fingerprint, hasTimestamp: true,
    productVersion: manifest.version,
  };
  const policy = { signerSha256: fingerprint, productVersion: manifest.version };
  assert.doesNotThrow(() => assertAuthenticode(valid, policy));
  assert.throws(() => assertAuthenticode({ ...valid, status: "NotSigned" }, policy), /签名/);
  assert.throws(() => assertAuthenticode({ ...valid, signerSha256: otherFingerprint }, policy), /签名/);
  assert.throws(() => assertAuthenticode({ ...valid, type: "Catalog" }, policy), /签名/);
  assert.throws(() => assertAuthenticode({ ...valid, hasTimestamp: false }, policy), /时间戳/);
  assert.throws(() => assertAuthenticode(valid, { ...policy, signerSha256: undefined }), /签名/);
  assert.throws(() => assertAuthenticode({ ...valid, productVersion: "0.1.0-r1.1" }, policy), /版本/);
});

test("R1 is disabled without the packaged policy and cannot be activated outside the Sandbox account", (t) => {
  const { readR1Policy } = require("./signed-update-r1.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-r1-policy-"));
  t.after(() => { if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(dir); });
  assert.equal(readR1Policy(dir, "local-user"), null);
  const file = path.join(dir, "r1-update.json");
  fs.writeFileSync(file, JSON.stringify({ schema: 1, kind: "windows-sandbox", port: 41371, signerSha256: fingerprint }));
  assert.throws(() => readR1Policy(dir, "local-user"), /沙盒/);
  assert.equal(readR1Policy(dir, "WDAGUtilityAccount").origin, "http://127.0.0.1:41371");
  fs.writeFileSync(file, JSON.stringify({
    schema: 1, kind: "windows-sandbox", port: 41371, signerSha256: fingerprint, origin: "https://example.invalid"
  }));
  assert.throws(() => readR1Policy(dir, "WDAGUtilityAccount"), /格式/);
});

test("the sandbox feed cannot redirect installs to another file, channel or lower version", () => {
  const { pickCandidate } = require("./signed-update-r1.cjs");
  const update = pickCandidate(manifest, "0.1.0-r1.1");
  assert.equal(update.file, manifest.file);
  assert.equal(pickCandidate(manifest, "0.1.0-r1.2"), null);
  assert.equal(pickCandidate(manifest, "0.1.0-r1.3"), null);
  for (const change of [
    {file: "../setup.exe"}, {file: "https://example.invalid/update.exe"},
    {version: "0.1.0"}, {version: "0.2.0-r1.2"},
    {sha256: "xyz"}, {size: 768 * 1024 * 1024},
  ]) {
    assert.throws(() => pickCandidate({ ...manifest, ...change }, "0.1.0-r1.1"), /更新清单|版本/);
  }
});

test("cached installer bytes must still match declared length and SHA256 before verification or launch", async (t) => {
  const { assertArtifactBytes } = require("./signed-update-r1.cjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-r1-artifact-"));
  t.after(() => { if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(dir); });
  const file = path.join(dir, "fixture.exe");
  const data = Buffer.from("synthetic installer content");
  fs.writeFileSync(file, data);
  const good = { size: data.length, sha256: crypto.createHash("sha256").update(data).digest("hex") };
  await assert.doesNotReject(assertArtifactBytes(file, good));
  await assert.rejects(assertArtifactBytes(file, { ...good, size: 100 }), /大小/);
  await assert.rejects(assertArtifactBytes(file, { ...good, sha256: manifest.sha256 }), /校验/);
});

