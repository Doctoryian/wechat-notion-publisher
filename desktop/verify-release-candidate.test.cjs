"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { assertAuthenticode } = require("./windows-signature.cjs");

const signerSha256 = "a".repeat(64);
const version = "0.1.0";
const productName = "Wechat Notion Workbench";
const signedMetadata = {
  status: "Valid", type: "Authenticode", signerSha256, hasTimestamp: true, productVersion: version, productName,
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-release-check-"));
  const installer = path.join(dir, "Synthetic Workbench Setup.exe");
  const content = "synthetic release candidate";
  fs.writeFileSync(installer, content, { flag: "wx" });
  t.after(() => {
    fs.unlinkSync(installer);
    fs.rmdirSync(dir);
  });
  return { installer, version, signerSha256, sha256: createHash("sha256").update(content).digest("hex") };
}

test("checks the bytes and the pinned Windows signature before reporting success", async (t) => {
  const { verifyReleaseCandidate } = require("./verify-release-candidate.cjs");
  const artifact = fixture(t);
  const result = await verifyReleaseCandidate({
    ...artifact, sha256: artifact.sha256.toUpperCase(), signerSha256: signerSha256.toUpperCase(),
  }, (file, required) => {
    assert.equal(file, artifact.installer);
    assert.deepEqual(required, { signerSha256, productVersion: version, productName, requireTimestamp: true });
    assertAuthenticode(signedMetadata, required);
  });
  assert.deepEqual(result, {
    status: "passed", version, file: path.basename(artifact.installer), sha256: artifact.sha256,
    size: fs.statSync(artifact.installer).size,
  });
});

test("rejects altered bytes before trusting any signature", async (t) => {
  const { verifyReleaseCandidate } = require("./verify-release-candidate.cjs");
  const artifact = fixture(t);
  fs.writeFileSync(artifact.installer, "changed bytes for verification");
  await assert.rejects(verifyReleaseCandidate(artifact, () => {
    assert.fail("should not reach Windows signature verification");
  }), /摘要/);
});

test("rejects missing or malformed fingerprints, a trial version and non-EXE inputs", async (t) => {
  const { verifyReleaseCandidate } = require("./verify-release-candidate.cjs");
  const artifact = fixture(t);
  const unreachable = () => assert.fail("should not reach Windows signature verification");
  await assert.rejects(verifyReleaseCandidate({ ...artifact, signerSha256: "" }, unreachable), /发布者.*指纹/);
  await assert.rejects(verifyReleaseCandidate({ ...artifact, sha256: "a".repeat(64) + "\n" }, unreachable), /SHA-256/);
  await assert.rejects(verifyReleaseCandidate({ ...artifact, version: "0.1.0-r1.2" }, unreachable), /正式版本/);
  await assert.rejects(verifyReleaseCandidate({ ...artifact, version: "0.1.65536" }, unreachable), /正式版本/);
  await assert.rejects(verifyReleaseCandidate({ ...artifact, signerSha256: "0".repeat(64) }, unreachable), /指纹/);
  await assert.rejects(verifyReleaseCandidate({ ...artifact, installer: path.dirname(artifact.installer) }, unreachable), /本机.*\.exe/);
  await assert.rejects(verifyReleaseCandidate({ ...artifact, installer: path.join(path.dirname(artifact.installer), "missing.exe") }, unreachable), /无法读取/);
});

test("requires an embedded trusted signature, the right publisher, a timestamp and the exact product version", async (t) => {
  const { verifyReleaseCandidate } = require("./verify-release-candidate.cjs");
  const artifact = fixture(t);
  for (const [invalid, message] of [
    [{ status: "NotSigned" }, /签名/],
    [{ status: "NotTrusted" }, /签名/],
    [{ type: "Catalog" }, /签名/],
    [{ signerSha256: "b".repeat(64) }, /签名/],
    [{ hasTimestamp: false }, /时间戳/],
    [{ productVersion: "0.1.1" }, /版本/],
    [{ productName: "Wechat Notion Workbench Credentials Preview" }, /产品/],
  ]) {
    await assert.rejects(verifyReleaseCandidate(artifact, (_file, required) => {
      assertAuthenticode({ ...signedMetadata, ...invalid }, required);
    }), message);
  }
});

test("a file replaced during Windows verification cannot yield a success receipt", async (t) => {
  const { verifyReleaseCandidate } = require("./verify-release-candidate.cjs");
  const artifact = fixture(t);
  await assert.rejects(verifyReleaseCandidate(artifact, (file) => {
    fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size));
  }), /完整性|摘要/);
});

test("the CLI exits nonzero and does not print a passing receipt on invalid input", () => {
  const result = spawnSync(process.execPath, [require.resolve("./verify-release-candidate.cjs")], { encoding: "utf8" });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /用法/);
});
