"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

function staging(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-setup-"));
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
    "console.log(JSON.stringify(require('./builder.release.config.cjs')));",
  ].join("");
  return JSON.parse(execFileSync(process.execPath, ["-e", script, kind], { cwd: __dirname, windowsHide: true }));
}

test("product uses a Chinese current-user wizard; preview remains a separate single-click install", () => {
  const base = require("./builder.config.cjs");
  assert.equal(base.nsis.oneClick, true);
  const config = productConfig("disabled");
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
  const { releaseProduct } = require("./release-update.cjs");
  assert.equal(config.productName, releaseProduct.productName);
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
  const tray = fs.readFileSync(path.join(__dirname, "tray-icon.png"));
  assert.ok(Buffer.from(icons.find(({ data }) => data.width === 32).data.bin).equals(tray));
});

test("Windows preflight accepts only a dedicated empty folder or the exact owned inventory", { skip: process.platform !== "win32" }, (t) => {
  const { dir, app } = staging(t);
  const { prepareInstaller } = require("./installer-build.cjs");
  const { guard, digest } = prepareInstaller(app, dir);
  assert.ok(fs.statSync(guard).size > 0);
  const generated = fs.readFileSync(path.join(dir, "workbench-files.nsh"), "utf8");
  assert.ok(generated.includes('Delete "$INSTDIR\\resources\\node\\node.exe"'));
  assert.ok(generated.indexOf("Delete") < generated.indexOf("RMDir"));
  assert.doesNotMatch(generated, /RMDir\s+\/r|[*?]/i);
  // Exercise the real preflight without touching the current Windows user's registry.
  const entry = path.join(dir, "Trial.cs");
  const trial = path.join(dir, "trial.exe");
  fs.writeFileSync(entry, "class Trial { static int Main(string[] a) { return WorkbenchGuard.Validate(a[0],a[1],a[2],a[3],a[4],a[5],a[6]); } }");
  execFileSync(path.join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    ["/nologo", "/main:Trial", "/out:" + trial, entry, path.join(__dirname, "installer-guard.cs")], { windowsHide: true });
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
  assert.notEqual(check(path.dirname(empty), "install", ""), 0);
  assert.notEqual(check(path.parse(dir).root, "install", ""), 0);
  assert.notEqual(check(empty, "uninstall", ""), 0);
  assert.notEqual(check(app, "install", ""), 0);
  assert.notEqual(check(app, "install", digest, app, cmd, "0.3.0"), 0);
  fs.writeFileSync(file, "fixture only");
  assert.equal(verify(), 0);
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
  assert.notEqual(verify(), 0);
  assert.notEqual(verify("uninstall"), 0);
  assert.equal(fs.readFileSync(extra, "utf8"), "must survive");
  fs.unlinkSync(extra);
  fs.mkdirSync(path.dirname(empty));
  const junction = path.join(dir, "other-link");
  fs.symlinkSync(path.dirname(empty), junction, "junction");
  assert.notEqual(check(path.join(junction, path.basename(empty)), "install", ""), 0);
  const inside = path.join(app, "resources", "other-link");
  fs.symlinkSync(path.dirname(empty), inside, "junction");
  assert.notEqual(verify("uninstall"), 0);
  assert.ok(fs.existsSync(file));
});
