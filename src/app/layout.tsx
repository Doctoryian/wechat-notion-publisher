import type { Metadata } from "next";
import { DesktopControlsProvider } from "./components/desktop-controls";
import "./globals.css";

export const metadata: Metadata = {
  title: "微信公众号创作与草稿工作台",
  description: "Notion 导入、双模式排版预览与受控微信公众号草稿箱推送工作台",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="min-h-screen antialiased"><DesktopControlsProvider>{children}</DesktopControlsProvider></body>
    </html>
  );
}
