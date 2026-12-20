"use strict";

const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

const maxInstallerSize = 512 * 1024 * 1024;

async function assertArtifactBytes(file, candidate) {
  const state = await fs.promises.lstat(file);
  if (!state.isFile() || state.isSymbolicLink() || state.size !== candidate.size) {
    throw new Error("安装包大小或文件类型不符。");
  }
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== candidate.sha256) throw new Error("安装包完整性校验失败。");
}

// Internal callers use only the file returned by stageArtifact, in a fresh user temp directory.
async function removeStagedArtifact(file) {
  await fs.promises.rm(file, { force: true });
  await fs.promises.rmdir(path.dirname(file));
}

async function stageArtifact(candidate, openBody, verify) {
  if (path.basename(candidate.file) !== candidate.file || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*\.exe$/.test(candidate.file)) {
    throw new Error("更新安装包文件名无效。");
  }
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "wx-workbench-update-"));
  const file = path.join(dir, candidate.file);
  try {
    let count = 0;
    const bound = new Transform({
      transform(bytes, _encoding, done) {
        count += bytes.length;
        if (count > candidate.size) done(new Error("更新安装包大小超过清单限制。"));
        else done(null, bytes);
      },
    });
    await pipeline(await openBody(), bound, fs.createWriteStream(file, { flags: "wx" }));
    await verify(file, candidate);
    return Object.freeze({ file, candidate });
  } catch (error) {
    try {
      await removeStagedArtifact(file);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "更新被拒绝，且无法清理本次下载目录。");
    }
    throw error;
  }
}

function runInstaller(file, { restart = false } = {}) {
  const keys = ["SystemRoot", "windir", "SystemDrive", "ComSpec", "TEMP", "TMP", "LOCALAPPDATA",
    "APPDATA", "USERPROFILE", "ProgramData", "USERNAME", "USERDOMAIN", "OS", "PROCESSOR_ARCHITECTURE"];
  const env = Object.fromEntries(keys.flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
  env.Path = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  return new Promise((resolve, reject) => {
    const installer = spawn(file, ["/S", "--updated", ...(restart ? ["--force-run"] : [])], {
      cwd: path.dirname(file), env, detached: true, stdio: "ignore", windowsHide: true,
    });
    installer.once("error", reject);
    installer.once("spawn", () => { installer.unref(); resolve(); });
  });
}

module.exports = { maxInstallerSize, assertArtifactBytes, stageArtifact, removeStagedArtifact, runInstaller };
