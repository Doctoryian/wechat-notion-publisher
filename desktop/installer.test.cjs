"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const desktopDir = path.dirname(require.resolve("./package.json"));

function staging(t) {
  // A deep CI TEMP is not an installation path. Keep the positive case inside the real limit.
  const roots = [os.tmpdir(), path.resolve(desktopDir, "../out")];
  const root = roots.find((base) => path.join(base, "wx-XXXXXX", "中文 路径", "wechat-notion-workbench").length <= 113 &&
    fs.existsSync(base) && !fs.lstatSync(base).isSymbolicLink());
  assert.ok(root, "Run with a short writable TEMP on a local drive for the 115-character installation test.");
  const dir = fs.mkdtempSync(path.join(root, "wx-"));
  const app = path.join(dir, "中文 路径", "wechat-notion-workbench");
  fs.mkdirSync(path.join(app, "resources", "node"), { recursive: true });
  fs.writeFileSync(path.join(app, "WechatNotionWorkbench.exe"), "test");
  fs.writeFileSync(path.join(app, "resources", "app.asar"), "test");
  fs.writeFileSync(path.join(app, "resources", "node", "node.exe"), "test");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, app };
}

function productConfig(kind) {
  const script = [
    "Object.assign(require('./package.json'), {name:'wechat-notion-workbench',version:require('../package.json').version,",
    "workbenchRuntime:'product',workbenchRelease:{schema:1,kind:process.argv[1]}});",
    "let manualSetup;",
    "require('./installer-build.cjs').prepareInstaller = (_app, _dir, options) => {manualSetup = options?.manualSetup;};",
    "const config = require('./builder.release.config.cjs');",
    "config.afterPack({appOutDir:'fixture'});",
    "console.log(JSON.stringify({...config, manualSetup}));",
  ].join("");
  return JSON.parse(execFileSync(process.execPath, ["-e", script, kind], { cwd: desktopDir, windowsHide: true }));
}

test("product uses a Chinese current-user wizard; preview remains a separate single-click install", () => {
  const base = require("./builder.config.cjs");
  assert.equal(base.nsis.oneClick, true);
  const config = productConfig("disabled");
  assert.equal(config.manualSetup, false);
  assert.equal(config.appId, "com.wechatnotion.workbench");
  assert.equal(config.nsis.oneClick, false);
  assert.equal(config.nsis.perMachine, false);
  assert.equal(config.nsis.allowElevation, false);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
  assert.equal(config.nsis.packElevateHelper, false);
  assert.deepEqual(config.nsis.installerLanguages, ["zh_CN"]);
  assert.equal(path.basename(config.nsis.include), "installer.nsh");
  assert.equal(config.publish, null);
  assert.ok(!config.files.some((name) => /guard|smoke|installer\.nsh/.test(name)));
});

test("the manual product edits Windows resources without signing or introducing a loose uninstall icon", () => {
  const config = productConfig("notify");
  assert.equal(config.manualSetup, true);
  const { releaseProduct } = require("./release-update.cjs");
  assert.equal(config.productName, releaseProduct.productName);
  assert.equal(config.nsis.uninstallDisplayName, "Wechat Notion Workbench · 公众号写作工作台");
  const bitmap = fs.readFileSync(config.nsis.installerSidebar);
  assert.equal(bitmap.toString("ascii", 0, 2), "BM");
  assert.equal(bitmap.readInt32LE(18), 164);
  assert.equal(bitmap.readInt32LE(22), 314);
  assert.equal(bitmap.readUInt16LE(28), 24);
  assert.equal(config.nsis.uninstallerSidebar, config.nsis.installerSidebar);
  assert.equal(config.executableName, releaseProduct.executableName);
  assert.equal(config.win.signAndEditExecutable, true, "must replace Electron's PE identity");
  assert.equal(config.win.signExecutable, false);
  assert.equal(config.extraMetadata.description, releaseProduct.productName);
  assert.equal(config.nsis.installerIcon, undefined, "NSIS inherits the application icon");
  assert.equal(config.nsis.uninstallerIcon, undefined, "DisplayIcon must point at the inventoried EXE");
  assert.equal(require("./builder.config.cjs").win.signAndEditExecutable, false);
  const { Data } = require("resedit");
  const icons = Data.IconFile.from(fs.readFileSync(config.win.icon)).icons;
  const sizes = icons.map(({ data }) => data.width);
  for (const size of [16, 24, 32, 48, 64, 128, 256]) assert.ok(sizes.includes(size), "missing " + size);
  const tray = fs.readFileSync(path.join(desktopDir, "tray-icon.png"));
  assert.ok(Buffer.from(icons.find(({ data }) => data.width === 32).data.bin).equals(tray));
});

test("Windows preflight accepts only a dedicated empty folder or the exact owned inventory", { skip: process.platform !== "win32" }, (t) => {
  const { dir, app } = staging(t);
  const { prepareInstaller } = require("./installer-build.cjs");
  const { guard, digest } = prepareInstaller(app, dir);
  assert.ok(fs.statSync(guard).size > 0);
  const generated = fs.readFileSync(path.join(dir, "workbench-files.nsh"), "utf8");
  assert.doesNotMatch(generated, /WB_MANUAL_SETUP/);
  assert.ok(generated.includes('Delete "$INSTDIR\\resources\\node\\node.exe"'));
  assert.ok(generated.indexOf("Delete") < generated.indexOf("RMDir"));
  assert.doesNotMatch(generated, /RMDir\s+\/r|[*?]/i);
  // Exercise the real preflight without touching the current Windows user's registry.
  const entry = path.join(dir, "Trial.cs");
  const trial = path.join(dir, "trial.exe");
  fs.writeFileSync(entry, "class Trial { static int Main(string[] a) { return WorkbenchGuard.Validate(a[0],a[1],a[2],a[3],a[4],a[5],a[6]); } }");
  execFileSync(path.join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    ["/nologo", "/main:Trial", "/out:" + trial, entry, path.join(desktopDir, "installer-guard.cs")], { windowsHide: true });
  const check = (folder, action, expected, registered = "", uninstaller = "", installedVersion = "") => {
    const result = spawnSync(trial, [action, folder, registered, uninstaller, expected, installedVersion, "0.3.0"],
      { windowsHide: true, encoding: "utf8" });
    assert.ifError(result.error);
    return result.status;
  };
  const empty = path.join(dir, "独占", "wechat-notion-workbench");
  const file = path.join(app, "Uninstall WechatNotionWorkbench.exe");
  const cmd = '"' + file + '" /currentuser';
  const verify = (action = "install") => check(app, action, digest, app, cmd, "0.3.0");
  assert.equal(check(empty, "install", ""), 0);
  assert.equal(check(empty, "inspect", ""), 0);
  assert.equal(check(app, "inspect", ""), 17, "non-empty dedicated folder");
  assert.equal(check(app, "install", ""), 17);
  assert.equal(check(path.join(dir, "NUL.txt", path.basename(empty)), "inspect", ""), 10);
  assert.equal(check(path.join(dir, "bad*", path.basename(empty)), "inspect", ""), 10);
  for (const reserved of ["System Volume Information", "$RECYCLE.bin"]) {
    const destination = path.join(path.parse(dir).root, reserved, "新建位置", path.basename(empty));
    for (const action of ["inspect", "install"]) {
      assert.equal(check(destination, action, ""), 10, action + " must reject " + reserved);
    }
    assert.equal(check(path.join(dir, reserved, path.basename(empty)), "inspect", ""), 0, "only volume roots are reserved");
  }
  assert.ok(!fs.existsSync(empty), "preflight must not create a folder");
  for (const length of [113, 114, 115, 116]) {
    const tail = path.sep + "wechat-notion-workbench";
    const destination = path.join(dir, "中文 路径").padEnd(length - tail.length, "测") + tail;
    assert.equal(destination.length, length);
    const code = check(destination, "install", "");
    assert.equal(code, length <= 115 ? 0 : 10, `length ${length}`);
    t.diagnostic(`Native path preflight: ${length} characters, exit=${code}`);
    assert.equal(fs.existsSync(destination), false);
  }
  assert.notEqual(check(path.dirname(empty), "install", ""), 0);
  assert.notEqual(check(path.parse(dir).root, "install", ""), 0);
  assert.notEqual(check(empty, "uninstall", ""), 0);
  assert.notEqual(check(app, "install", ""), 0);
  assert.notEqual(check(app, "install", digest, app, cmd, "0.3.0"), 0);
  fs.writeFileSync(file, "fixture only");
  assert.equal(verify(), 0);
  assert.equal(verify("inspect"), 0);
  assert.equal(check(app, "inspect", digest, app, cmd, "0.4.0"), 14);
  assert.equal(verify("uninstall"), 0);
  const extraCache = path.join(app, "resources", "workbench", ".next", "cache", "images");
  fs.mkdirSync(extraCache, { recursive: true });
  assert.notEqual(verify(), 0, "legacy cache exceptions must not apply to new installs");
  for (let current = extraCache; current !== path.join(app, "resources"); current = path.dirname(current)) fs.rmdirSync(current);
  assert.equal(verify(), 0);
  assert.notEqual(check(app, "install", digest, empty, cmd, "0.3.0"), 0);
  assert.notEqual(check(app, "install", digest, app, cmd, "0.4.0"), 0);
  assert.notEqual(check(app, "install", digest, app, '"C:\\Other.exe" /currentuser', "0.3.0"), 0);
  assert.notEqual(check(app, "install", digest, app, cmd, ""), 0);
  assert.notEqual(check(app, "install", "", app, cmd, "0.2.1"), 0);
  const extra = path.join(app, "resources", "my-note.txt");
  fs.writeFileSync(extra, "must survive");
  assert.equal(verify("inspect"), 12, "reinstall should flag extra files while still on the path page");
  assert.notEqual(verify(), 0);
  assert.notEqual(verify("uninstall"), 0);
  assert.equal(fs.readFileSync(extra, "utf8"), "must survive");
  fs.unlinkSync(extra);
  fs.mkdirSync(path.dirname(empty));
  const junction = path.join(dir, "other-link");
  fs.symlinkSync(path.dirname(empty), junction, "junction");
  assert.notEqual(check(path.join(junction, path.basename(empty)), "install", ""), 0);
  assert.equal(check(path.join(junction, path.basename(empty)), "inspect", ""), 10);
  const inside = path.join(app, "resources", "other-link");
  fs.symlinkSync(path.dirname(empty), inside, "junction");
  assert.notEqual(verify("uninstall"), 0);
  assert.ok(fs.existsSync(file));
});

test("shortcut removal checks ownership and delete sharing without modifying the link", { skip: process.platform !== "win32" }, t => {
  const { dir, app } = staging(t);
  const { guard } = require("./installer-build.cjs").prepareInstaller(app, dir);
  const link = path.join(dir, "工作台.lnk");
  const exe = path.join(app, "WechatNotionWorkbench.exe");
  const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference='Stop';",
    "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK_PATH);",
    "$s.TargetPath=$env:EXE_PATH; $s.Save();",
    // The native guard is a Windows GUI executable, not a synchronous console command.
    "$psi=[Diagnostics.ProcessStartInfo]::new($env:GUARD_PATH); $psi.UseShellExecute=$false; $psi.CreateNoWindow=$true;",
    "$psi.Arguments='inspect-removal \"'+$env:LINK_PATH+'\" \"'+$env:EXE_PATH+'\"';",
    "function Probe { $p=[Diagnostics.Process]::Start($psi); try { $p.WaitForExit(); $p.ExitCode } finally { $p.Dispose() } };",
    "function LinkBytes { [Convert]::ToBase64String([IO.File]::ReadAllBytes($env:LINK_PATH)) }; $start=LinkBytes; Probe;",
    "$held=[IO.File]::Open($env:LINK_PATH,'Open','Read','Read'); try { Probe } finally { $held.Dispose() };",
    "Probe; if((LinkBytes) -cne $start){throw 'link changed'};",
    "$s.Arguments='unrelated'; $s.Save(); Probe; exit 0",
  ].join(" ")], { windowsHide: true, encoding: "utf8", timeout: 20000,
    env: { ...process.env, LINK_PATH: link, EXE_PATH: exe, GUARD_PATH: guard } });
  assert.deepEqual(result.trim().split(/\s+/), ["0", "11", "0", "12"]);
  assert.ok(fs.existsSync(link));
});

test("only the manual setup replaces the embedded payload step, retaining the extracted app and uninstaller", { skip: process.platform !== "win32" }, t => {
  const { dir, app } = staging(t);
  const { prepareInstaller } = require("./installer-build.cjs");
  prepareInstaller(app, dir, { manualSetup: true });
  assert.match(fs.readFileSync(path.join(dir, "workbench-files.nsh"), "utf8"), /^!define WB_MANUAL_SETUP$/m);
  const payload = fs.readFileSync(path.join(desktopDir, "installer-notify.nsh"), "utf8");
  assert.match(payload, /!macroundef installApplicationFiles[\s\S]*!insertmacro extractEmbeddedAppPackage[\s\S]*File "\/oname=\$\{UNINSTALL_FILENAME\}" "\$\{UNINSTALLER_OUT_FILE\}"/);
  assert.doesNotMatch(payload, /\$EXEPATH|APP_INSTALLER_STORE_FILE|!macroundef copyFile/);
  const baseline = fs.readFileSync(path.join(desktopDir, "../scripts/verify-release-r1.ps1"), "utf8");
  const guard = fs.readFileSync(path.join(desktopDir, "installer-guard.cs"), "utf8");
  const approved = [...baseline.matchAll(/'([A-F0-9]{64})'='0\.(?:2\.1|3\.[01])'/g)].map(hit => hit[1]);
  assert.equal(approved.length, 3);
  assert.deepEqual(guard.match(/[A-F0-9]{64}/g), approved);
});

test("native cache cleanup removes only an owned, exclusive file in a real directory", { skip: process.platform !== "win32" }, t => {
  const { dir } = staging(t);
  const root = path.join(dir, "合成 缓存");
  const cache = path.join(root, "wechat-notion-workbench-updater");
  const target = path.join(cache, "installer.exe");
  const neighbor = path.join(cache, "keep.txt");
  const known = "published fixture";
  const digest = createHash("sha256").update(known).digest("hex").toUpperCase();
  const entry = path.join(dir, "CacheTrial.cs");
  const trial = path.join(dir, "cache-trial.exe");
  // Compile a separate entry point. Never invoke the production action against the host profile.
  fs.writeFileSync(entry, [
    "using System.IO; using System.Collections.Generic; class Trial { static int Main(string[] a) {",
    'var allowed = new Dictionary<long,string> { { ' + known.length + ', "' + digest + '" } };',
    'using (var held = a.Length == 2 ? File.Open(a[1], FileMode.Open, FileAccess.Read, FileShare.None) : null)',
    "return WorkbenchGuard.PruneLegacyCache(a[0], allowed); } }",
  ].join("\n"));
  execFileSync(path.join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    ["/nologo", "/warnaserror", "/define:WB_MANUAL_SETUP", "/main:Trial", "/out:" + trial,
      entry, path.join(desktopDir, "installer-guard.cs")], { windowsHide: true });
  const run = (...args) => {
    const result = spawnSync(trial, args, { windowsHide: true, encoding: "utf8", timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    return result.status;
  };
  fs.mkdirSync(root);
  assert.equal(run(root), 0);
  assert.ok(!fs.existsSync(cache));
  fs.mkdirSync(cache);
  fs.writeFileSync(neighbor, "untouched");
  for (const bytes of ["other", known.slice(0, -1) + "!"]) {
    fs.writeFileSync(target, bytes);
    assert.equal(run(root), 12);
    assert.equal(fs.readFileSync(target, "utf8"), bytes);
  }
  fs.writeFileSync(target, known);
  assert.equal(run(root, target), 11);
  fs.chmodSync(target, 0o444);
  assert.notEqual(run(root), 0);
  fs.chmodSync(target, 0o666);
  const link = path.join(root, "second-name.exe");
  fs.linkSync(target, link);
  assert.equal(run(root), 12);
  assert.equal(fs.readFileSync(target, "utf8"), known);
  fs.unlinkSync(link);
  const redirected = path.join(dir, "redirected");
  fs.symlinkSync(root, redirected, "junction");
  assert.equal(run(redirected), 10);
  const other = path.join(dir, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(cache, path.join(other, path.basename(cache)), "junction");
  assert.equal(run(other), 10);
  assert.equal(fs.readFileSync(target, "utf8"), known);
  assert.equal(run(root), 0);
  assert.ok(!fs.existsSync(target));
  assert.equal(run(root), 0);
  assert.equal(fs.readFileSync(neighbor, "utf8"), "untouched");
});

test("wizard measures the final dedicated folder before leaving the editable page", () => {
  const nsis = fs.readFileSync(path.join(desktopDir, "installer.nsh"), "utf8");
  const guard = fs.readFileSync(path.join(desktopDir, "installer-guard.cs"), "utf8");
  const limit = guard.match(/folder\.Length > (\d+)/)[1];
  assert.equal(limit, "115");
  assert.ok(nsis.includes("!define WB_PATH_LIMIT " + limit));
  assert.match(nsis, /\$\{NSD_OnChange\} \$wbInput wbPathChanged/);
  const leave = nsis.split("Function wbLeave")[1].split("FunctionEnd")[0];
  assert.match(leave, /Call wbDedicatedPath[\s\S]*StrLen \$1 \$0[\s\S]*> \$\{WB_PATH_LIMIT\}[\s\S]*Abort[\s\S]*StrCpy \$INSTDIR/);
  assert.match(nsis, /MUI_WELCOMEPAGE_TITLE "卸载公众号写作工作台"/);
  assert.doesNotMatch(nsis, /MUI_UNWELCOMEPAGE_/);
  assert.match(nsis, /MUI_FINISHPAGE_RUN_NOTCHECKED/);
  for (const page of ["WelcomePage", "FinishPage"]) {
    assert.ok(nsis.includes('!insertmacro wbWrappedText $mui.' + page + '.Text'), "wrap literal paths on " + page);
  }
  assert.match(nsis, /恢复默认/);
  assert.match(nsis, /重新安装/);
  assert.match(nsis, /!insertmacro wbCheck install/);
  assert.match(nsis, /!insertmacro wbCheck uninstall/);
  assert.match(nsis, /wbCheckLink "\$oldStartMenuLink" inspect-removal/);
  assert.match(nsis, /wbCheckLink "\$oldDesktopLink" check-shortcut/);
  const remove = nsis.split("!macro customRemoveFiles")[1].split("!macroend")[0];
  assert.match(remove, /wbVisitLinks check[\s\S]*wbVisitLinks remove[\s\S]*wbRemoveKnownFiles/);
});

test("preflight reports available and required MiB on the right drive without writing to it", { skip: process.platform !== "win32" }, t => {
  const { dir } = staging(t);
  const entry = path.join(dir, "Capacity.cs");
  const trial = path.join(dir, "capacity.exe");
  fs.writeFileSync(entry, [
    "class Capacity { static int Main(string[] a) {",
    "return WorkbenchGuard.CheckSpace(a[0], long.Parse(a[1]), a[2], long.Parse(a[3]), true); } }",
  ].join("\n"));
  execFileSync(path.join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    ["/nologo", "/target:winexe", "/warnaserror", "/main:Capacity", "/out:" + trial, entry,
      path.join(desktopDir, "installer-guard.cs")], { windowsHide: true });
  for (const [drive, free, temp, status] of [
    ["c", 1600, 1600, 0], ["C", 1599, 1599, 15], ["D", 640, 960, 0],
    ["D", 510, 4100, 15], ["D", 640, 959, 18], ["D", 0, 0, 19],
  ]) {
    const run = spawnSync(trial, [drive + ":\\", String(free), "C:\\", String(temp)],
      { encoding: "utf8", windowsHide: true, timeout: 10000 });
    assert.ifError(run.error);
    assert.equal(run.status, status);
    assert.ok(run.stdout.includes(drive + ": " + free + (drive === "D" ? " / 640 MiB" : " / 1600 MiB")));
    if (drive === "D") assert.ok(run.stdout.includes("C: " + temp + " / 960 MiB"));
  }
});
