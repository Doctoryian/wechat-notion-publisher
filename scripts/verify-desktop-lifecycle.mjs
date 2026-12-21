// Executed only by verify-release-r1.ps1 -PreviousInstaller in a fresh, offline Windows Sandbox.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const input = "C:\\WorkbenchInput", output = "C:\\WorkbenchResults";
if (process.platform !== "win32" || os.userInfo().username !== "WDAGUtilityAccount" ||
    import.meta.dirname !== input || process.execPath !== path.join(input, "node.exe") ||
    process.env.USERPROFILE !== "C:\\Users\\WDAGUtilityAccount" || fs.readdirSync(output).length) {
  throw new Error("Fresh offline Windows Sandbox required; no installation attempted.");
}
const local = path.join(process.env.USERPROFILE, "AppData", "Local");
const roaming = path.join(process.env.USERPROFILE, "AppData", "Roaming");
const folder = "wechat-notion-workbench", product = "WechatNotionWorkbench";
const standard = path.join(local, "Programs", folder), custom = path.join(local, "中文 安装位置", folder);
const data = path.join(local, product, "data"), vault = path.join(data, "secrets.vault.json");
const preferences = path.join(roaming, folder, "workbench", "desktop-preferences.json");
const previous = path.join(input, "previous.exe"), setup = path.join(input, "candidate.exe");
const result = (name) => path.join(output, name);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex").toUpperCase();
const sha = (file) => hash(fs.readFileSync(file));
const checks = [];
let phase = "guest-isolation";
function step(label) {
  phase = label;
  fs.appendFileSync(result("runner.log"), "START " + label + "\r\n");
}
function pass() {
  checks.push(phase);
  fs.appendFileSync(result("runner.log"), "PASS " + phase + "\r\n");
}
function ps(script, env = {}) {
  const file = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  return execFileSync(file, ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop';" + script],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 90000,
      env: { ...process.env, ...env } }).trim();
}
function registered(directory, version, checkIdentity = false) {
  ps([
    "$entries=@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' |",
    "Where-Object { $_.DisplayName -like 'Wechat Notion Workbench*' });",
    "if(!$env:EXPECT_VERSION){if($entries.Count){throw 'stale registration'};",
    "foreach($where in 'DesktopDirectory','Programs'){foreach($name in 'Wechat Notion Workbench','WechatNotionWorkbench'){",
    "if(Test-Path -LiteralPath (Join-Path ([Environment]::GetFolderPath($where)) ($name+'.lnk'))){throw 'stale shortcut'}}};exit 0};",
    "if($entries.Count -ne 1 -or $entries[0].DisplayVersion -ne $env:EXPECT_VERSION){throw 'version'};",
    "$key=Get-ItemProperty ('HKCU:\\Software\\'+$entries[0].PSChildName);",
    "if($key.InstallLocation -ne $env:EXPECT_DIR){throw 'wrong installed folder'};",
    "$exe=Join-Path $env:EXPECT_DIR 'WechatNotionWorkbench.exe';",
    "$shell=New-Object -ComObject WScript.Shell;",
    "foreach($where in 'DesktopDirectory','Programs'){",
    "$file=Join-Path ([Environment]::GetFolderPath($where)) ($key.ShortcutName+'.lnk');",
    "if(!(Test-Path -LiteralPath $file -PathType Leaf)){throw 'missing shortcut'};",
    "if($env:CHECK_IDENTITY){$link=$shell.CreateShortcut($file);",
    "if($link.TargetPath -ne $exe -or ($link.IconLocation -replace ', *0$',',0') -ne ($exe+',0')){throw 'shortcut target or icon'}}};",
    "if($env:CHECK_IDENTITY){$info=[Diagnostics.FileVersionInfo]::GetVersionInfo($exe);",
    "if($entries[0].DisplayName -cne 'Wechat Notion Workbench' -or $entries[0].DisplayIcon -ne ($exe+',0') -or",
    "$info.ProductName -cne $entries[0].DisplayName -or $info.FileDescription -cne $info.ProductName -or",
    "$info.FileVersion -cne $env:EXPECT_VERSION -or $info.ProductVersion -cne ($env:EXPECT_VERSION+'.0')){throw 'installed identity'}}",
  ].join(" "), { EXPECT_DIR: directory, EXPECT_VERSION: version, CHECK_IDENTITY: checkIdentity ? "1" : "" });
}
function install(file, destination, expected = 0) {
  // NSIS requires /D last, without even an enclosing pair of quotes.
  const args = destination ? ["/S", "/D=" + destination] : ["/S"];
  const run = spawnSync(file, args, { cwd: local, windowsVerbatimArguments: Boolean(destination),
    windowsHide: true, stdio: "ignore", timeout: 180000 });
  assert.ifError(run.error);
  assert.equal(run.status, expected);
}
async function uninstall(directory) {
  install(path.join(directory, "Uninstall " + product + ".exe"));
  // The initial uninstaller hands off to a temporary process and may return early.
  for (let i = 0; i < 300 && fs.existsSync(directory); i++) await delay(250);
  assert.ok(!fs.existsSync(directory));
  ps("for($i=0;$i -lt 100;$i++){if(!(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object { $_.DisplayName -like 'Wechat Notion Workbench*' })){exit 0};Start-Sleep -Milliseconds 100};throw 'uninstall did not finish'");
  registered("", "");
}

// Use the installed production service, not a DB mock. No real account is configured.
const fixture = randomBytes(32).toString("hex");
const text = "# 升级回读\r\n\r\n保留两个空格  \r\n末尾空行\r\n\r\n";
let saved, asset, encrypted;
async function verifyData(directory, seed = false) {
  const listener = net.createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const home = path.join(directory, "resources", "workbench");
  const origin = "http://127.0.0.1:" + port;
  const session = randomBytes(32).toString("hex");
  const child = spawn(path.join(directory, "resources", "node", "node.exe"), ["server.js"], {
    cwd: home, windowsHide: true, stdio: "ignore",
    env: { ...process.env, HOSTNAME: "127.0.0.1", PORT: String(port), NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1", APP_DESKTOP_PRODUCT: "1", APP_DATA_DIR: data, APP_PREVIEW_SESSION: session },
  });
  let startupError;
  child.once("error", (error) => { startupError = error; });
  const stopped = new Promise((resolve) => child.once("close", () => resolve(true)));
  const headers = { origin, "x-workbench-preview-session": session };
  const api = async (route, body, status = 200) => {
    const form = body instanceof FormData;
    const r = await fetch(origin + "/api/" + route, { method: body ? "POST" : "GET", signal: AbortSignal.timeout(15000),
      redirect: "error", headers: { ...headers, ...(body && !form ? { "content-type": "application/json" } : {}) },
      body: form ? body : JSON.stringify(body) });
    assert.equal(r.status, status);
    if (r.headers.get("content-type")?.startsWith("image/png")) return Buffer.from(await r.arrayBuffer());
    const json = await r.text();
    assert.ok(!json.includes(fixture));
    return JSON.parse(json);
  };
  try {
    let state;
    for (let i = 0; i < 140; i++) {
      if (startupError) throw startupError;
      assert.equal(child.exitCode, null);
      try { state = await api("session"); break; }
      catch (error) { if (error.cause?.code !== "ECONNREFUSED") throw error; await delay(250); }
    }
    assert.ok(state?.desktopProduct && !state.isolatedTestMode && !state.desktopCredentialsOnly && state.csrfToken);
    headers["x-workbench-csrf"] = state.csrfToken;
    const png = fs.readFileSync(path.join(input, "fixture.png"));
    if (seed) {
      saved = (await api("drafts", { title: "Upgrade QA", markdown: text }, 201)).draft;
      const form = new FormData();
      form.set("draftId", saved.id);
      form.set("file", new Blob([png], { type: "image/png" }), "fixture.png");
      asset = (await api("assets", form)).asset.id;
      await api("settings", { action: "upsert_ai_provider", name: "Offline fixture", kind: "openai_compatible",
        modelId: "fixture", taskRoles: ["polish"], baseUrl: "http://127.0.0.1:18888/v1", apiKey: fixture });
      encrypted = sha(vault);
    }
    const draft = (await api("drafts/" + saved.id)).draft;
    assert.ok(draft.markdown === text && draft.revision === saved.revision && draft.title === saved.title);
    assert.deepEqual(await api("assets/" + asset), png);
    const providers = (await api("settings")).aiProviders;
    assert.ok(providers.length === 1 && providers[0].hasApiKey);
    assert.equal(sha(vault), encrypted);
    const secrets = read(vault);
    assert.equal(secrets.protection, "windows-dpapi");
    const entries = Object.values(secrets.entries);
    assert.equal(entries.length, 1);
    const rawHash = ps("Add-Type -AssemblyName System.Security; $b=[Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($env:FIXTURE_BLOB),$null,'CurrentUser');[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-','')",
      { FIXTURE_BLOB: entries[0] });
    assert.ok(rawHash === hash(fixture));
  } finally {
    if (child.pid && child.exitCode === null) child.kill();
    assert.ok(await Promise.race([stopped, delay(10000, false, { ref: false })]));
  }
}

async function main() {
  assert.equal(process.env.LOCALAPPDATA, local);
  assert.equal(process.env.APPDATA, roaming);
  ps("if(Get-NetRoute | Where-Object { $_.DestinationPrefix -in '0.0.0.0/0','::/0' }){throw 'network enabled'}");
  assert.ok(Object.values(os.networkInterfaces()).flat().every((item) => item.internal));
  assert.ok(![data, preferences, standard, custom].some((file) => fs.existsSync(file)));
  registered("", "");
  const contract = read(path.join(input, "contract.json"));
  for (const name of ["previous.exe", "candidate.exe", "node.exe", "lifecycle.mjs", "fixture.png"]) {
    assert.equal(sha(path.join(input, name)), contract.hashes[name]);
  }
  const current = (dir) => {
    registered(dir, contract.version, true);
    assert.equal(sha(path.join(dir, product + ".exe")), contract.executable);
    assert.equal(sha(path.join(dir, "resources", "app.asar")), contract.asar);
    assert.equal(sha(path.join(dir, "resources", "node", "node.exe")), contract.hashes["node.exe"]);
    const uninstaller = fs.readFileSync(path.join(dir, "Uninstall " + product + ".exe"));
    assert.ok(uninstaller.includes(fs.readFileSync(path.join(input, "fixture.png"))), "uninstaller lacks the tray icon");
  };
  pass();
  step("v" + contract.previousVersion + "-default-install-and-synthetic-draft-image-dpapi");
  install(previous);
  registered(standard, contract.previousVersion);
  await verifyData(standard, true);
  fs.mkdirSync(path.dirname(preferences), { recursive: true });
  const prefs = contract.previousVersion === "0.2.1"
    ? { schema: 1, closeBehavior: "quit", autoCheck: false }
    : { schema: 2, closeBehavior: "quit", minimizeBehavior: "tray", autoCheck: false, skippedVersion: contract.version, windowState: null };
  fs.writeFileSync(preferences, JSON.stringify(prefs), { flag: "wx" });
  pass();
  step("in-place-upgrade-exe-version-shortcuts-and-uninstall-icon");
  install(setup);
  current(standard);
  pass();
  step("upgrade-in-place-preserves-data-and-preferences");
  await verifyData(standard);
  assert.deepEqual(read(preferences), prefs);
  pass();
  step("running-desktop-refuses-upgrade-and-exits-normally");
  const app = spawn(path.join(standard, product + ".exe"), [], { cwd: standard, stdio: "ignore" });
  await once(app, "spawn");
  const appExit = once(app, "close");
  const env = { TEST_PID: String(app.pid) };
  ps("for($i=0;$i -lt 100;$i++){if((Get-Process -Id $env:TEST_PID).MainWindowHandle -ne 0){exit 0};Start-Sleep -Milliseconds 500};throw 'no window'", env);
  install(setup, null, 2);
  ps("if(!(Get-Process -Id $env:TEST_PID).CloseMainWindow()){throw 'close rejected'}", env);
  assert.equal((await Promise.race([appExit, delay(30000, [], { ref: false })]))[0], 0);
  current(standard);
  const retained = read(preferences);
  assert.equal(retained.closeBehavior, "quit");
  assert.equal(retained.autoCheck, false);
  if (prefs.schema === 2) {
    assert.equal(retained.minimizeBehavior, prefs.minimizeBehavior);
    assert.equal(retained.skippedVersion, prefs.skippedVersion);
  }
  pass();
  step("refuse-relocation-and-unowned-file");
  fs.mkdirSync(custom, { recursive: true });
  install(setup, custom, 2);
  assert.deepEqual(fs.readdirSync(custom), []);
  const other = path.join(standard, "private-test-file.txt");
  fs.writeFileSync(other, "keep", { flag: "wx" });
  install(setup, null, 2);
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
  fs.unlinkSync(other);
  current(standard);
  pass();
  step("uninstall-then-reinstall-to-chinese-path-with-spaces");
  await uninstall(standard);
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), retained);
  install(setup, custom);
  current(custom);
  await verifyData(custom);
  pass();
  step("silent-reinstall-reuses-custom-directory-and-uninstall-retains-data");
  install(setup);
  current(custom);
  assert.ok(!fs.existsSync(standard));
  await verifyData(custom);
  await uninstall(custom);
  assert.ok(fs.existsSync(path.join(data, "app.db")));
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), retained);
  pass();
  fs.writeFileSync(result("lifecycle-result.json"), JSON.stringify({
    status: "passed", checks, previousVersion: contract.previousVersion, version: contract.version,
    installerSha256: contract.hashes["candidate.exe"], executableSha256: contract.executable, preferenceSchema: prefs.schema,
    mode: "offline Windows Sandbox, silent NSIS, native launch, synthetic current-user data",
  }, null, 2), { flag: "wx" });
}

try {
  await main();
  fs.writeFileSync(result("exit.txt"), "0", { flag: "wx" });
} catch (error) {
  const line = error.stack?.match(/lifecycle\.mjs:\d+/)?.[0] ?? "unknown";
  fs.appendFileSync(result("runner.log"), "FAIL " + phase + " " + line + " " + (error.code ?? error.name) + "\r\n");
  fs.writeFileSync(result("exit.txt"), "1", { flag: "wx" });
  process.exitCode = 1;
}
