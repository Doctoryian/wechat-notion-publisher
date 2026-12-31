"use strict";

const os = require("node:os");
const path = require("node:path");
const { prepareInstaller } = require("./installer-build.cjs");
const base = require("./builder.config.cjs");
const pkg = require("./package.json");
const { readDesktopRuntime } = require("./desktop-controls.cjs");
const { releaseProduct, releaseVersion, readReleasePolicy } = require("./release-update.cjs");

const here = path.dirname(require.resolve("./package.json"));
const sidebar = path.join(here, "installer-sidebar.bmp");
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
  extraMetadata: { description: releaseProduct.productName },
  // The R2 fixture signs in afterPack. Editing its PE afterwards would invalidate that signature.
  // Normal builds embed the same resource in the EXE and both NSIS executables, without signing.
  win: policy?.sandbox ? base.win : {
    ...base.win,
    signAndEditExecutable: true,
    signExecutable: false,
    icon: path.join(here, "workbench.ico"),
  },
  files: [...base.files.filter((name) => name !== "installed-credentials-smoke.cjs"), "release-update.cjs", "update-artifact.cjs", "windows-signature.cjs",
    ...(policy?.sandbox ? ["installed-credentials-smoke.cjs", "r1-installed-smoke.cjs"] : [])],
  afterPack: ({ appOutDir }) => {
    prepareInstaller(appOutDir, here, { manualSetup: runtime === "product" && profile.kind === "notify" });
  },
  nsis: {
    ...base.nsis,
    oneClick: false,
    // Our MUI directory page has an upgrade guard instead of a substring check.
    include: path.join(here, "installer.nsh"),
    installerLanguages: ["zh_CN"],
    allowElevation: false,
    packElevateHelper: false,
    runAfterFinish: true,
    // Keep the PE, shortcut, registry and upgrade identities stable.
    uninstallDisplayName: `${releaseProduct.productName} · 公众号写作工作台`,
    ...(!policy?.sandbox ? { installerSidebar: sidebar, uninstallerSidebar: sidebar } : {}),
    artifactName: `${releaseProduct.executableName}-\${version}-x64-Setup.exe`,
  },
};
