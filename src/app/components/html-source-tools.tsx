"use client";

import { AlignLeft, ImagePlus } from "lucide-react";
import type { HtmlSourceDiagnostic } from "@/lib/types";

export function HtmlSourceTools({ diagnostics, checking, checkFailed, formatting, onFormat, onInsertImage, onJump }: {
  diagnostics: HtmlSourceDiagnostic[];
  checking: boolean;
  checkFailed: boolean;
  formatting: boolean;
  onFormat: () => void;
  onInsertImage: () => void;
  onJump: (diagnostic: HtmlSourceDiagnostic) => void;
}) {
  return (
    <div className="mb-2 space-y-2" data-testid="html-source-tools">
      <div className="flex items-center gap-2 flex-wrap">
        <button type="button" className="studio-button studio-button-small" onClick={onFormat}
          disabled={formatting} data-testid="format-html-source">
          <AlignLeft size={14} aria-hidden="true" /> {formatting ? "格式化中…" : "格式化源码"}
        </button>
        <button type="button" className="studio-button studio-button-small" onClick={onInsertImage}>
          <ImagePlus size={14} aria-hidden="true" /> 插入本地图
        </button>
        <span className="studio-muted text-xs" aria-live="polite">
          {checking ? "等待本机兼容检查…" : checkFailed ? "兼容检查未完成，编辑后将重新检查。" : diagnostics.length ? `检查到 ${diagnostics.length} 处${diagnostics.length === 50 ? "（最多显示 50 处）" : ""}` : "未发现已知的源码兼容问题"}
        </span>
      </div>
      {diagnostics.length > 0 && (
        <details className="wb-list-surface text-xs" data-testid="html-source-diagnostics">
          <summary className="cursor-pointer font-semibold">公众号兼容检查 · 点击问题跳转源码</summary>
          <ul className="mt-2 space-y-1 max-h-40 overflow-auto">
            {diagnostics.map((item) => (
              <li key={`${item.from}:${item.message}`}>
                <button type="button" className="py-1 text-left w-full hover:underline"
                  onClick={() => onJump(item)} data-testid="html-source-issue">
                  <span className="studio-badge mr-2" data-tone={item.blocking ? "danger" : "warn"}>
                    {item.line}:{item.column}
                  </span>
                  {item.message}
                </button>
              </li>
            ))}
          </ul>
          <p className="studio-muted mt-2">仅检查本机已知兼容规则；推稿前仍须通过服务端检查。</p>
        </details>
      )}
    </div>
  );
}
