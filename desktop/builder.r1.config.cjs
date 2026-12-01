"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const base = require("./builder.config.cjs");
const { readR1Policy } = require("./signed-update-r1.cjs");
const { runWindowsPowerShell, verifyExecutable } = require("./windows-signature.cjs");

const packaged = readR1Policy(__dirname, os.userInfo().username);
const thumbprint = process.env.WX_R1_SIGNER_THUMBPRINT;
const root = path.dirname(__dirname);
const outDir = path.resolve(process.env.WX_R1_OUTPUT || "");
const allowed = path.join(root, "packages") + path.sep;
if (!packaged || !/^[a-f0-9]{40}$/i.test(thumbprint ?? "") ||
    !outDir.toLowerCase().startsWith(allowed.toLowerCase())) {
  throw new Error("R1 signing requires a temporary Sandbox certificate and an owned output directory.");
}
const exeName = "WechatNotionWorkbenchR1Test";

function sign(file) {
  const binary = fs.realpathSync(file);
  if (!binary.toLowerCase().startsWith((outDir + path.sep).toLowerCase()) ||
      !binary.toLowerCase().endsWith(".exe")) {
    throw new Error("R1 signer refuses files outside its package output.");
  }
  runWindowsPowerShell([
    "$c=Get-Item -LiteralPath ('Cert:\\CurrentUser\\My\\'+$env:WX_R1_SIGNER_THUMBPRINT);",
    "$r=Set-AuthenticodeSignature -LiteralPath $env:WX_R1_SIGNATURE_TARGET -Certificate $c -HashAlgorithm SHA256 -IncludeChain Signer;",
    "if($r.Status.ToString() -ne 'Valid'){throw 'Sandbox signing did not validate'};",
  ].join(" "), { WX_R1_SIGNER_THUMBPRINT: thumbprint, WX_R1_SIGNATURE_TARGET: binary }, 90000);
  verifyExecutable(binary, { signerSha256: packaged.signerSha256, requireTimestamp: false });
}

module.exports = {
  ...base,
  appId: "local.evidence.wechatnotion.r1test",
  productName: "Wechat Notion Workbench R1 Test",
  executableName: exeName,
  directories: { output: outDir },
  files: [...base.files, "windows-signature.cjs", "signed-update-r1.cjs", "r1-installed-smoke.cjs"],
  extraResources: [...base.extraResources, { from: path.join(__dirname, "r1-update.json"), to: "r1-update.json" }],
  // The verified preview uses signAndEditExecutable=false with the cached, offline toolchain.
  // Sign the main executable after the packager edits its ASAR-integrity resource.
  afterPack: ({ appOutDir }) => sign(path.join(appOutDir, exeName + ".exe")),
  win: {
    ...base.win,
    signtoolOptions: { signingHashAlgorithms: ["sha256"], sign: ({ path: file }) => sign(file) },
  },
  nsis: { ...base.nsis, artifactName: `${exeName}-\${version}-x64-Setup.exe` },
};
