"use strict";

const { createHash, createPublicKey, verify: verifyManifestSignature } = require("node:crypto");
const { TextDecoder } = require("node:util");
const { verifyExecutable: nativeVerify } = require("./windows-signature.cjs");
const { maxInstallerSize, assertArtifactBytes, stageArtifact, removeStagedArtifact,
  runInstaller: nativeInstaller } = require("./update-artifact.cjs");

const releaseProduct = Object.freeze({
  repository: "Doctoryian/wechat-notion-publisher",
  appId: "com.wechatnotion.workbench",
  packageName: "wechat-notion-workbench",
  productName: "Wechat Notion Workbench",
  executableName: "WechatNotionWorkbench",
  dataDirectory: "WechatNotionWorkbench",
});
const manifestFile = "workbench-update.json";
const github = "https://github.com";
const assetOrigins = new Set(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"]);
const redirects = new Set([301, 302, 303, 307, 308]);
const manifestLimit = 8192;

const isHex = (value, length) => typeof value === "string" && value.length === length && !/[^a-f0-9]/i.test(value);
const hasKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const fileName = (version) => releaseProduct.executableName + "-" + version + "-x64-Setup.exe";

function releaseVersion(value) {
  if (typeof value !== "string" || value.length > 17 || value.trim() !== value ||
      !/^(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})$/.test(value)) return null;
  const parts = value.split(".").map(Number);
  return parts.every((part) => part <= 65535) ? parts : null;
}

function readBase64(value) {
  if (typeof value !== "string" || !value) return null;
  const bytes = Buffer.from(value, "base64");
  return bytes.toString("base64") === value ? bytes : null;
}

// Only GitHub's owner/repository pair is case-insensitive. Reject non-ASCII
// before folding so Unicode lookalikes cannot become a trusted identifier.
function repositoryId(value) {
  if (typeof value !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value)) return null;
  return value.toLowerCase();
}

function readReleasePolicy(profile, username) {
  const sandbox = profile?.kind === "windows-sandbox";
  if (profile?.schema === 1 && profile.kind === "disabled" && hasKeys(profile, ["schema", "kind"])) return null;
  if (profile?.schema === 1 && profile.kind === "notify" && hasKeys(profile, ["schema", "kind"])) {
    return Object.freeze({ notifyOnly: true });
  }
  if (sandbox && (process.platform !== "win32" || username !== "WDAGUtilityAccount")) {
    throw new Error("本机升级测试包只允许在 Windows 沙盒内运行。");
  }
  const fields = ["schema", "kind", "repository", "manifestPublicKey"];
  if (sandbox) fields.push("port");
  const repository = repositoryId(profile?.repository);
  if (!hasKeys(profile, fields) || profile.schema !== 1 || (!sandbox && profile.kind !== "github") ||
      !repository ||
      (sandbox && (!Number.isInteger(profile.port) || profile.port < 1024 || profile.port > 65535))) {
    throw new Error("桌面发行配置无效。");
  }
  let publicKey;
  try {
    const key = readBase64(profile.manifestPublicKey);
    if (key?.length !== 44) throw new Error("Invalid Ed25519 SPKI length");
    publicKey = createPublicKey({ key, type: "spki", format: "der" });
    if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 public key");
  } catch (error) {
    throw new Error("发行配置的更新清单公钥无效。", { cause: error });
  }
  return Object.freeze({
    sandbox, repository, publicKey,
    manifestKeySha256: createHash("sha256").update(profile.manifestPublicKey, "base64").digest("hex"),
    origin: sandbox ? "http://127.0.0.1:" + profile.port : github,
  });
}

function parseJson(bytes) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error("更新清单不是有效的 UTF-8 JSON。", { cause: error });
  }
}

function verifyReleaseManifest(policy, bytes) {
  if (bytes.length > manifestLimit) throw new Error("更新清单超过大小限制。");
  const envelope = parseJson(bytes);
  if (!hasKeys(envelope, ["payload", "signature"])) throw new Error("更新清单必须带签名。");
  const payload = readBase64(envelope.payload);
  const signature = readBase64(envelope.signature);
  if (!payload || signature?.length !== 64 || !verifyManifestSignature(null, payload, policy.publicKey, signature)) {
    throw new Error("更新清单签名未通过。");
  }
  const info = parseJson(payload);
  if (!hasKeys(info, ["schema", "repository", "product", "version", "file", "size", "sha256", "signerSha256", "sourceCommit"]) ||
      info.schema !== 1 || repositoryId(info.repository) !== policy.repository || info.product !== releaseProduct.packageName ||
      !releaseVersion(info.version) || info.file !== fileName(info.version) || !Number.isSafeInteger(info.size) ||
      info.size < 1 || info.size > maxInstallerSize || !isHex(info.sha256, 64) ||
      !isHex(info.signerSha256, 64) || !isHex(info.sourceCommit, 40)) {
    throw new Error("更新清单的仓库、产品、版本、大小或摘要不符。");
  }
  return Object.freeze({ ...info, repository: policy.repository, sha256: info.sha256.toLowerCase(),
    signerSha256: info.signerSha256.toLowerCase(), sourceCommit: info.sourceCommit.toLowerCase() });
}

function nextAssetUrl(current, location, policy, manifest) {
  if (!location || policy.sandbox || current.origin !== github) return null;
  const next = new URL(location, current);
  if (next.protocol !== "https:" || next.username || next.password || next.hash) return null;
  if (assetOrigins.has(next.origin)) return next;
  if (next.origin !== github || next.search || location.includes("?") || location.includes("#")) return null;
  const [, owner, repo, ...route] = next.pathname.split("/");
  if (repositoryId(owner + "/" + repo) !== policy.repository) return null;
  const from = current.pathname.split("/").slice(3).join("/");
  // A same-repo canonical URL may change spelling, never the requested asset.
  if (route.join("/") === from && current.pathname !== next.pathname) return next;
  if (!manifest || from !== "releases/latest/download/" + manifestFile) return null;
  const [releases, download, tag, name] = route;
  return route.length === 4 && releases === "releases" && download === "download" &&
    tag.startsWith("v") && releaseVersion(tag.slice(1)) && name === manifestFile ? next : null;
}

async function getAsset(policy, route, timeout, request, manifest = false) {
  const signal = AbortSignal.timeout(timeout);
  let url = new URL(route, policy.origin);
  for (let hop = 0; hop <= 2; hop++) {
    const response = await request(url.href, { credentials: "omit", redirect: "manual", signal, cache: "no-store" });
    if (response.status === 200 && response.body) return response.body;
    if (response.body) await response.body.cancel();
    if (!redirects.has(response.status)) throw new Error("发行仓下载不可用；当前版本保持不变。");
    try {
      const next = nextAssetUrl(url, response.headers.get("location"), policy, manifest);
      if (next && hop < 2) {
        url = next;
        continue;
      }
    } catch (error) {
      throw new Error("更新下载重定向无效。", { cause: error });
    }
    throw new Error("更新下载重定向超出允许的发行仓或资源源站。");
  }
  throw new Error("更新下载重定向次数超限。");
}

function releasePage(version) {
  if (!releaseVersion(version)) throw new Error("发行版本无效。");
  return github + "/" + releaseProduct.repository + "/releases/tag/v" + version;
}

function isNewer(version, installed) {
  return version.map((part, i) => part - installed[i]).find((diff) => diff !== 0) > 0;
}

// Metadata is untrusted. Never pass a response URL, HTML or an installer capability to the window.
function createNotificationReader(request) {
  const api = "https://api.github.com/repos/" + releaseProduct.repository + "/releases/latest";
  return Object.freeze({
    canInstall: false,
    async check(installedVersion) {
      const installed = releaseVersion(installedVersion);
      if (!installed) throw new Error("当前版本不在正式更新版本范围。");
      const response = await request(api, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": releaseProduct.executableName },
        credentials: "omit", redirect: "error", signal: AbortSignal.timeout(8000), cache: "no-store",
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        throw new Error("暂时无法读取公开发行信息。");
      }
      const chunks = [];
      let size = 0;
      for await (const bytes of response.body) {
        size += bytes.length;
        if (size > 256 * 1024) throw new Error("发行信息过大。");
        chunks.push(bytes);
      }
      const info = parseJson(Buffer.concat(chunks));
      const version = typeof info?.tag_name === "string" && info.tag_name.startsWith("v") ? info.tag_name.slice(1) : "";
      const parts = releaseVersion(version);
      const name = fileName(version);
      const download = github + "/" + releaseProduct.repository + "/releases/download/v" + version + "/" + name;
      if (!parts || info.draft !== false || info.prerelease !== false || info.html_url !== releasePage(version) ||
          !Array.isArray(info.assets) || !info.assets.some((asset) => asset?.name === name && asset.state === "uploaded" &&
            asset.browser_download_url === download && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= maxInstallerSize)) {
        throw new Error("公开发行信息不完整或与本产品不符。");
      }
      if (!isNewer(parts, installed)) return null;
      const text = typeof info.body === "string" ? info.body.replace(/\r\n?/g, "\n")
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim() : "";
      const notes = text.length > 1200 ? text.slice(0, 1199).replace(/[\ud800-\udbff]$/, "") + "…" : text;
      return Object.freeze({ version, notes });
    },
  });
}

function createReleaseUpdater(profile, username, {
  request = fetch, verifyExecutable = nativeVerify, runInstaller = nativeInstaller,
} = {}) {
  const policy = readReleasePolicy(profile, username);
  if (!policy) return null;
  if (policy.notifyOnly) return createNotificationReader(request);
  const releases = "/" + policy.repository + "/releases/";
  const candidates = new WeakSet();
  const stagedUpdates = new WeakSet();
  async function verify(file, candidate) {
    await assertArtifactBytes(file, candidate);
    await verifyExecutable(file, {
      signerSha256: candidate.signerSha256, productName: releaseProduct.productName,
      productVersion: candidate.version, requireTimestamp: !policy.sandbox,
    });
  }
  return Object.freeze({
    sandbox: policy.sandbox,
    canInstall: true,
    origin: policy.origin,
    async check(installedVersion) {
      const installed = releaseVersion(installedVersion);
      if (!installed) throw new Error("当前版本不在正式更新版本范围。");
      const body = await getAsset(policy, releases + "latest/download/" + manifestFile, 8000, request, true);
      const chunks = [];
      let size = 0;
      for await (const chunk of body) {
        size += chunk.length;
        if (size > manifestLimit) throw new Error("更新清单超过大小限制。");
        chunks.push(chunk);
      }
      const candidate = verifyReleaseManifest(policy, Buffer.concat(chunks));
      const version = releaseVersion(candidate.version);
      if (!isNewer(version, installed)) return null;
      candidates.add(candidate);
      return candidate;
    },
    async download(candidate) {
      if (!candidates.has(candidate)) throw new Error("安装包需要已验签的更新清单。");
      const route = releases + "download/v" + candidate.version + "/" + candidate.file;
      const staged = await stageArtifact(candidate, () => getAsset(policy, route, 180000, request), verify);
      stagedUpdates.add(staged);
      return staged;
    },
    async launch(staged) {
      if (!stagedUpdates.has(staged)) throw new Error("安装包未通过下载验签。");
      await verify(staged.file, staged.candidate);
      await runInstaller(staged.file, { restart: !policy.sandbox });
    },
    async discard(staged) {
      if (stagedUpdates.delete(staged)) await removeStagedArtifact(staged.file);
    },
  });
}

module.exports = { releaseProduct, manifestFile, manifestLimit, fileName, releaseVersion, releasePage,
  readReleasePolicy, verifyReleaseManifest, createReleaseUpdater };
