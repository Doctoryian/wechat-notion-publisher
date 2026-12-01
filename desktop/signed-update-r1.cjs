"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { verifyExecutable } = require("./windows-signature.cjs");

const limit = 512 * 1024 * 1024;
const digestPattern = /^[0-9a-f]{64}$/i;
const r1Version = /^0\.1\.0-r1\.([1-9][0-9]{0,5})$/;

function readR1Policy(resources, username) {
  const file = path.join(resources, "r1-update.json");
  if (!fs.existsSync(file)) return null;
  if (username !== "WDAGUtilityAccount") throw new Error("R1 测试版本只允许在 Windows 沙盒内运行。");
  if (fs.statSync(file).size > 2048) throw new Error("R1 更新配置格式无效。");
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Object.keys(parsed ?? {}).sort().join(",") !== "kind,port,schema,signerSha256" ||
      parsed.schema !== 1 || parsed.kind !== "windows-sandbox" ||
      !Number.isInteger(parsed.port) || parsed.port < 1024 || parsed.port > 65535 ||
      !digestPattern.test(parsed.signerSha256 ?? "")) {
    throw new Error("R1 更新配置格式无效。");
  }
  return Object.freeze({ origin: "http://127.0.0.1:" + parsed.port, signerSha256: parsed.signerSha256 });
}

function pickCandidate(info, installed) {
  const current = r1Version.exec(installed);
  const target = typeof info?.version === "string" ? r1Version.exec(info.version) : null;
  if (!current || !target || info.schema !== 1 ||
      info.file !== ("WechatNotionWorkbenchR1Test-" + info.version + "-x64-Setup.exe") ||
      !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > limit ||
      !digestPattern.test(info.sha256 ?? "")) {
    throw new Error("更新清单格式、文件或版本无效。");
  }
  if (Number(target[1]) <= Number(current[1])) return null;
  return Object.freeze({ version: info.version, file: info.file, size: info.size, sha256: info.sha256.toLowerCase() });
}

async function getResponse(policy, route, timeout) {
  const response = await fetch(policy.origin + route, {
    redirect: "error", signal: AbortSignal.timeout(timeout), cache: "no-store",
  });
  if (response.ok && response.body) return response;
  if (response.body) await response.body.cancel();
  throw new Error("本机测试更新源不可用；当前版本保持不变。");
}

async function checkR1(policy, installed) {
  const response = await getResponse(policy, "/latest.json", 4000);
  let count = 0;
  const data = [];
  for await (const part of response.body) {
    count += part.length;
    if (count > 4096) throw new Error("更新清单超过限制。");
    data.push(part);
  }
  return pickCandidate(JSON.parse(Buffer.concat(data).toString("utf8")), installed);
}

async function assertArtifactBytes(file, candidate) {
  const state = await fs.promises.lstat(file);
  if (!state.isFile() || state.isSymbolicLink() || state.size !== candidate.size) {
    throw new Error("安装包大小或文件类型不符。");
  }
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== candidate.sha256) throw new Error("安装包完整性校验失败。");
}

async function assertVerifiedUpdate(file, candidate, policy) {
  await assertArtifactBytes(file, candidate);
  verifyExecutable(file, { signerSha256: policy.signerSha256,
    productVersion: candidate.version, requireTimestamp: false }); // Temporary signer, R1 Sandbox only.
}

async function downloadR1(policy, candidate) {
  const response = await getResponse(policy, "/signed/" + candidate.file, 180000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-r1-download-"));
  const file = path.join(dir, candidate.file);
  let count = 0;
  const bound = new Transform({
    transform(bytes, _encoding, done) {
      count += bytes.length;
      if (count > candidate.size) done(new Error("更新安装包超过声明大小。"));
      else done(null, bytes);
    },
  });
  // Artifacts and rejected partials are confined to the disposable guest.
  await pipeline(response.body, bound, fs.createWriteStream(file, { flags: "wx" }));
  await assertVerifiedUpdate(file, candidate, policy);
  return Object.freeze({ file, candidate });
}

async function launchR1(update, policy) {
  await assertVerifiedUpdate(update.file, update.candidate, policy);
  await new Promise((resolve, reject) => {
    const installer = spawn(update.file, ["/S", "--updated"], { detached: true, stdio: "ignore", windowsHide: true });
    installer.once("error", reject);
    installer.once("spawn", () => { installer.unref(); resolve(); });
  });
}

module.exports = { readR1Policy, pickCandidate, assertArtifactBytes, checkR1, downloadR1, launchR1 };
