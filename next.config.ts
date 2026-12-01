import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["juice", "cheerio", "sanitize-html", "highlight.js"],
};

if (process.env.APP_DESKTOP_BUILD === "1") {
  nextConfig.output = "standalone";
  nextConfig.outputFileTracingRoot = process.cwd();
}

export default nextConfig;
