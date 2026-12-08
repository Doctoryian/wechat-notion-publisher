"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");

const sha256Pattern = /^[0-9a-f]{64}$/i;

function runWindowsPowerShell(script, values = {}, timeout = 30000) {
  const root = process.env.SystemRoot || process.env.windir;
  if (process.platform !== "win32" || !root || !path.isAbsolute(root)) {
    throw new Error("无法使用 Windows 验签工具。");
  }
  const keep = ["SystemRoot", "windir", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "ProgramData"];
  const env = Object.fromEntries(keep.flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
  env.Path = path.join(root, "System32");
  try {
    return execFileSync(path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; " + script],
      { env: { ...env, ...values }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        timeout, maxBuffer: 32 * 1024, windowsHide: true }).trim();
  } catch (error) {
    throw new Error("Windows 签名操作未能完成；未继续安装。", { cause: error });
  }
}

function assertAuthenticode(result, required = {}) {
  if (!sha256Pattern.test(required.signerSha256 ?? "") ||
      result?.status !== "Valid" || result?.type !== "Authenticode" ||
      typeof result.signerSha256 !== "string" ||
      result.signerSha256.toLowerCase() !== required.signerSha256.toLowerCase()) {
    throw new Error("安装包没有可验证的预期发布者签名。");
  }
  if (required.requireTimestamp !== false && result.hasTimestamp !== true) {
    throw new Error("缺少必需的可信时间戳。");
  }
  if (required.productVersion && result.productVersion !== required.productVersion) {
    throw new Error("安装包版本与更新清单不一致。");
  }
  if (required.productName && result.productName !== required.productName) {
    throw new Error("安装包不属于预期的产品。");
  }
}

function inspectExecutable(file) {
  const script = [
    "$p=$env:WX_R1_SIGNATURE_TARGET;",
    "$s=Get-AuthenticodeSignature -LiteralPath $p;",
    "$v=(Get-Item -LiteralPath $p).VersionInfo;",
    "$hash='';",
    "if($null -ne $s.SignerCertificate){",
    "$h=[Security.Cryptography.SHA256]::Create();",
    "try {$hash=[BitConverter]::ToString($h.ComputeHash($s.SignerCertificate.RawData)).Replace('-','')} finally {$h.Dispose()}",
    "};",
    "[pscustomobject]@{status=$s.Status.ToString();type=$s.SignatureType.ToString();signerSha256=$hash;",
    "hasTimestamp=($null -ne $s.TimeStamperCertificate);productVersion=$v.ProductVersion;productName=$v.ProductName}",
    "| ConvertTo-Json -Compress",
  ].join(" ");
  try {
    return JSON.parse(runWindowsPowerShell(script, { WX_R1_SIGNATURE_TARGET: path.resolve(file) }));
  } catch (error) {
    throw new Error("无法确认 Windows 安装包签名。", { cause: error });
  }
}

function verifyExecutable(file, required) {
  assertAuthenticode(inspectExecutable(file), required);
}

module.exports = { assertAuthenticode, runWindowsPowerShell, verifyExecutable };

