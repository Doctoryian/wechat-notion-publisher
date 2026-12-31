import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const desktop = createRequire(new URL("../desktop/package.json", import.meta.url));
const asar = desktop("@electron/asar");
const { releaseProduct, fileName, releaseVersion } = desktop("./release-update.cjs");
const readJson = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const sha256 = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase();
const requiredSteps = ["typecheck", "lint", "test", "desktop-test", "build", "path-scan", "shell-lint", "pack"];

function* regularFiles(dir) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) yield* regularFiles(file);
    else if (item.isFile()) yield file;
    else throw new Error("Unexpected link in package inputs or payload");
  }
}

// Hash staged files, not a Git tree: the checkout can include unpublished or untracked work.
export function stagedSource(work, web) {
  const files = new Map();
  const add = (name, file) => files.set(name.replaceAll("\\", "/"), sha256(file));
  for (const dir of ["src", "scripts", "tests", "public"]) {
    const root = path.join(web, dir);
    if (dir === "public" && !fs.existsSync(root)) continue;
    for (const file of regularFiles(root)) add(path.relative(web, file), file);
  }
  for (const name of ["package.json", "package-lock.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs", "eslint.config.mjs"]) {
    add(name, path.join(web, name));
  }
  const shell = path.join(work, "shell");
  for (const entry of fs.readdirSync(shell, { withFileTypes: true })) {
    // installer-build.cjs emits these outputs in afterPack, after hashing the input.
    if (["workbench-guard.exe", "workbench-files.nsh"].includes(entry.name)) continue;
    if (entry.isFile()) add(`desktop/${entry.name}`, path.join(shell, entry.name));
  }
  add("THIRD_PARTY_NOTICES.txt", path.join(work, "THIRD_PARTY_NOTICES.txt"));
  const hash = createHash("sha256");
  for (const key of [...files.keys()].sort()) hash.update(`${JSON.stringify([key, files.get(key)])}\n`);
  return { files: files.size, sha256: hash.digest("hex").toUpperCase() };
}

const normalizePath = value => value.replace(/[\\/]+/g, "/").toLowerCase();
export function verifyPublicPaths(dir, privateRoots) {
  const markers = privateRoots.filter(Boolean).flatMap(root => {
    const normal = normalizePath(root);
    const windows = normal.replaceAll("/", "\\");
    return [normal, encodeURI(normal), encodeURIComponent(normal), encodeURI(windows), encodeURIComponent(windows)]
      .map(value => value.toLowerCase());
  });
  assert.ok(markers.length, "No path markers supplied");
  let count = 0;
  for (const file of regularFiles(dir)) {
    const bytes = fs.readFileSync(file);
    const matches = text => {
      const normalized = normalizePath(text);
      return markers.some(marker => normalized.includes(marker));
    };
    if (matches(bytes.toString("utf8")) || (bytes.includes(0) &&
        (matches(bytes.toString("utf16le")) || matches(bytes.toString("utf16le", 1))))) {
      throw new Error(`Private build path found in packaged file: ${path.relative(dir, file)}`);
    }
    count++;
  }
  assert.ok(count, "Empty packaged directory");
  return count;
}

export function assertManualReceipt(receipt, version, runId) {
  assert.ok(releaseVersion(version), "Invalid candidate version");
  assert.equal(receipt.version, version);
  assert.equal(receipt.runId, runId);
  assert.equal(receipt.installer, fileName(version));
  assert.equal(receipt.profile, "release-candidate");
  assert.equal(receipt.runtimeMode, "product");
  assert.equal(receipt.updatePolicy, "notify");
  assert.equal(receipt.signed, false);
  assert.equal(receipt.releaseUpdateEnabled, false);
  assert.match(receipt.sha256, /^[A-F0-9]{64}$/);
  assert.match(receipt.source?.sha256, /^[A-F0-9]{64}$/);
  for (const name of requiredSteps) assert.equal(receipt.steps?.[name], 0, `${name} did not pass`);
}

// Read the actual PE resources, not the builder flags or the shell's cached icons.
export function verifyWindowsResources(archive, version) {
  const { NtExecutable, NtExecutableResource, Resource, Data } = desktop("resedit");
  const icons = Data.IconFile.from(fs.readFileSync(desktop.resolve("./workbench.ico"))).icons;
  const appDir = path.dirname(path.dirname(archive));
  const app = path.join(appDir, `${releaseProduct.executableName}.exe`);
  for (const file of [app, path.join(path.dirname(appDir), fileName(version))]) {
    const { entries } = NtExecutableResource.from(NtExecutable.from(fs.readFileSync(file)));
    const [info] = Resource.VersionInfo.fromEntries(entries);
    const values = info.getStringValues(info.getAllLanguagesForStringValues()[0]);
    assert.equal(values.ProductName, releaseProduct.productName);
    assert.equal(values.FileDescription, releaseProduct.productName);
    assert.equal(values.FileVersion, version);
    assert.equal(values.ProductVersion, file === app ? `${version}.0` : version);
    const [group] = Resource.IconGroupEntry.fromEntries(entries);
    assert.equal(group.icons.length, icons.length);
    for (const { data } of icons) {
      const frame = group.icons.find((icon) => (icon.width || 256) === data.width && icon.width === icon.height);
      const resource = entries.find((e) => e.type === 3 && e.id === frame?.iconID && e.lang === group.lang);
      assert.ok(resource && Buffer.from(resource.bin).equals(Buffer.from(data.bin)), `wrong icon at ${data.width}`);
    }
    if (file === app) {
      const integrity = entries.find((e) => e.type === "INTEGRITY" && e.id === "ELECTRONASAR");
      const record = JSON.parse(Buffer.from(integrity.bin)).find((e) => e.file === "resources\\app.asar");
      assert.equal(record.alg, "SHA256");
      assert.equal(record.value, createHash("sha256").update(asar.getRawHeader(archive).headerString).digest("hex"));
    }
  }
  console.log(`PE PASS product name, version, ${icons.length} icon sizes, setup and ASAR integrity`);
}

export function packageInventory(appDir) {
  const files = {};
  for (const file of regularFiles(appDir)) {
    const name = path.relative(appDir, file).replaceAll("\\", "/");
    files[name] = sha256(file);
  }
  return files;
}

function checkCandidate(work, delivery, version, inventory) {
  assert.equal(path.basename(work), path.basename(delivery));
  const receipt = readJson(path.join(delivery, "build.json"));
  assertManualReceipt(receipt, version, path.basename(work));
  const checksum = fs.readFileSync(path.join(delivery, "SHA256.txt"), "ascii").trimEnd();
  assert.equal(checksum, `${receipt.sha256}  ${receipt.installer}`);
  for (const dir of [delivery, path.join(work, "dist")]) {
    assert.equal(sha256(path.join(dir, receipt.installer)), receipt.sha256, "Installer hash mismatch");
  }
  for (const name of requiredSteps) {
    const log = fs.readFileSync(path.join(delivery, "logs", `${name}.log`));
    const encoding = log[0] === 255 && log[1] === 254 ? "utf16le" : "utf8";
    assert.equal(log.toString(encoding).replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/).at(-1), `${name} exit=0`);
  }
  const appDir = path.join(work, "dist", "win-unpacked");
  const archive = path.join(appDir, "resources", "app.asar");
  assert.equal(sha256(archive), receipt.asarSha256);
  assert.equal(sha256(path.join(appDir, `${releaseProduct.executableName}.exe`)), receipt.executableSha256);
  const pkg = JSON.parse(asar.extractFile(archive, "package.json"));
  assert.equal(pkg.version, version);
  assert.equal(pkg.name, releaseProduct.packageName);
  assert.equal(pkg.workbenchRuntime, "product");
  assert.deepEqual(pkg.workbenchRelease, { schema: 1, kind: "notify" });
  verifyWindowsResources(archive, version);
  if (inventory) fs.writeFileSync(inventory, JSON.stringify(packageInventory(appDir)), { flag: "wx" });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, ...args] = process.argv.slice(2);
  if (action === "candidate") checkCandidate(...args);
  else if (action === "source") console.log(JSON.stringify(stagedSource(...args)));
  else if (action === "scan") console.log(`PATH PASS files=${verifyPublicPaths(args[0], args.slice(1))}`);
  else throw new Error("Unknown package verification action");
}
