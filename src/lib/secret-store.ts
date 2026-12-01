import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getDataDir, isIsolatedTestMode } from "./env-isolation";

interface SecretVaultFile {
  version: 1;
  protection: "windows-dpapi" | "isolated-test-mock";
  entries: Record<string, string>;
}

const isolatedMemorySecrets = new Map<string, string>();

function getVaultPath(): string {
  return path.join(getDataDir(), "secrets.vault.json");
}

function readVault(): SecretVaultFile {
  const vaultPath = getVaultPath();
  const protection = isIsolatedTestMode() ? "isolated-test-mock" : "windows-dpapi";
  if (!fs.existsSync(vaultPath)) return { version: 1, protection, entries: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
  } catch {
    throw new Error("凭据库无法读取或文件已损坏（保留原文件，不自动重置）。");
  }
  if (typeof parsed !== "object" || parsed === null || !("entries" in parsed) ||
      typeof parsed.entries !== "object" || parsed.entries === null || Array.isArray(parsed.entries) ||
      !("version" in parsed) || parsed.version !== 1 ||
      Object.values(parsed.entries).some((entry) => typeof entry !== "string")) {
    throw new Error("凭据库格式无效（保留原文件，不自动重置）。");
  }
  if (!("protection" in parsed) || parsed.protection !== protection) {
    throw new Error("凭据库保护模式不匹配（保留原文件，不自动重置）。");
  }
  return parsed as SecretVaultFile;
}

function writeVaultAtomic(vault: SecretVaultFile): void {
  const vaultPath = getVaultPath();
  const tmpPath = `${vaultPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(vault, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, vaultPath);
}

function runDpapi(operation: "Protect" | "Unprotect", input: string): string {
  if (process.platform !== "win32") {
    throw new Error("当前系统不支持 Windows DPAPI，拒绝降级为明文存储。");
  }
  const root = process.env.SystemRoot ?? process.env.windir;
  if (!root || !path.isAbsolute(root)) throw new Error("未能定位 Windows 系统目录。");
  const powershell = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop';",
    "Add-Type -AssemblyName System.Security;",
    "$bytes = [Convert]::FromBase64String($env:DPAPI_INPUT);",
    "$result = [System.Security.Cryptography.ProtectedData]::" + operation +
      "($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
    "[Convert]::ToBase64String($result)",
  ].join(" ");
  try {
    const out = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      env: { ...process.env, DPAPI_INPUT: input },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    if (!out) throw new Error("DPAPI 返回空结果。");
    return out;
  } catch {
    // Do not propagate subprocess stdout, stderr, or input to logs or API responses.
    throw new Error(operation === "Protect"
      ? "Windows DPAPI 加密失败（拒绝降级为明文存储）。"
      : "Windows DPAPI 解密失败。");
  }
}

export function saveSecret(secretValue: string, existingRef?: string): string {
  const ref = existingRef || `sec_${crypto.randomBytes(12).toString("hex")}`;
  const vault = readVault();
  if (isIsolatedTestMode()) {
    vault.entries[ref] = Buffer.from(secretValue, "utf8").toString("base64");
    writeVaultAtomic(vault);
    isolatedMemorySecrets.set(ref, secretValue);
  } else {
    vault.entries[ref] = runDpapi("Protect", Buffer.from(secretValue, "utf8").toString("base64"));
    writeVaultAtomic(vault);
  }
  return ref;
}

export function getSecret(secretRef: string | null | undefined): string | null {
  if (!secretRef) return null;
  if (isIsolatedTestMode()) {
    if (isolatedMemorySecrets.has(secretRef)) {
      return isolatedMemorySecrets.get(secretRef) ?? null;
    }
    const vault = readVault();
    const encoded = vault.entries[secretRef];
    if (!encoded) return null;
    return Buffer.from(encoded, "base64").toString("utf8");
  }
  const vault = readVault();
  const cipher = vault.entries[secretRef];
  if (!cipher) return null;
  return Buffer.from(runDpapi("Unprotect", cipher), "base64").toString("utf8");
}

export function hasSecret(secretRef: string | null | undefined): boolean {
  if (!secretRef) return false;
  if (isIsolatedTestMode() && isolatedMemorySecrets.has(secretRef)) {
    return true;
  }
  const vault = readVault();
  return Boolean(vault.entries[secretRef]);
}

export function deleteSecret(secretRef: string | null | undefined): void {
  if (!secretRef) return;
  isolatedMemorySecrets.delete(secretRef);
  const vault = readVault();
  if (secretRef in vault.entries) {
    delete vault.entries[secretRef];
    writeVaultAtomic(vault);
  }
}

export function clearIsolatedSecretsForTest(): void {
  if (isIsolatedTestMode()) {
    isolatedMemorySecrets.clear();
  }
}
