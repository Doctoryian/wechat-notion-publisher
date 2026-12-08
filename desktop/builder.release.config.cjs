"use strict";

const os = require("node:os");
const base = require("./builder.config.cjs");
const pkg = require("./package.json");
const { readDesktopRuntime } = require("./desktop-controls.cjs");
const { releaseProduct, releaseVersion, readReleasePolicy } = require("./release-update.cjs");

const profile = pkg.workbenchRelease;
if (pkg.name !== releaseProduct.packageName || !releaseVersion(pkg.version) ||
    !["disabled", "windows-sandbox"].includes(profile?.kind)) {
  throw new Error("Use the local release-candidate packer; a live release channel is not authorized.");
}
readDesktopRuntime(pkg);
const policy = readReleasePolicy(profile, os.userInfo().username);
if (policy && process.env.WX_R1_SANDBOX_OFFLINE !== "1") {
  throw new Error("The local upgrade fixture requires an offline Windows Sandbox.");
}

module.exports = {
  ...base,
  appId: releaseProduct.appId,
  productName: releaseProduct.productName,
  executableName: releaseProduct.executableName,
  files: [...base.files.filter((name) => name !== "installed-credentials-smoke.cjs"), "release-update.cjs", "update-artifact.cjs", "windows-signature.cjs",
    ...(policy ? ["installed-credentials-smoke.cjs", "r1-installed-smoke.cjs"] : [])],
  nsis: { ...base.nsis, artifactName: `${releaseProduct.executableName}-\${version}-x64-Setup.exe` },
};
