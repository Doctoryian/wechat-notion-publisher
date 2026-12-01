"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream");
const { setTimeout: delay } = require("node:timers/promises");
const { runWindowsPowerShell, verifyExecutable } = require("./windows-signature.cjs");

const root = path.dirname(__dirname);
const reports = path.join(root, "results");
const exeName = "WechatNotionWorkbenchR1Test";
const pkgName = "wechat-notion-workbench-r1-test";
const versions = ["0.1.0-r1.1", "0.1.0-r1.2"];
const node = path.join(root, "payload", "node", "node.exe");

function report(name, content) {
  fs.writeFileSync(path.join(reports, name), JSON.stringify(content, null, 2), { flag: "wx" });
}

function run(program, args, opts) {
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(path.join(reports, opts.log), "wx");
    let child;
    try {
      child = spawn(program, args, { cwd: __dirname, env: opts.env, windowsHide: true,
        stdio: ["ignore", fd, fd] });
    } finally {
      fs.closeSync(fd);
    }
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(opts.log + " timed out"));
    }, opts.timeout);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(opts.log + " exited " + code));
    });
  });
}

async function shaFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function createTestSigner(scratch) {
  // This is only executed under the offline Sandbox account checked by main() and the cmd launcher.
  return JSON.parse(runWindowsPowerShell([
    "$p=$env:WX_R1_CERT_DIR;",
    "$cert=New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Workbench R1 sandbox only' -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddDays(1);",
    "$cer=Join-Path $p 'signer.cer';",
    "Export-Certificate -Cert $cert -FilePath $cer | Out-Null;",
    "Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\\LocalMachine\\Root' | Out-Null;",
    "Add-Type -TypeDefinition 'public sealed class WkUnsigned { public static void Main() {} }' -OutputAssembly (Join-Path $p 'unsigned.exe') -OutputType ConsoleApplication;",
    "$h=[Security.Cryptography.SHA256]::Create();",
    "try {[pscustomobject]@{thumb=$cert.Thumbprint;sha=[BitConverter]::ToString($h.ComputeHash($cert.RawData)).Replace('-','')} | ConvertTo-Json -Compress} finally {$h.Dispose()}",
  ].join(" "), { WX_R1_CERT_DIR: scratch }, 90000));
}

async function build(version, signer, runtimeEnv) {
  const out = path.join(root, "packages", version);
  const filename = exeName + "-" + version + "-x64-Setup.exe";
  const manifestPath = path.join(__dirname, "package.json");
  const pkg = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  fs.writeFileSync(manifestPath, JSON.stringify({ ...pkg, name: pkgName, version }, null, 2));
  await run(node, ["node_modules/electron-builder/cli.js", "--config", "builder.r1.config.cjs",
    "--win", "nsis", "--x64", "--publish", "never"], {
    env: {
      ...runtimeEnv, WX_R1_SIGNER_THUMBPRINT: signer.thumb, WX_R1_OUTPUT: out,
      ELECTRON_BUILDER_CACHE: path.join(root, "cache", "electron-builder"),
      NPM_CONFIG_OFFLINE: "true", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false",
      TEMP: path.join(root, "build-tmp"), TMP: path.join(root, "build-tmp"),
    },
    log: version + "-build.log", timeout: 240000,
  });
  const installer = path.join(out, filename);
  const appDir = path.join(out, "win-unpacked");
  const executable = path.join(appDir, exeName + ".exe");
  const asar = path.join(appDir, "resources", "app.asar");
  verifyExecutable(installer, { signerSha256: signer.sha, productVersion: version, requireTimestamp: false });
  verifyExecutable(executable, { signerSha256: signer.sha, requireTimestamp: false });
  const release = { schema: 1, version, file: filename, size: fs.statSync(installer).size, sha256: await shaFile(installer) };
  return { installer, release, executableHash: await shaFile(executable), asarHash: await shaFile(asar) };
}

async function waitForInstalled(directory, next) {
  const file = path.join(directory, exeName + ".exe");
  const asar = path.join(directory, "resources", "app.asar");
  // NSIS writes its uninstaller after copying the app files. Matching app hashes
  // alone is not enough to say installation has finished.
  const uninstaller = path.join(directory, "Uninstall " + exeName + ".exe");
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(uninstaller) && await shaFile(asar) === next.asarHash &&
          await shaFile(file) === next.executableHash) return file;
    } catch (error) {
      if (!["ENOENT", "EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
    }
    await delay(750);
  }
  const matches = await Promise.allSettled([shaFile(file), shaFile(asar)]);
  throw new Error("NSIS did not finish installing " + next.release.version + ": " + JSON.stringify({
    executableMatches: matches[0].status === "fulfilled" && matches[0].value === next.executableHash,
    asarMatches: matches[1].status === "fulfilled" && matches[1].value === next.asarHash,
    uninstallerPresent: fs.existsSync(uninstaller),
  }));
}

async function main() {
  assert.equal(os.userInfo().username, "WDAGUtilityAccount");
  assert.equal(process.env.WX_R1_SANDBOX_OFFLINE, "1");
  assert.equal(root.toLowerCase(), "c:\\r1build");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wx-r1-signing-"));
  const signer = createTestSigner(scratch);
  const unsigned = path.join(scratch, "unsigned.exe");
  const unsignedSize = fs.statSync(unsigned).size;
  const unsignedHash = await shaFile(unsigned);
  fs.mkdirSync(path.join(root, "build-tmp"), { recursive: true });
  const allowedKeys = ["SystemRoot", "windir", "SystemDrive", "ComSpec", "OS", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    "ProgramData", "USERNAME", "USERDOMAIN", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PATHEXT", "TEMP", "TMP"];
  const guestEnv = Object.fromEntries(allowedKeys.flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
  guestEnv.Path = [path.dirname(node), path.join(root, "tools"), path.join(process.env.SystemRoot, "System32"),
    path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";");
  const installTemp = path.join(root, "install-tmp");
  fs.mkdirSync(installTemp);
  // Windows installers use TMP first. Node uses TEMP first, keeping the test DB,
  // DPAPI fixture and Chromium profile in the disposable Windows user profile.
  const appEnv = { ...guestEnv, TMP: installTemp, TEMP: os.tmpdir(),
    Path: path.join(process.env.SystemRoot, "System32") };
  const nativeTemp = runWindowsPowerShell("[IO.Path]::GetTempPath()", { TMP: appEnv.TMP, TEMP: appEnv.TEMP });
  assert.equal(path.resolve(nativeTemp), installTemp);
  const installed = path.join(root, "installed", pkgName);
  let first, second;
  let scene = "no-newer";
  let transferred = 0;
  const allowedScenes = new Set(["no-newer", "wrong-digest", "unsigned", "signed-release"]);
  const feed = http.createServer((req, res) => {
    const u = req.url || "";
    if (req.method === "POST" && u.startsWith("/fixture/") && allowedScenes.has(u.slice(9))) {
      scene = u.slice(9);
      res.writeHead(204).end();
    } else if (req.method === "GET" && u === "/latest.json" && first && second) {
      const metadata = scene === "no-newer" ? first.release : scene === "signed-release" ? second.release
        : { ...second.release, size: unsignedSize, sha256: scene === "unsigned" ? unsignedHash : "0".repeat(64) };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(metadata));
    } else if (req.method === "GET" && second && u === "/signed/" + second.release.file) {
      const file = scene === "signed-release" ? second.installer : unsigned;
      transferred++;
      res.writeHead(200, { "Content-Length": fs.statSync(file).size, "Content-Type": "application/octet-stream" });
      pipeline(fs.createReadStream(file), res, (error) => { if (error && !res.destroyed) res.destroy(error); });
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    feed.once("error", reject);
    feed.listen(0, "127.0.0.1", resolve);
  });
  try {
    fs.writeFileSync(path.join(__dirname, "r1-update.json"), JSON.stringify({
      schema: 1, kind: "windows-sandbox", port: feed.address().port, signerSha256: signer.sha,
    }), { flag: "wx" });
    first = await build(versions[0], signer, guestEnv);
    report("first-build.json", { ...first.release, embeddedTrustedSandboxSignature: true });
    second = await build(versions[1], signer, guestEnv);
    report("second-build.json", { ...second.release, embeddedTrustedSandboxSignature: true });

    // The second setup is launched by the app and must reuse this NSIS-registered path.
    await run(first.installer, ["/S", "/D=" + installed], { env: appEnv, log: "install-first.log", timeout: 90000 });
    const firstExe = await waitForInstalled(installed, first);
    verifyExecutable(firstExe, { signerSha256: signer.sha, requireTimestamp: false });
    const smokeRun = "--poc-smoke-run=r1-upgrade-" + randomBytes(12).toString("hex");
    const firstOutput = path.join(reports, "installed-first.json");
    await run(firstExe, ["--poc-smoke-result=" + firstOutput, smokeRun],
      { env: appEnv, log: "version-first.log", timeout: 180000 });
    const before = JSON.parse(fs.readFileSync(firstOutput, "utf8"));
    assert.equal(before.version, versions[0]);
    assert.equal(before.status, "passed");
    for (const item of ["rejects-wrong-digest-without-closing", "rejects-unsigned-without-closing",
      "update-refuses-to-close-an-unsaved-editor", "verified-installer-started-after-old-service-stopped"]) {
      assert.ok(before.checked.includes(item), "Missing first-launch check " + item);
    }
    const secondExe = await waitForInstalled(installed, second);
    verifyExecutable(secondExe, { signerSha256: signer.sha, requireTimestamp: false });
    verifyExecutable(path.join(installed, "Uninstall " + exeName + ".exe"),
      { signerSha256: signer.sha, requireTimestamp: false });
    const secondOutput = path.join(reports, "installed-reopened.json");
    await run(secondExe, ["--poc-smoke-result=" + secondOutput, smokeRun, "--poc-smoke-reopen"],
      { env: appEnv, log: "version-reopened.log", timeout: 90000 });
    const after = JSON.parse(fs.readFileSync(secondOutput, "utf8"));
    assert.equal(after.version, versions[1]);
    assert.equal(after.status, "passed");
    for (const item of ["new-installed-version-keeps-the-exact-saved-draft",
      "fresh-desktop-process-decrypts-same-dpapi-key", "close-window-stops-sidecar-and-port"]) {
      assert.ok(after.checked.includes(item), "Missing reopened check " + item);
    }
    assert.equal(transferred, 3);
    assert.equal(before.browserOutsideRequestsBlocked + after.browserOutsideRequestsBlocked, 0);
    report("r1-result.json", {
      status: "passed", auth: "embedded Sandbox-only Authenticode; no public timestamp",
      from: before.version, to: after.version,
      firstChecks: before.checked.length, reopenChecks: after.checked.length,
      transfers: transferred, draftsAndDpapiPreserved: true, installLaunchedByApp: true,
      installedPayloadMatchedSignedPackages: true, installedUninstallerSigned: true,
      updateSource: "guest loopback only",
    });
  } finally {
    feed.closeAllConnections();
    await new Promise((resolve) => feed.close(resolve));
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  if (error.cause?.stderr) console.error(String(error.cause.stderr));
  process.exitCode = 1;
});
