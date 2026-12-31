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
const guestProfile = "C:\\Users\\WDAGUtilityAccount";
const local = path.join(guestProfile, "AppData", "Local");
const roaming = path.join(guestProfile, "AppData", "Roaming");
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
const cache = [];
const uninstallName = `Uninstall ${product}.exe`;

// These read-only helpers also run against disposable fixtures in the host-side unit tests.
export function inspectCache(directory, hashes) {
  const file = path.join(directory, "installer.exe");
  if (!fs.existsSync(directory)) return { present: false };
  assert.ok(fs.lstatSync(directory).isDirectory(), "Unexpected installer cache directory");
  if (!fs.existsSync(file)) return { present: false };
  const stat = fs.lstatSync(file);
  assert.ok(stat.isFile(), "Unexpected installer cache entry");
  const digest = sha(file);
  const source = ["previous.exe", "candidate.exe"].find(name => hashes[name] === digest) ?? "unknown";
  return { present: true, bytes: stat.size, source, sha256: digest };
}

export function verifyInstalledFiles(dir, inventory) {
  assert.ok(fs.lstatSync(dir).isDirectory());
  const outstanding = new Set(Object.keys(inventory));
  assert.ok(outstanding.size > 0);
  for (const item of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) continue;
    assert.ok(item.isFile(), "Unexpected link in installed application");
    const file = path.join(item.parentPath, item.name);
    const name = path.relative(dir, file).replaceAll("\\", "/");
    if (name === uninstallName) continue; // NSIS supplies this outside the app archive.
    assert.ok(outstanding.delete(name), `Unexpected installed file: ${name}`);
    assert.equal(sha(file), inventory[name], `Installed bytes differ: ${name}`);
  }
  assert.equal(outstanding.size, 0, "Incomplete installed application");
}

// Only a completed file in the *new* extractor proves that the preflight and old uninstall are over.
export function extractedCandidateFile(temp, inventory) {
  for (const plugin of fs.readdirSync(temp, { withFileTypes: true })) {
    if (!plugin.isDirectory()) continue;
    const extracted = path.join(temp, plugin.name, "7z-out");
    if (!fs.existsSync(extracted) || !fs.lstatSync(extracted).isDirectory()) continue;
    for (const item of fs.readdirSync(extracted, { recursive: true, withFileTypes: true })) {
      if (!item.isFile()) continue;
      const file = path.join(item.parentPath, item.name);
      const name = path.relative(extracted, file).replaceAll("\\", "/");
      if (!Object.hasOwn(inventory, name)) continue;
      const { size } = fs.statSync(file);
      if (size > 0 && size <= 8 * 1024 * 1024 && sha(file) === inventory[name]) return name;
    }
  }
  return null;
}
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
function registered(directory, version, checkIdentity = false, desktop = true) {
  ps([
    "$entries=@(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' |",
    "Where-Object { $_.DisplayName -like 'Wechat Notion Workbench*' });",
    "if(!$env:EXPECT_VERSION){if($entries.Count){throw 'stale registration'};",
    "foreach($where in 'DesktopDirectory','Programs'){foreach($name in 'Wechat Notion Workbench','WechatNotionWorkbench'){",
    "if(Test-Path -LiteralPath (Join-Path ([Environment]::GetFolderPath($where)) ($name+'.lnk'))){throw 'stale shortcut'}}};exit 0};",
    "if($entries.Count -ne 1 -or $entries[0].DisplayVersion -ne $env:EXPECT_VERSION){throw 'version'};",
    "$key=Get-ItemProperty ('HKCU:\\Software\\'+$entries[0].PSChildName);",
    "if($key.InstallLocation -ne $env:EXPECT_DIR){throw 'wrong installed folder'};",
    "if($env:CHECK_IDENTITY -and $key.WorkbenchDesktopLink -cne $env:EXPECT_DESKTOP){throw 'wrong desktop ownership'};",
    "$exe=Join-Path $env:EXPECT_DIR 'WechatNotionWorkbench.exe';",
    "$shell=New-Object -ComObject WScript.Shell;",
    "foreach($where in 'DesktopDirectory','Programs'){",
    "$file=Join-Path ([Environment]::GetFolderPath($where)) ($key.ShortcutName+'.lnk');",
    "if($where -eq 'DesktopDirectory' -and $env:EXPECT_DESKTOP -eq '0'){if(Test-Path -LiteralPath $file){throw 'unexpected desktop shortcut'};continue};",
    "if(!(Test-Path -LiteralPath $file -PathType Leaf)){throw 'missing shortcut'};",
    "if($env:CHECK_IDENTITY){$link=$shell.CreateShortcut($file);",
    "if($link.TargetPath -ne $exe -or ($link.IconLocation -replace ', *0$',',0') -ne ($exe+',0')){throw 'shortcut target or icon'}}};",
    "if($env:CHECK_IDENTITY){$info=[Diagnostics.FileVersionInfo]::GetVersionInfo($exe);",
    "if($entries[0].DisplayName -cne 'Wechat Notion Workbench · 公众号写作工作台' -or $entries[0].DisplayIcon -ne ($exe+',0') -or",
    "$info.ProductName -cne 'Wechat Notion Workbench' -or $info.FileDescription -cne $info.ProductName -or",
    "$info.FileVersion -cne $env:EXPECT_VERSION -or $info.ProductVersion -cne ($env:EXPECT_VERSION+'.0')){throw 'installed identity'}}",
  ].join(" "), { EXPECT_DIR: directory, EXPECT_VERSION: version, CHECK_IDENTITY: checkIdentity ? "1" : "",
    EXPECT_DESKTOP: desktop ? "1" : "0" });
}
function install(file, destination, expected = 0, desktop = true) {
  // NSIS requires /D last, without even an enclosing pair of quotes.
  const args = ["/S"];
  if (!desktop) args.push("--no-desktop-shortcut");
  if (destination) args.push("/D=" + destination);
  const run = spawnSync(file, args, { cwd: local, windowsVerbatimArguments: Boolean(destination),
    windowsHide: true, stdio: "ignore", timeout: 180000 });
  assert.ifError(run.error);
  assert.equal(run.status, expected);
}
async function uninstall(directory) {
  install(path.join(directory, uninstallName));
  // The initial uninstaller hands off to a temporary process and may return early.
  for (let i = 0; i < 300 && fs.existsSync(directory); i++) await delay(250);
  assert.ok(!fs.existsSync(directory));
  ps("for($i=0;$i -lt 100;$i++){if(!(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object { $_.DisplayName -like 'Wechat Notion Workbench*' })){exit 0};Start-Sleep -Milliseconds 100};throw 'uninstall did not finish'");
  registered("", "");
}

async function interruptUpgrade(inventory) {
  // A private TEMP and a direct child handle limit the fault to this disposable guest's installer.
  const temp = fs.mkdtempSync(path.join(local, "wx-interrupt-"));
  const exe = path.join(standard, `${product}.exe`);
  assert.ok(fs.existsSync(exe));
  const child = spawn(setup, ["/S"], { cwd: local, stdio: "ignore", windowsHide: true,
    env: { ...process.env, TEMP: temp, TMP: temp } });
  await once(child, "spawn");
  const closed = once(child, "close");
  const until = Date.now() + 180000;
  let observed;
  try {
    while (child.exitCode === null && child.signalCode === null && Date.now() < until) {
      if (!fs.existsSync(exe)) {
        try { observed = extractedCandidateFile(temp, inventory); }
        catch (error) {
          // The plugin can still be creating, writing, or closing an entry.
          if (!["ENOENT", "EBUSY", "EACCES"].includes(error.code)) throw error;
        }
        if (observed) break;
      }
      await delay(25);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) assert.ok(child.kill(), "Could not interrupt owned installer");
  }
  const [code, signal] = await Promise.race([closed, delay(15000, [], { ref: false })]);
  assert.ok(observed && (signal || (Number.isInteger(code) && code !== 0)), "No proven mid-extraction interruption");
  assert.ok(!fs.existsSync(exe));
  if (fs.existsSync(standard)) {
    assert.ok(fs.lstatSync(standard).isDirectory());
    assert.deepEqual(fs.readdirSync(standard), [], "Partial install: do not delete or overwrite remnants");
  }
  ps("if(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' | Where-Object { $_.DisplayName -like 'Wechat Notion Workbench*' }){throw 'registration after interruption'}");
  return observed;
}

async function launchAndClose(directory, exerciseBusyGuard = false) {
  const app = spawn(path.join(directory, `${product}.exe`), [], { cwd: directory, stdio: "ignore" });
  await once(app, "spawn");
  const appExit = once(app, "close");
  const env = { TEST_PID: String(app.pid) };
  try {
    ps("for($i=0;$i -lt 100;$i++){if((Get-Process -Id $env:TEST_PID).MainWindowHandle -ne 0){exit 0};Start-Sleep -Milliseconds 500};throw 'no window'", env);
    if (exerciseBusyGuard) install(setup, null, 2);
    ps("if(!(Get-Process -Id $env:TEST_PID).CloseMainWindow()){throw 'close rejected'}", env);
    assert.equal((await Promise.race([appExit, delay(30000, [], { ref: false })]))[0], 0);
  } finally {
    if (app.exitCode === null && app.signalCode === null) app.kill();
  }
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
  for (const name of ["previous.exe", "candidate.exe", "node.exe", "lifecycle.mjs", "fixture.png", "inventory.json"]) {
    assert.equal(sha(path.join(input, name)), contract.hashes[name]);
  }
  const inventory = read(path.join(input, "inventory.json"));
  const cacheDir = path.join(local, `${folder}-updater`);
  const cacheFile = path.join(cacheDir, "installer.exe");
  const neighbor = path.join(cacheDir, "keep.txt");
  const legacy = { present: true, bytes: fs.statSync(previous).size, source: "previous.exe", sha256: contract.hashes["previous.exe"] };
  const observe = (point, expected = { present: false }) => {
    const record = { point, ...inspectCache(cacheDir, contract.hashes) };
    cache.push(record);
    fs.appendFileSync(result("cache.jsonl"), `${JSON.stringify(record)}\n`);
    assert.deepEqual(record, { point, ...expected }, `Unexpected setup cache at ${point}`);
  };
  observe("fresh");
  const current = (dir, desktop = true) => {
    registered(dir, contract.version, true, desktop);
    verifyInstalledFiles(dir, inventory);
    assert.equal(sha(path.join(dir, product + ".exe")), contract.executable);
    assert.equal(sha(path.join(dir, "resources", "app.asar")), contract.asar);
    assert.equal(sha(path.join(dir, "resources", "node", "node.exe")), contract.hashes["node.exe"]);
    const uninstaller = fs.readFileSync(path.join(dir, uninstallName));
    assert.ok(uninstaller.includes(fs.readFileSync(path.join(input, "fixture.png"))), "uninstaller lacks the tray icon");
  };
  pass();
  step("v" + contract.previousVersion + "-default-install-and-synthetic-draft-image-dpapi");
  install(previous);
  registered(standard, contract.previousVersion);
  observe("previous-installed", legacy);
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
  observe("upgraded");
  pass();
  step("upgrade-in-place-preserves-data-and-preferences");
  await verifyData(standard);
  assert.deepEqual(read(preferences), prefs);
  pass();
  step("running-desktop-refuses-upgrade-and-exits-normally");
  await launchAndClose(standard, true);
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
  step("candidate-uninstaller-keeps-legacy-cache-during-interrupted-reinstall");
  // Here it is the candidate, not the published baseline, that receives --updated.
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(neighbor, "keep", { flag: "wx" });
  fs.writeFileSync(cacheFile, fs.readFileSync(previous), { flag: "wx" });
  observe("before-candidate-interruption", legacy);
  const reinstallExtracted = await interruptUpgrade(inventory);
  observe("candidate-interrupted", legacy);
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), retained);
  install(setup);
  current(standard);
  observe("candidate-recovered");
  await verifyData(standard);
  assert.deepEqual(read(preferences), retained);
  pass();
  step("ordinary-uninstall-prunes-pinned-legacy-cache-and-keeps-neighbor");
  // Independently exercise uninstall even though successful upgrade already removed the old setup.
  fs.writeFileSync(cacheFile, fs.readFileSync(previous), { flag: "wx" });
  observe("before-uninstall", legacy);
  await uninstall(standard);
  observe("uninstalled");
  assert.equal(fs.readFileSync(neighbor, "utf8"), "keep");
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), retained);
  pass();
  step("reinstall-to-chinese-path-with-spaces");
  install(setup, custom);
  current(custom);
  observe("reinstalled");
  await verifyData(custom);
  pass();
  step("silent-reinstall-reuses-custom-directory-and-uninstall-retains-data");
  install(setup);
  current(custom);
  observe("custom-upgraded");
  assert.ok(!fs.existsSync(standard));
  await verifyData(custom);
  await uninstall(custom);
  observe("custom-uninstalled");
  assert.ok(fs.existsSync(path.join(data, "app.db")));
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), retained);
  pass();
  step("interrupt-after-old-removal-during-new-file-extraction");
  install(previous);
  registered(standard, contract.previousVersion);
  observe("before-interruption", legacy);
  const extracted = await interruptUpgrade(inventory);
  observe("interrupted", legacy);
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), retained);
  pass();
  step("manual-retry-verifies-inventory-shortcuts-launch-data-and-uninstall");
  install(setup);
  current(standard);
  observe("recovered");
  await verifyData(standard);
  assert.deepEqual(read(preferences), retained);
  await launchAndClose(standard);
  current(standard);
  const recovered = read(preferences);
  for (const key of ["closeBehavior", "minimizeBehavior", "autoCheck", "skippedVersion"]) {
    assert.equal(recovered[key], retained[key]);
  }
  await uninstall(standard);
  observe("recovered-uninstalled");
  assert.deepEqual(read(preferences), recovered);
  assert.equal(sha(vault), encrypted);
  assert.ok(fs.existsSync(path.join(data, "app.db")));
  pass();
  step("keep-existing-legacy-shortcut-and-retry-locked-menu-removal");
  install(previous);
  registered(standard, contract.previousVersion);
  install(setup, null, 0, false);
  current(standard);
  observe("upgraded-without-new-link");
  // A launcher exit code cannot prove that its temporary NSIS child actually succeeded.
  ps([
    "$link=Join-Path ([Environment]::GetFolderPath('Programs')) 'Wechat Notion Workbench.lnk';",
    "$held=[IO.File]::Open($link,'Open','Read','Read');",
    "try { Start-Process -FilePath $env:REMOVE_APP -ArgumentList '/S /currentuser' -WindowStyle Hidden -Wait }",
    "finally { $held.Dispose() }",
  ].join(" "), { REMOVE_APP: path.join(standard, uninstallName) });
  current(standard);
  await uninstall(standard);
  observe("link-retry-uninstalled");
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), recovered);
  pass();
  step("same-size-foreign-cache-survives-install-and-uninstall");
  const altered = fs.readFileSync(previous);
  altered[0] ^= 1;
  const foreign = { ...legacy, source: "unknown", sha256: hash(altered) };
  fs.writeFileSync(cacheFile, altered, { flag: "wx" });
  observe("foreign-before", foreign);
  install(setup);
  current(standard);
  observe("foreign-installed", foreign);
  await verifyData(standard);
  await uninstall(standard);
  observe("foreign-uninstalled", foreign);
  assert.equal(fs.readFileSync(neighbor, "utf8"), "keep");
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), recovered);
  pass();
  step("desktop-opt-out-survives-same-version-reinstall");
  install(setup, custom, 0, false);
  current(custom, false);
  install(setup);
  current(custom, false);
  await uninstall(custom);
  observe("opt-out-uninstalled", foreign);
  assert.equal(sha(vault), encrypted);
  assert.deepEqual(read(preferences), recovered);
  pass();
  fs.writeFileSync(result("lifecycle-result.json"), JSON.stringify({
    reinstallInterruptedDuringExtractionOf: reinstallExtracted,
    runId: contract.runId, cache, interruptedDuringExtractionOf: extracted, installedFiles: Object.keys(inventory).length,
    status: "passed", checks, previousVersion: contract.previousVersion, version: contract.version,
    installerSha256: contract.hashes["candidate.exe"], executableSha256: contract.executable, preferenceSchema: prefs.schema,
    mode: "offline Windows Sandbox, silent NSIS, native launch, synthetic current-user data",
  }, null, 2), { flag: "wx" });
}

if (import.meta.main) {
  if (process.platform !== "win32" || os.userInfo().username !== "WDAGUtilityAccount" ||
      import.meta.dirname !== input || process.execPath !== path.join(input, "node.exe") ||
      process.env.USERPROFILE !== guestProfile || fs.readdirSync(output).length) {
    throw new Error("Fresh offline Windows Sandbox required; no installation attempted.");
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
}
