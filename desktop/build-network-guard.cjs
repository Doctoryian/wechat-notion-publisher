"use strict";
const net = require("node:net");
const dns = require("node:dns");
const path = require("node:path");
const os = require("node:os");
const deny = () => { throw new Error("[audit isolation] only local fixtures are allowed"); };
const isOriginAllowed = (origin) => {
  if (!origin.startsWith("http://127.0.0.1:")) return false;
  if (process.env.A3_AUDIT_RUNNER === "1") return true;
  return [process.env.APP_ALLOWED_MOCK_ORIGINS, process.env.AUDIT_LOCAL_ORIGINS]
    .filter(Boolean).join(",").split(",").some(value => value.trim() === origin);
};
const originalConnect = net.Socket.prototype.connect;
const ownTsxParentIpc = "\\\\?\\pipe\\" + path.join(os.tmpdir(), "tsx-" + os.userInfo().username, process.ppid + ".pipe");
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const targetPath = typeof first === "string" ? first : first?.path;
  if (targetPath === ownTsxParentIpc) return originalConnect.apply(this, args);
  const host = typeof first === "object" ? first?.host : args[1];
  const port = typeof first === "object" ? first?.port : first;
  if (host === "127.0.0.1" && isOriginAllowed("http://127.0.0.1:" + port)) return originalConnect.apply(this, args);
  return deny();
};
for (const resolver of [dns, require("node:dns/promises")]) {
  const lookup = resolver.lookup;
  resolver.lookup = function (host, ...args) {
    if (host === "127.0.0.1") return lookup.call(this, host, ...args);
    return deny();
  };
}
const originalFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const target = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (!isOriginAllowed(target.origin) || target.username || target.password) return deny();
  return originalFetch(input, init);
};
