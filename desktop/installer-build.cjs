"use strict";

const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// Only in staging: no helper is installed or exposed to the renderer.
function prepareInstaller(appOutDir, output = __dirname) {
  const names = fs.readdirSync(appOutDir, { recursive: true, withFileTypes: true }).map((item) => {
    if (!item.isDirectory() && !item.isFile()) throw new Error("Unexpected link in the application package.");
    return path.relative(appOutDir, path.join(item.parentPath, item.name)).replaceAll("\\", "/") +
      (item.isDirectory() ? "/" : "");
  });
  if (!names.includes("WechatNotionWorkbench.exe") || !names.includes("resources/app.asar") ||
      !names.includes("resources/node/node.exe")) throw new Error("Incomplete desktop package.");
  const digest = createHash("sha256").update(names.sort().join("\n")).digest("hex");
  const guard = path.join(output, "workbench-guard.exe");
  const compiler = path.join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  execFileSync(compiler, ["/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/warnaserror",
    "/out:" + guard, path.join(__dirname, "installer-guard.cs")], { windowsHide: true, stdio: "pipe" });
  // Never recursively remove a location supplied via the wizard, registry or /D.
  // Emit only known entries, children first, even for installs on a different drive than TEMP.
  const remove = names.reverse().map((name) => {
    if (/["$*?\r\n]/.test(name) || name.length > 138) throw new Error("Unsafe installer inventory entry.");
    const local = name.replace(/\/$/, "").replaceAll("/", "\\");
    return (name.endsWith("/") ? "RMDir" : "Delete") + ' "$INSTDIR\\' + local + '"';
  });
  fs.writeFileSync(path.join(output, "workbench-files.nsh"),
    ['!define WB_FILES "' + digest + '"', "!macro wbRemoveKnownFiles", ...remove, "!macroend", ""].join("\n"));
  return { guard, digest };
}

module.exports = { prepareInstaller };
