#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const args = new Set(process.argv.slice(2).map((a) => a.toLowerCase()));
const checkOnly = args.has("--check-only");
const openBrowser =
  !args.has("--no-browser") && process.env.NO_OPEN_BROWSER !== "1";

const host = "127.0.0.1";
const rawPort = process.env.PORT?.trim() || "3000";
const port = Number(rawPort);

console.log("============================================================");
console.log("  微信公众号创作与草稿工作台 - Windows 本机启动器");
console.log("============================================================");

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`[错误] 无效的端口号 PORT=${rawPort}，请设置为 1–65535 之间的整数。`);
  process.exit(1);
}

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  console.error(
    `[错误] 当前 Node.js 版本为 ${process.versions.node}，需要 Node.js 22+（内置 node:sqlite）。`
  );
  process.exit(1);
}

const nextBin = path.join(rootDir, "node_modules", "next", "dist", "bin", "next");
if (!fs.existsSync(nextBin)) {
  console.error(
    "[错误] 缺少本地依赖 node_modules，请先在项目目录执行: npm install --ignore-scripts"
  );
  process.exit(1);
}

function checkPortAvailable(targetHost, targetPort) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(targetPort, targetHost, () => {
      server.close(() => resolve(true));
    });
  });
}

const portFree = await checkPortAvailable(host, port);
if (!portFree) {
  console.error(
    `[错误] 本地回环端口 ${host}:${port} 已被占用，请关闭占用进程或先执行 set PORT=3001 后重试。`
  );
  process.exit(1);
}

const buildId = path.join(rootDir, ".next", "BUILD_ID");
const hasBuild = fs.existsSync(buildId);
const launchMode = hasBuild ? "start" : "dev";

if (hasBuild) {
  try {
    const buildTime = fs.statSync(buildId).mtimeMs;
    const candidates = ["src", "public", "package.json", "package-lock.json",
      "next.config.ts", "tsconfig.json", "postcss.config.mjs"];
    while (candidates.length) {
      const relative = candidates.pop();
      const fullPath = path.join(rootDir, relative);
      const info = fs.lstatSync(fullPath, { throwIfNoEntry: false });
      if (info?.isDirectory()) {
        for (const child of fs.readdirSync(fullPath)) candidates.push(path.join(relative, child));
      } else if (info?.isFile() && info.mtimeMs > buildTime) {
        console.warn("[提示] 源文件比本机构建更新，页面可能仍是旧版本。需要新版时，先手动执行 npm run build，再重启对应本机服务。");
        break;
      }
    }
  } catch (error) {
    console.warn(`[提示] 未能判断本机构建时效（${error?.code ?? "读取失败"}），原有启动模式不变。`);
  }
}

if (checkOnly) {
  console.log(
    `[自检通过] Node.js ${process.versions.node}、本地依赖、端口 ${host}:${port} 与启动模式 (next ${launchMode}) 均正常。`
  );
  process.exit(0);
}

console.log(`[信息] 启动模式: next ${launchMode}（仅绑定 http://${host}:${port}）`);

const child = spawn(
  process.execPath,
  [nextBin, launchMode, "-H", host, "-p", String(port)],
  {
    cwd: rootDir,
    stdio: "inherit",
    env: process.env,
  }
);

if (openBrowser) {
  const url = `http://${host}:${port}`;
  (async () => {
    for (let i = 0; i < 40; i++) {
      if (child.exitCode !== null) return;
      try {
        const res = await fetch(`${url}/api/session`);
        if (res.ok) {
          if (process.platform === "win32") {
            spawn("cmd.exe", ["/c", "start", "", url], {
              detached: true,
              stdio: "ignore",
              windowsHide: true,
            }).unref();
          }
          return;
        }
      } catch {
        // waiting for server
      }
      await new Promise((r) => setTimeout(r, 350));
    }
  })();
}

child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`[信息] 服务收到信号 ${signal} 已退出。`);
    process.exit(1);
  }
  if (code !== 0) {
    console.error(`[错误] 服务异常退出（退出码 ${code ?? 1}），请查看上方日志信息。`);
  }
  process.exit(code ?? 0);
});
