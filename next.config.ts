import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["juice", "cheerio", "sanitize-html", "highlight.js"],
};

if (process.env.APP_DESKTOP_BUILD === "1") {
  nextConfig.output = "standalone";
  nextConfig.outputFileTracingRoot = process.cwd();
  // Desktop images come directly from the managed local asset route.
  nextConfig.images = { unoptimized: true };
  nextConfig.outputFileTracingExcludes = {
    "**": ["**/node_modules/sharp/**/*", "**/node_modules/@img/sharp-*/**/*"],
  };
}

export default nextConfig;
