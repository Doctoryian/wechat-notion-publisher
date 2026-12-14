"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { TextDecoder } = require("node:util");
const { version } = require("../package.json");
const { fileName, manifestFile, manifestLimit, readReleasePolicy, releaseProduct, releaseVersion, verifyReleaseManifest } =
  require("./release-update.cjs");
const { inspectCandidate, isSha256, localFile, verifyReleaseCandidate } = require("./verify-release-candidate.cjs");

// This tool is not packaged. It handles public verification inputs only.
const { repository } = releaseProduct;
const usage = "用法：node desktop/release-preflight.cjs stage|plan|prepare|check（仅读取本机发行配置）";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function readSourceCommit(root = path.resolve(path.dirname(module.filename), "..")) {
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0" };
  const git = (...args) => execFileSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
    cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000, windowsHide: true,
  }).trim();
  try {
    if (!fs.existsSync(path.join(root, ".git")) || git("status", "--porcelain=v1", "--untracked-files=normal") ||
        git("ls-files", "--others", "--ignored", "--exclude-standard", "--", "src", "tests", "public")) {
      throw new Error("Expected a clean Git checkout");
    }
    return git("rev-parse", "--verify", "HEAD");
  } catch (error) {
    throw new Error("无法核对源码：请在已锁定、没有未提交改动的 Git 工作区运行。", { cause: error });
  }
}

async function readInput(input, limit, label) {
  const { file, size } = await localFile(input, limit, label);
  try {
    const bytes = await fs.promises.readFile(file);
    if (bytes.length !== size) throw new Error("Input changed during verification");
    return bytes;
  } catch (error) {
    throw new Error("无法完整读取" + label + "。", { cause: error });
  }
}

async function checkNotes(input) {
  if (path.extname(input).toLowerCase() !== ".md") throw new Error("请提供 Markdown 发行说明。");
  const bytes = await readInput(input, 64 * 1024, "发行说明");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const [title, ...body] = text.split(/\r?\n/);
    if (!title.startsWith("# ") || !title.split(/\s+/).includes("v" + version) || !body.join("").trim()) {
      throw new Error("Missing release title or body");
    }
  } catch (error) {
    throw new Error("发行说明须为 UTF-8，首行标题单独标明 v" + version + "，且正文不能为空。", { cause: error });
  }
  return digest(bytes);
}

async function preflight(mode, env, { verifySignature, readSourceCommit: getCommit = readSourceCommit } = {}) {
  if (!["stage", "plan", "prepare", "check"].includes(mode)) throw new Error(usage);
  const required = ["SIGNER_SHA256", "SOURCE_COMMIT", "MANIFEST_PUBLIC_KEY"];
  if (mode !== "stage") required.push("INSTALLER", "SHA256");
  if (mode === "check") required.push("MANIFEST", "NOTES");
  const missing = required.map((key) => "WORKBENCH_RELEASE_" + key).filter((key) => !env[key]);
  if (missing.length) throw new Error("缺少本机发行参数：" + missing.join("、"));
  const input = {
    installer: env.WORKBENCH_RELEASE_INSTALLER, version, sha256: env.WORKBENCH_RELEASE_SHA256,
    signerSha256: env.WORKBENCH_RELEASE_SIGNER_SHA256,
  };
  if (!releaseVersion(version) || (env.WORKBENCH_RELEASE_VERSION ?? version) !== version) {
    throw new Error("版本与项目正式版本不符。");
  }
  if (!isSha256(input.signerSha256)) throw new Error("预期发布者证书的 SHA-256 指纹无效。");
  const policy = readReleasePolicy({
    schema: 1, kind: "github", repository: env.WORKBENCH_RELEASE_REPOSITORY ?? repository,
    manifestPublicKey: env.WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY,
  });
  if (policy.repository !== repository.toLowerCase()) throw new Error("目标不是已确认的 GitHub 发行仓。");
  const sourceCommit = env.WORKBENCH_RELEASE_SOURCE_COMMIT.toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(sourceCommit) || /^0+$/.test(sourceCommit) || sourceCommit !== getCommit()) {
    throw new Error("源码提交与已锁定的完整 Git 提交号不符。");
  }

  if (mode === "stage") {
    return { status: "unsigned-for-signing", repository, version, sourceCommit,
      signerSha256: input.signerSha256.toLowerCase(), manifestKeySha256: policy.manifestKeySha256 };
  }
  if (path.basename(input.installer) !== fileName(version)) throw new Error("安装包文件名与正式产品或版本不符。");
  const artifact = mode === "plan" ? await inspectCandidate(input) : await verifyReleaseCandidate(input, verifySignature);
  const info = {
    schema: 1, repository: policy.repository, product: releaseProduct.packageName,
    version, file: artifact.file, size: artifact.size, sha256: artifact.sha256,
    signerSha256: input.signerSha256.toLowerCase(), sourceCommit,
  };
  const summary = { repository, version, sourceCommit, file: info.file, size: info.size, sha256: info.sha256 };
  if (mode === "plan") {
    return { ...summary, status: "awaiting-authenticode", digestAlgorithm: "SHA256", requireTimestamp: true };
  }
  if (mode === "prepare") {
    // The external signer must sign the decoded bytes, not the base64 string.
    const payload = Buffer.from(JSON.stringify(info), "utf8").toString("base64");
    return { ...summary, status: "awaiting-manifest-signature", payload };
  }
  if (path.basename(env.WORKBENCH_RELEASE_MANIFEST) !== manifestFile) throw new Error("更新清单文件名不符。");
  const bytes = await readInput(env.WORKBENCH_RELEASE_MANIFEST, manifestLimit, "更新清单");
  const signed = verifyReleaseManifest(policy, bytes);
  if (Object.keys(info).some((field) => info[field] !== signed[field])) {
    throw new Error("已签名清单与本机安装包、发布者或源码提交不符。");
  }
  const notesSha256 = await checkNotes(env.WORKBENCH_RELEASE_NOTES);
  return { ...summary, status: "local-check-only", manifestSha256: digest(bytes), notesSha256 };
}

if (require.main === module) {
  const mode = process.argv.length === 3 ? process.argv[2] : null;
  preflight(mode, process.env)
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error("本机发行预检未通过：", error.message);
      process.exitCode = 1;
    });
}

module.exports = { preflight, readSourceCommit };
