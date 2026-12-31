"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bold,
  Code,
  FileCode2,
  Heading1,
  Heading2,
  Heading3,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  Quote,
  Table2,
  type LucideIcon,
} from "lucide-react";
import type { MarkdownFormatAction, SlashTriggerState } from "./markdown-editor-surface";

interface ToolbarButtonDef {
  action: MarkdownFormatAction;
  label: string;
  icon: LucideIcon;
}

const TOOLBAR_BUTTONS: ToolbarButtonDef[] = [
  { action: "h1", label: "一级标题", icon: Heading1 },
  { action: "h2", label: "二级标题", icon: Heading2 },
  { action: "h3", label: "三级标题", icon: Heading3 },
  { action: "bold", label: "加粗", icon: Bold },
  { action: "italic", label: "斜体", icon: Italic },
  { action: "quote", label: "引用", icon: Quote },
  { action: "ul", label: "无序列表", icon: List },
  { action: "ol", label: "有序列表", icon: ListOrdered },
  { action: "inlineCode", label: "行内代码", icon: Code },
  { action: "codeBlock", label: "代码块", icon: FileCode2 },
  { action: "table", label: "表格", icon: Table2 },
  { action: "hr", label: "分割线", icon: Minus },
  { action: "link", label: "链接", icon: Link2 },
];

export interface SlashCommandItem {
  id: string;
  label: string;
  hint: string;
  keywords: string[];
  icon: LucideIcon;
  snippet?: string;
  cursorOffset?: number;
  triggerImagePicker?: boolean;
}

export const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: "h1",
    label: "一级标题",
    hint: "# 标题",
    keywords: ["h1", "heading", "标题", "一级"],
    icon: Heading1,
    snippet: "# ",
  },
  {
    id: "h2",
    label: "二级标题",
    hint: "## 小节标题",
    keywords: ["h2", "heading", "标题", "二级"],
    icon: Heading2,
    snippet: "## ",
  },
  {
    id: "h3",
    label: "三级标题",
    hint: "### 子标题",
    keywords: ["h3", "heading", "标题", "三级"],
    icon: Heading3,
    snippet: "### ",
  },
  {
    id: "quote",
    label: "引用块",
    hint: "> 重点摘录",
    keywords: ["quote", "blockquote", "callout", "引用"],
    icon: Quote,
    snippet: "> ",
  },
  {
    id: "ul",
    label: "无序列表",
    hint: "- 列表项",
    keywords: ["ul", "list", "bullet", "列表"],
    icon: List,
    snippet: "- ",
  },
  {
    id: "ol",
    label: "有序列表",
    hint: "1. 步骤",
    keywords: ["ol", "number", "有序", "步骤"],
    icon: ListOrdered,
    snippet: "1. ",
  },
  {
    id: "code",
    label: "代码块",
    hint: "```ts ... ```",
    keywords: ["code", "codeblock", "ts", "代码"],
    icon: FileCode2,
    snippet: "```ts\n\n```",
    cursorOffset: 6,
  },
  {
    id: "table",
    label: "表格模板",
    hint: "3 列 GFM 表格",
    keywords: ["table", "表格"],
    icon: Table2,
    snippet: "| 列一 | 列二 | 列三 |\n| :--- | :--- | :--- |\n| 内容 1 | 内容 2 | 内容 3 |",
  },
  {
    id: "hr",
    label: "分割线",
    hint: "---",
    keywords: ["hr", "divider", "分割线"],
    icon: Minus,
    snippet: "---\n",
  },
  {
    id: "image",
    label: "插入本地图片",
    hint: "走本机受控素材校验",
    keywords: ["img", "image", "pic", "图片", "插图"],
    icon: ImagePlus,
    triggerImagePicker: true,
  },
];

/**
 * Selection-scoped Markdown formatting toolbar (A2).
 */
export function MarkdownToolbar({
  onFormat,
  onInsertImageClick,
}: {
  onFormat: (action: MarkdownFormatAction) => void;
  onInsertImageClick: () => void;
}) {
  return (
    <div
      className="md-format-bar"
      role="toolbar"
      aria-label="Markdown 格式工具栏"
      data-testid="md-format-toolbar"
    >
      <div className="md-format-buttons">
        {TOOLBAR_BUTTONS.map(({ action, label, icon: Icon }) => (
          <button
            key={action}
            type="button"
            className="md-format-btn"
            data-testid={`md-fmt-${action}`}
            aria-label={label}
            title={label}
            onMouseDown={(e) => {
              // Keep editor selection active when clicking toolbar buttons
              e.preventDefault();
            }}
            onClick={() => onFormat(action)}
          >
            <Icon size={14} aria-hidden="true" />
          </button>
        ))}
        <span className="md-format-sep" aria-hidden="true" />
        <button
          type="button"
          className="md-format-btn"
          data-testid="md-fmt-image"
          aria-label="插入本地图片"
          title="插入本地图片（也支持拖入或粘贴本机图片）"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onInsertImageClick}
        >
          <ImagePlus size={14} aria-hidden="true" />
        </button>
      </div>
      <span className="md-format-hint">输入 / 唤起快捷块 · 拖入或粘贴本机图片</span>
    </div>
  );
}

/**
 * Cursor-anchored `/` slash command popover (A2):
 * - Replaces ONLY the `/query` range at cursor.
 * - Supports ArrowUp / ArrowDown / Enter / Escape (returning focus to editor).
 */
export function SlashCommandPopover({
  state,
  onSelect,
  onClose,
}: {
  state: SlashTriggerState;
  onSelect: (item: SlashCommandItem) => void;
  onClose: () => void;
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);

  const items = useMemo(() => {
    const q = state.query.trim().toLowerCase();
    if (!q) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.id.includes(q) ||
        item.keywords.some((kw) => kw.toLowerCase().includes(q))
    );
  }, [state.query]);

  const safeIndex = items.length ? Math.min(activeIndex, items.length - 1) : 0;

  useEffect(() => {
    const menu = menuRef.current;
    const option = menu?.querySelectorAll<HTMLElement>('[role="option"]')[safeIndex];
    if (!menu || !option) return;
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < menu.scrollTop) menu.scrollTop = top;
    else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
  }, [safeIndex]);

  useEffect(() => {
    const editor = menuRef.current?.parentElement?.querySelector<HTMLElement>('.cm-content[data-mode="markdown"]');
    if (!editor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || e.ctrlKey || e.metaKey ||
          e.altKey || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (!items.length || e.shiftKey) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((prev) => (prev + delta + items.length) % items.length);
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        onSelect(items[safeIndex]);
      }
    };
    editor.addEventListener("keydown", onKeyDown, true);
    return () => editor.removeEventListener("keydown", onKeyDown, true);
  }, [items, safeIndex, onSelect, onClose]);

  const clampedLeft =
    typeof window !== "undefined"
      ? Math.max(12, Math.min(state.left, window.innerWidth - 260))
      : state.left;
  const clampedTop =
    typeof window !== "undefined"
      ? Math.max(60, Math.min(state.top, window.innerHeight - 280))
      : state.top;

  return (
    <div
      ref={menuRef}
      className="slash-popover"
      role="listbox"
      aria-label="斜杠快捷命令"
      data-testid="slash-command-menu"
      style={{ top: `${clampedTop}px`, left: `${clampedLeft}px` }}
    >
      <div className="slash-popover-head">快捷插入（↑↓ 选择 · Enter 确认 · Esc 关闭）</div>
      {items.length === 0 ? (
        <div className="slash-popover-empty">没有匹配的快捷命令</div>
      ) : (
        items.map((item, idx) => {
          const Icon = item.icon;
          const active = idx === safeIndex;
          return (
            <button
              key={item.id}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={active}
              data-testid={`slash-item-${item.id}`}
              className={`slash-popover-item ${active ? "is-active" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setActiveIndex(idx)}
              onClick={() => onSelect(item)}
            >
              <span className="slash-popover-icon">
                <Icon size={14} aria-hidden="true" />
              </span>
              <span className="slash-popover-text">
                <strong>{item.label}</strong>
                <small>{item.hint}</small>
              </span>
            </button>
          );
        })
      )}
    </div>
  );
}
