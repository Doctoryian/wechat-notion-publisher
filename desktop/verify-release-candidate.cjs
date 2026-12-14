"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { releaseVersion, releaseProduct } = require("./release-update.cjs");
const { assertArtifactBytes, maxInstallerSize } = require("./update-artifact.cjs");
const { verifyExecutable } = require("./windows-signature.cjs");

const isSha256 = (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value) && !/^0+$/.test(value);

async function localFile(input, limit, label) {
  if (typeof input !== "string" || !input || /^[\\/]{2}/.test(input)) throw new Error("请选择本机的" + label + "。");
  const file = path.resolve(input);
  if (file.startsWith("\\\\") || file.slice(path.parse(file).root.length).includes(":")) {
    throw new Error("请选择本机的" + label + "。");
  }
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new Error("文件类型或大小不符");
    return { file, size: stat.size };
  } catch (error) {
    throw new Error("无法读取本机" + label + "；需要大小符合限制的非空普通文件。", { cause: error });
  }
}

async function inspectCandidate({ installer, version, sha256, signerSha256 }) {
  if (!releaseVersion(version)) {
    throw new Error("请输入三段数字组成的正式版本号（例如 0.1.0），不接受测试版本。");
  }
  if (!isSha256(sha256)) throw new Error("需要独立提供安装包的 SHA-256 摘要（64 位十六进制）。");
  if (!isSha256(signerSha256)) throw new Error("需要独立提供预期发布者证书的 SHA-256 指纹（64 位十六进制）。");
  if (typeof installer !== "string" || path.extname(installer).toLowerCase() !== ".exe") {
    throw new Error("请选择本机的 .exe 安装包。");
  }
  const { file, size } = await localFile(installer, maxInstallerSize, ".exe 安装包");
  const artifact = { version, file: path.basename(file), size, sha256: sha256.toLowerCase() };
  try {
    await assertArtifactBytes(file, artifact);
  } catch (error) {
    throw new Error("无法读取安装包或安装包摘要不匹配。", { cause: error });
  }
  return artifact;
}

async function verifyReleaseCandidate(input, verifySignature = verifyExecutable) {
  const artifact = await inspectCandidate(input);
  const file = path.resolve(input.installer);
  await verifySignature(file, {
    signerSha256: input.signerSha256.toLowerCase(), productVersion: artifact.version,
    productName: releaseProduct.productName, requireTimestamp: true,
  });
  try {
    await assertArtifactBytes(file, artifact);
  } catch (error) {
    throw new Error("签名检查期间安装包完整性发生变化。", { cause: error });
  }
  return { status: "passed", ...artifact };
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

module.exports = { inspectCandidate, isSha256, localFile, verifyReleaseCandidate };
