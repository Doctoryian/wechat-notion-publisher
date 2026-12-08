"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { verifyExecutable } = require("./windows-signature.cjs");

const isSha256 = (value) => typeof value === "string" && value.length === 64 && !/[^a-f0-9]/i.test(value);
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

async function verifyReleaseCandidate({ installer, version, sha256, signerSha256 }, verifySignature = verifyExecutable) {
  if (typeof version !== "string" || version.trim() !== version || !stableVersion.test(version)) {
    throw new Error("请输入三段数字组成的正式版本号（例如 0.1.0），不接受测试版本。");
  }
  if (!isSha256(sha256)) throw new Error("需要独立提供安装包的 SHA-256 摘要（64 位十六进制）。");
  if (!isSha256(signerSha256)) throw new Error("需要独立提供预期发布者证书的 SHA-256 指纹（64 位十六进制）。");
  if (typeof installer !== "string" || !installer) throw new Error("请选择本机的 .exe 安装包。");
  const file = path.resolve(installer);
  if (file.startsWith("\\\\") || path.extname(file).toLowerCase() !== ".exe") {
    throw new Error("请选择本机的 .exe 安装包。");
  }

  let actual;
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size === 0) throw new Error("不是非空普通文件");
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    actual = hash.digest("hex");
  } catch (error) {
    throw new Error("无法读取本机安装包；需要一个非空的普通文件。", { cause: error });
  }
  if (actual !== sha256.toLowerCase()) throw new Error("安装包摘要不匹配。");

  await verifySignature(file, {
    signerSha256: signerSha256.toLowerCase(), productVersion: version, requireTimestamp: true,
  });
  return { status: "passed", version, file: path.basename(file), sha256: actual };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 4) {
    console.error("用法：node desktop/verify-release-candidate.cjs <安装包> <版本> <安装包SHA-256> <发布者证书SHA-256>");
    process.exitCode = 1;
  } else {
    const [installer, version, sha256, signerSha256] = args;
    verifyReleaseCandidate({ installer, version, sha256, signerSha256 })
      .then((result) => console.log(JSON.stringify(result)))
      .catch((error) => {
        console.error("发行检查未通过：", error.message);
        process.exitCode = 1;
      });
  }
}

module.exports = { verifyReleaseCandidate };
