"use client";

import Link from "next/link";
import { useEffect, type ReactNode } from "react";
import { Files, House, SlidersHorizontal, ShieldCheck } from "lucide-react";
import { StudioBrand } from "../workbench-ui";

export type StudioNavKey = "home" | "drafts" | "editor" | "settings";

export const APP_PRIOR_PAGE_SESSION_KEY = "wxpub_has_prior_app_page";

/**
 * Pure display & navigation topbar shared across `/`, `/drafts`, `/editor/[id]`, and `/settings`.
 * Intentionally stateless: NEVER owns draft editing or save state.
 */
export function StudioShellHeader({
  activeNav,
  rightSlot,
  onNavigate,
}: {
  activeNav: StudioNavKey;
  rightSlot?: ReactNode;
  onNavigate?: (event: { preventDefault: () => void }, href: string) => void;
}) {
  useEffect(() => {
    if (activeNav !== "editor" && typeof window !== "undefined") {
      try {
        window.sessionStorage.setItem(APP_PRIOR_PAGE_SESSION_KEY, "1");
      } catch {
        // ignore storage restrictions
      }
    }
  }, [activeNav]);
  const navItems: Array<{ key: StudioNavKey; href: string; label: string; icon: typeof House }> = [
    { key: "home", href: "/", label: "工作台", icon: House },
    { key: "drafts", href: "/drafts", label: "文章库", icon: Files },
    { key: "settings", href: "/settings", label: "连接设置", icon: SlidersHorizontal },
  ];

  return (
    <header className="studio-topbar">
      <div className="studio-topbar-left">
        <Link
          href="/"
          aria-label="返回公众号写作工作台首页"
          onNavigate={onNavigate ? (event) => onNavigate(event, "/") : undefined}
          className="studio-home-link"
        >
          <StudioBrand />
        </Link>
        <nav className="studio-nav" aria-label="主导航">
          {navItems.map(({ key, href, label, icon: Icon }) => (
            <Link
              key={key}
              href={href}
              className="studio-nav-link"
              aria-current={activeNav === key ? "page" : undefined}
              onNavigate={onNavigate ? (event) => onNavigate(event, href) : undefined}
            >
              <Icon size={15} aria-hidden="true" />
              <span>{label}</span>
            </Link>
          ))}
        </nav>
      </div>
      <div className="studio-topbar-actions">
        <span className="studio-scope">
          <ShieldCheck size={13} aria-hidden="true" /> 仅建草稿 · 不群发
        </span>
        {rightSlot}
      </div>
    </header>
  );
}
