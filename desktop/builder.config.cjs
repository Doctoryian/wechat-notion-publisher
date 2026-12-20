const path = require("node:path");
const { electronVersion } = require("./runtime-inputs.json");
const root = path.dirname(path.dirname(module.filename));

module.exports = {
  appId: "local.evidence.wechatnotion.credentials",
  productName: "Wechat Notion Workbench Credentials Preview",
  executableName: "WechatNotionWorkbenchCredentialsPreview",
  electronVersion,
  electronDist: path.join(root, "downloads"),
  directories: { output: path.join(root, "dist") },
  asar: true,
  files: ["main.cjs", "desktop-controls.cjs", "windows-integration.cjs", "preload.cjs", "tray-icon.png", "installed-credentials-smoke.cjs", "package.json"],
  npmRebuild: false,
  extraResources: [
    { from: path.join(root, "payload", "workbench"), to: "workbench", filter: ["**/*"] },
    // Electron Builder omits nested node_modules by default; this is the traced production tree.
    { from: path.join(root, "payload", "workbench", "node_modules"), to: "workbench/node_modules", filter: ["**/*"] },
    { from: path.join(root, "payload", "node"), to: "node", filter: ["node.exe", "LICENSE"] },
  ],
  win: { target: [{ target: "nsis", arch: ["x64"] }], signAndEditExecutable: false },
  nsis: {
    oneClick: true,
    perMachine: false,
    artifactName: `WechatNotionWorkbenchCredentialsPreview-\${version}-x64-Setup.exe`,
    runAfterFinish: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    deleteAppDataOnUninstall: false,
  },
  publish: null,
};
