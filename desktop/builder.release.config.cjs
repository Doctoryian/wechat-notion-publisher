"use strict";

const os = require("node:os");
const base = require("./builder.config.cjs");
const pkg = require("./package.json");
const { readDesktopRuntime } = require("./desktop-controls.cjs");
const { releaseProduct, releaseVersion, readReleasePolicy } = require("./release-update.cjs");

const profile = pkg.workbenchRelease;
if (pkg.name !== releaseProduct.packageName || !releaseVersion(pkg.version)) {
  throw new Error("Expected a stable workbench product and version.");
}
const runtime = readDesktopRuntime(pkg);
const policy = readReleasePolicy(profile, os.userInfo().username);
if (policy?.sandbox && process.env.WX_R1_SANDBOX_OFFLINE !== "1") {
  throw new Error("The local upgrade fixture requires an offline Windows Sandbox.");
}
if (profile.kind === "github" && (runtime !== "product" ||
    policy.repository !== releaseProduct.repository.toLowerCase() ||
    policy.manifestKeySha256 !== process.env.WX_RELEASE_STAGE_KEY_SHA256)) {
  throw new Error("GitHub staging requires the reviewed product, repository and manifest key.");
}

module.exports = {
  ...base,
  appId: releaseProduct.appId,
  productName: releaseProduct.productName,
  executableName: releaseProduct.executableName,
  files: [...base.files.filter((name) => name !== "installed-credentials-smoke.cjs"), "release-update.cjs", "update-artifact.cjs", "windows-signature.cjs",
    ...(policy?.sandbox ? ["installed-credentials-smoke.cjs", "r1-installed-smoke.cjs"] : [])],
  // The per-user installer does not need an elevation helper.
  nsis: { ...base.nsis, packElevateHelper: false, artifactName: `${releaseProduct.executableName}-\${version}-x64-Setup.exe` },
};
