"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readR1Policy } = require("./signed-update-r1.cjs");
const { runWindowsPowerShell, verifyExecutable } = require("./windows-signature.cjs");

const releaseFixture = require("./package.json").workbenchRelease?.kind === "windows-sandbox";
const base = releaseFixture ? require("./builder.release.config.cjs") : require("./builder.config.cjs");
const here = path.dirname(module.filename);
const signerSha256 = releaseFixture ? process.env.WX_R2_SIGNER_SHA256 :
  readR1Policy(here, os.userInfo().username)?.signerSha256;
const thumbprint = process.env.WX_R1_SIGNER_THUMBPRINT;
const root = path.dirname(here);
const outDir = path.resolve(process.env.WX_R1_OUTPUT || "");
const allowed = path.join(root, "packages") + path.sep;
if (os.userInfo().username !== "WDAGUtilityAccount" || !/^[a-f0-9]{64}$/i.test(signerSha256 ?? "") ||
    !/^[a-f0-9]{40}$/i.test(thumbprint ?? "") ||
    !outDir.toLowerCase().startsWith(allowed.toLowerCase())) {
  throw new Error("Fixture signing requires a temporary Sandbox certificate and an owned output directory.");
}
const exeName = releaseFixture ? base.executableName : "WechatNotionWorkbenchR1Test";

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
  verifyExecutable(binary, { signerSha256, requireTimestamp: false });
}

const sandboxApp = releaseFixture ? base : {
  ...base,
  appId: "local.evidence.wechatnotion.r1test",
  productName: "Wechat Notion Workbench R1 Test",
  executableName: exeName,
  files: [...base.files, "windows-signature.cjs", "update-artifact.cjs", "signed-update-r1.cjs", "r1-installed-smoke.cjs"],
  extraResources: [...base.extraResources, { from: path.join(here, "r1-update.json"), to: "r1-update.json" }],
  nsis: { ...base.nsis, artifactName: `${exeName}-\${version}-x64-Setup.exe` },
};

module.exports = {
  ...sandboxApp,
  directories: { output: outDir },
  // The verified preview uses signAndEditExecutable=false with the cached, offline toolchain.
  // Sign the main executable after the packager edits its ASAR-integrity resource.
  afterPack: async (context) => {
    await sandboxApp.afterPack?.(context);
    sign(path.join(context.appOutDir, exeName + ".exe"));
  },
  win: {
    ...base.win,
    signtoolOptions: { signingHashAlgorithms: ["sha256"], sign: ({ path: file }) => sign(file) },
  },
};

