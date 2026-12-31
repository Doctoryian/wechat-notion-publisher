"use strict";
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const script = require.resolve("../scripts/package-desktop.ps1");
const windows = { skip: process.platform !== "win32" };

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wx-flow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function powershell(args, env = {}) {
  const result = spawnSync(path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", ...args], {
      windowsHide: true, encoding: "utf8", timeout: 30000, env: { ...process.env, ...env },
    });
  if (result.error) throw result.error;
  return result;
}

test("offline packaging gives an actionable input error, never guesses a parent directory", windows, t => {
  const result = powershell(["-File", script, "-InputsDirectory", path.join(fixture(t), "missing")]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing offline inputs/);
  assert.match(result.stderr, /-InputsDirectory/);
});

test("a silent native success and failure both leave an unambiguous log and exit code", windows, t => {
  const logs = fixture(t);
  // Only load this function, not the packager or any external build inputs.
  const result = powershell(["-Command", `
    $ErrorActionPreference='Stop'
    $ast=[Management.Automation.Language.Parser]::ParseFile($env:FLOW_SCRIPT,[ref]$null,[ref]$null)
    $fn=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Invoke-PackagingStep'},$false)
    . ([scriptblock]::Create($fn.Extent.Text))
    $logs=$env:FLOW_LOGS; $steps=[ordered]@{}
    Invoke-PackagingStep -Name clean -Program $env:ComSpec -Arguments @('/d','/c','exit 0')
    try {
      Invoke-PackagingStep -Name broken -Program $env:ComSpec -Arguments @('/d','/c','exit 7')
      throw 'a failed native command was accepted'
    } catch { if ($_.Exception.Message -notmatch 'failed with exit 7') {throw} }
    if($steps.clean -ne 0 -or $steps.broken -ne 7){throw 'exit record lost'}
    foreach($item in $steps.GetEnumerator()){
      $line=(Get-Content -LiteralPath (Join-Path $logs ($item.Key+'.log')) -Tail 1)
      if($line -ne ($item.Key+' exit='+$item.Value)){throw 'missing exit line'}
    }
  `], { FLOW_SCRIPT: script, FLOW_LOGS: logs });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("staged package scan rejects encoded, escaped, and UTF-16 private roots without echoing them", async t => {
  const { verifyPublicPaths } = await import("../scripts/desktop-package-check.mjs");
  const dir = fixture(t);
  const file = path.join(dir, "server.js");
  const markers = ["F:\\工作 目录\\private", "C:\\Users\\fixture"];
  fs.writeFileSync(file, "F:/build/neutral/web/server.js");
  assert.equal(verifyPublicPaths(dir, markers), 1);
  for (const content of [JSON.stringify(markers[0]), encodeURI(markers[0].replaceAll("\\", "/")),
    encodeURI(markers[0]), encodeURIComponent(markers[0]), encodeURI(markers[1]),
    "c:/USERS/fixture/app", Buffer.from(markers[0], "utf16le")]) {
    fs.writeFileSync(file, content);
    assert.throws(() => verifyPublicPaths(dir, markers), error =>
      /Private build path/.test(error.message) && !/fixture|private|工作/.test(error.message));
  }
});

test("staged identity includes source edits but not NSIS outputs; inventory binds installed bytes", async t => {
  const { stagedSource, packageInventory } = await import("../scripts/desktop-package-check.mjs");
  const root = fixture(t);
  const web = path.join(root, "web");
  for (const dir of ["web/src", "web/scripts", "web/tests", "shell"]) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const name of ["package.json", "package-lock.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs", "eslint.config.mjs"]) {
    fs.writeFileSync(path.join(web, name), "{}");
  }
  fs.writeFileSync(path.join(root, "THIRD_PARTY_NOTICES.txt"), "fixture");
  const staged = path.join(root, "shell", "main.cjs");
  fs.writeFileSync(staged, "original");
  const before = stagedSource(root, web);
  const inventory = packageInventory(root);
  for (const output of ["workbench-guard.exe", "workbench-files.nsh"]) fs.writeFileSync(path.join(root, "shell", output), "output");
  assert.deepEqual(stagedSource(root, web), before);
  fs.writeFileSync(staged, "changed");
  assert.notEqual(stagedSource(root, web).sha256, before.sha256);
  assert.notEqual(packageInventory(root)["shell/main.cjs"], inventory["shell/main.cjs"]);
});

test("candidate gate binds the expected version, run, manual policy and successful steps", async () => {
  const { assertManualReceipt } = await import("../scripts/desktop-package-check.mjs");
  const version = "0.4.1", runId = "20261228-171908-6c2f85";
  const receipt = { version, runId, installer: "WechatNotionWorkbench-0.4.1-x64-Setup.exe",
    profile: "release-candidate", runtimeMode: "product", updatePolicy: "notify", signed: false,
    releaseUpdateEnabled: false, sha256: "B".repeat(64), source: { sha256: "A".repeat(64) },
    steps: { typecheck: 0, lint: 0, test: 0, "desktop-test": 0, build: 0, "path-scan": 0, "shell-lint": 0, pack: 0 } };
  assertManualReceipt(receipt, version, runId);
  for (const patch of [{ version: "0.3.1" }, { runId: "other" }, { installer: "../wrong.exe" },
    { signed: true }, { signed: "false" }, { updatePolicy: "github" }, { releaseUpdateEnabled: true },
    { source: {} }, { steps: {} }, { steps: { ...receipt.steps, test: 1 } }]) {
    assert.throws(() => assertManualReceipt({ ...receipt, ...patch }, version, runId));
  }
  assert.throws(() => assertManualReceipt(receipt, "0.3.1", runId));
  assert.throws(() => assertManualReceipt(receipt, "65536.0.0", runId));
});

test("guest checks separate a completed extraction from mere startup and reject a partial retry", async t => {
  const { extractedCandidateFile, verifyInstalledFiles } = await import("../scripts/verify-desktop-lifecycle.mjs");
  const { packageInventory } = await import("../scripts/desktop-package-check.mjs");
  const root = fixture(t);
  const pristine = path.join(root, "pristine");
  fs.mkdirSync(pristine);
  fs.writeFileSync(path.join(pristine, "shell.bin"), "new bytes");
  fs.writeFileSync(path.join(pristine, "service.bin"), "versioned service");
  const expected = packageInventory(pristine);
  const temp = path.join(root, "temp");
  const out = path.join(temp, "plugin", "7z-out");
  fs.mkdirSync(out, { recursive: true });
  assert.equal(extractedCandidateFile(temp, expected), null);
  const shell = path.join(out, "shell.bin");
  fs.writeFileSync(shell, "truncated");
  assert.equal(extractedCandidateFile(temp, expected), null);
  assert.throws(() => verifyInstalledFiles(out, expected), /bytes differ/);
  fs.copyFileSync(path.join(pristine, "shell.bin"), shell);
  assert.equal(extractedCandidateFile(temp, expected), "shell.bin");
  assert.throws(() => verifyInstalledFiles(out, expected), /Incomplete/);
  fs.copyFileSync(path.join(pristine, "service.bin"), path.join(out, "service.bin"));
  verifyInstalledFiles(out, expected);
  fs.writeFileSync(path.join(out, "unowned"), "keep");
  assert.throws(() => verifyInstalledFiles(out, expected), /Unexpected installed file/);
  assert.equal(fs.readFileSync(path.join(out, "unowned"), "utf8"), "keep");
});

test("cache evidence distinguishes absent, previous, candidate and foreign bytes without deleting", async t => {
  const { inspectCache } = await import("../scripts/verify-desktop-lifecycle.mjs");
  const { packageInventory } = await import("../scripts/desktop-package-check.mjs");
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "previous.exe"), "old");
  fs.writeFileSync(path.join(root, "candidate.exe"), "next");
  const hashes = packageInventory(root);
  const file = path.join(root, "installer.exe");
  assert.deepEqual(inspectCache(root, hashes), { present: false });
  for (const [bytes, source] of [["old", "previous.exe"], ["next", "candidate.exe"], ["mine", "unknown"]]) {
    fs.writeFileSync(file, bytes);
    const record = inspectCache(root, hashes);
    assert.equal(record.source, source);
    assert.equal(record.bytes, bytes.length);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
  }
});

test("the guest harness rejects a direct host invocation before reading or installing anything", () => {
  const child = spawnSync(process.execPath, [require.resolve("../scripts/verify-desktop-lifecycle.mjs")],
    { windowsHide: true, encoding: "utf8", timeout: 10000 });
  assert.ifError(child.error);
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /Fresh offline Windows Sandbox required; no installation attempted/);
});
