"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { html, htmlLanguage } from "@codemirror/lang-html";
import { markdown } from "@codemirror/lang-markdown";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Annotation, Compartment, EditorState, Text } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, placeholder as cmPlaceholder } from "@codemirror/view";
import type { TextRange } from "@/lib/editor-utilities";
import { isAcceptedLocalImageFile } from "@/lib/cover-image-client";

const externalSyncAnnotation = Annotation.define<boolean>();

function detectLineSeparator(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export type MarkdownFormatAction =
  | "h1"
  | "h2"
  | "h3"
  | "bold"
  | "italic"
  | "quote"
  | "ul"
  | "ol"
  | "inlineCode"
  | "codeBlock"
  | "table"
  | "hr"
  | "link";

export interface SlashTriggerState {
  from: number;
  to: number;
  query: string;
  top: number;
  left: number;
}

export interface MarkdownSelectionSnapshot {
  from: number;
  to: number;
  text: string;
}

export interface MarkdownEditorHandle {
  applyFormat: (action: MarkdownFormatAction) => void;
  insertAtCursor: (text: string) => void;
  insertAtCaret: (text: string) => void;
  replaceSlash: (trigger: SlashTriggerState, text: string, cursorOffset?: number) => boolean;
  getSelection: () => { from: number; to: number } | null;
  insertHtmlImage: (assetRef: string, label?: string) => boolean;
  replaceDocument: (text: string) => boolean;
  revealRange: (range: TextRange) => void;
  replaceMatches: (source: string, ranges: TextRange[], replacement: string) => boolean;
  jumpToLine: (line: number, column: number, length: number) => void;
  getDoc: () => string;
  focus: () => void;
}

interface Cm6HostElement extends HTMLDivElement {
  __cm6Inspect?: () => {
    fullDoc: string;
    lines: number;
    lineBreak: string;
    hasStrayNewlineInAnyLine: boolean;
    composing: boolean;
    selection: { from: number; to: number };
  };
}

function computeSlashState(view: EditorView): SlashTriggerState | null {
  if (!view.hasFocus || view.composing || view.compositionStarted) return null;
  const sel = view.state.selection.main;
  if (!sel.empty) return null;
  const line = view.state.doc.lineAt(sel.head);
  const textBeforeCursor = line.text.slice(0, sel.head - line.from);
  // Trigger only when `/` starts the line or follows whitespace, with no spaces in the query
  const match = textBeforeCursor.match(/(^|\s)\/([^\s/]{0,20})$/);
  if (!match) return null;
  const slashLen = match[2].length + 1;
  const from = sel.head - slashLen;
  const to = sel.head;
  const coords = view.coordsAtPos(sel.head);
  if (!coords) return null;
  return {
    from,
    to,
    query: match[2],
    top: coords.bottom + 4,
    left: coords.left,
  };
}

function normalizeNewlinesForDoc(snippet: string, lineBreak: string): string {
  const lf = snippet.replace(/\r\n/g, "\n");
  return lineBreak === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

/**
 * Production CodeMirror 6 Markdown surface:
 * - Preserves LF & CRLF (including same-draft LF <-> CRLF reload via 2-step Compartment reconfigure
 *   + explicit `Text.of(value.split(sep))` + `state.sliceDoc()`).
 * - Protects CJK/Windows IME composition (`view.composing`).
 * - Operations from toolbar & slash menu strictly mutate ONLY current selection or cursor position.
 * - Accepts local image drag/drop & clipboard paste while leaving plain text & URL paste untouched.
 */
export const MarkdownEditorSurface = forwardRef<
  MarkdownEditorHandle,
  {
    value: string;
    mode?: "markdown" | "html";
    onChange: (next: string) => void;
    placeholder?: string;
    onSlashStateChange?: (state: SlashTriggerState | null) => void;
    onSelectionChange?: (selection: MarkdownSelectionSnapshot | null) => void;
    onLocalImageFile?: (file: File) => void;
    onRejectedDropOrPaste?: (message: string) => void;
  }
>(function MarkdownEditorSurface(
  {
    value,
    mode = "markdown",
    onChange,
    placeholder,
    onSlashStateChange,
    onSelectionChange,
    onLocalImageFile,
    onRejectedDropOrPaste,
  },
  ref
) {
  const hostRef = useRef<Cm6HostElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lineSepCompartmentRef = useRef<Compartment>(new Compartment());
  const activeLineSepRef = useRef<"\r\n" | "\n">(detectLineSeparator(value));
  const initialValueRef = useRef(value);
  const placeholderRef = useRef(placeholder ?? "");
  const modeRef = useRef(mode);

  const onChangeRef = useRef(onChange);
  const onSlashRef = useRef(onSlashStateChange);
  const onSelectionRef = useRef(onSelectionChange);
  const onImageFileRef = useRef(onLocalImageFile);
  const onRejectedRef = useRef(onRejectedDropOrPaste);
  const lastSelectionRef = useRef<MarkdownSelectionSnapshot | null>(null);
  onChangeRef.current = onChange;
  onSlashRef.current = onSlashStateChange;
  onSelectionRef.current = onSelectionChange;
  onImageFileRef.current = onLocalImageFile;
  onRejectedRef.current = onRejectedDropOrPaste;

  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const initialSep = detectLineSeparator(initialValueRef.current);
    activeLineSepRef.current = initialSep;
    const isHtml = modeRef.current === "html";

    const theme = EditorView.theme({
      "&": {
        fontSize: "14.5px",
        backgroundColor: "transparent",
        color: "#0f172a",
        minHeight: "280px",
        height: "100%",
      },
      ".cm-scroller": {
        fontFamily:
          'ui-monospace, SFMono-Regular, Menlo, Consolas, "PingFang SC", "Microsoft YaHei", monospace',
        lineHeight: "1.8",
        overflow: "auto",
      },
      ".cm-content": {
        padding: "4px 2px 24px",
        caretColor: "#059669",
      },
      "&.cm-focused": {
        outline: "none",
      },
      ".cm-line": {
        padding: "0",
      },
      ".cm-activeLine": {
        backgroundColor: "rgba(5, 150, 105, 0.035)",
      },
      ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
        backgroundColor: "rgba(5, 150, 105, 0.18)",
      },
      ".cm-placeholder": {
        color: "#94a3b8",
      },
    });

    const handleFilesFromTransfer = (
      files: FileList | File[],
      event: Event
    ): boolean => {
      const list = Array.from(files);
      if (!list.length) return false;
      const imageFiles = list.filter((f) => isAcceptedLocalImageFile(f));
      if (imageFiles.length > 0) {
        event.preventDefault();
        for (const file of imageFiles) {
          onImageFileRef.current?.(file);
        }
        return true;
      }
      // Non-image local file dropped/pasted -> reject explicitly (never upload non-images)
      event.preventDefault();
      onRejectedRef.current?.("仅支持本地 PNG / JPEG / GIF / WebP 图片文件。");
      return true;
    };

    const domHandlers = EditorView.domEventHandlers({
      blur() {
        onSlashRef.current?.(null);
        return false;
      },
      compositionstart() {
        onSlashRef.current?.(null);
        return false;
      },
      compositionend(_event, view) {
        // Let CodeMirror commit the candidate before matching the final query.
        queueMicrotask(() => {
          if (viewRef.current === view) onSlashRef.current?.(computeSlashState(view));
        });
        return false;
      },
      paste(event) {
        const dt = event.clipboardData;
        if (!dt) return false;
        // Collect ONLY real local image files from clipboard; never intercept plain text or URLs!
        const imageFiles: File[] = [];
        const nonImageFiles: File[] = [];
        for (const item of Array.from(dt.items ?? [])) {
          if (item.kind === "file") {
            const file = item.getAsFile();
            if (file) {
              if (isAcceptedLocalImageFile(file)) imageFiles.push(file);
              else nonImageFiles.push(file);
            }
          }
        }
        if (imageFiles.length > 0) {
          event.preventDefault();
          for (const file of imageFiles) {
            onImageFileRef.current?.(file);
          }
          return true;
        }
        if (nonImageFiles.length > 0 && !dt.getData("text/plain")) {
          event.preventDefault();
          onRejectedRef.current?.("仅支持粘贴本地 PNG / JPEG / GIF / WebP 图片文件。");
          return true;
        }
        // Plain text and URLs fall through untouched to CodeMirror's native paste!
        return false;
      },
      dragover(event) {
        const types = Array.from(event.dataTransfer?.types ?? []);
        if (types.includes("Files")) {
          event.preventDefault();
          setDragOver(true);
          return true;
        }
        return false;
      },
      dragleave() {
        setDragOver(false);
        return false;
      },
      drop(event) {
        setDragOver(false);
        const dt = event.dataTransfer;
        if (!dt || !dt.files || dt.files.length === 0) {
          // Plain text / URL drop falls through untouched
          return false;
        }
        return handleFilesFromTransfer(dt.files, event);
      },
    });

    const state = EditorState.create({
      doc: Text.of(initialValueRef.current.split(initialSep)),
      extensions: [
        lineSepCompartmentRef.current.of(EditorState.lineSeparator.of(initialSep)),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        isHtml ? [html({ autoCloseTags: false }), lineNumbers()] : markdown({ pasteURLAsLink: false }),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        EditorView.lineWrapping,
        cmPlaceholder(placeholderRef.current),
        theme,
        domHandlers,
        EditorView.contentAttributes.of({
          "aria-label": isHtml ? "HTML 精修源码编辑器" : "Markdown 正文编辑器",
          "data-mode": isHtml ? "html" : "markdown",
          "data-editor-engine": "codemirror6",
        }),
        EditorView.updateListener.of((update) => {
          if (
            update.docChanged &&
            !update.transactions.every((tr) => tr.annotation(externalSyncAnnotation) === true)
          ) {
            onChangeRef.current(update.state.sliceDoc());
          }
          if (!isHtml && (update.docChanged || update.selectionSet)) {
            onSlashRef.current?.(computeSlashState(update.view));
            const sel = update.state.selection.main;
            let nextSelection: MarkdownSelectionSnapshot | null = null;
            if (!update.view.composing && !sel.empty) {
              const selectedText = update.state.sliceDoc(sel.from, sel.to);
              if (selectedText.trim().length >= 2) {
                const rawFrom = update.state.sliceDoc(0, sel.from).length;
                const rawTo = rawFrom + selectedText.length;
                nextSelection = { from: rawFrom, to: rawTo, text: selectedText };
              }
            }
            const prev = lastSelectionRef.current;
            const changed =
              (prev === null) !== (nextSelection === null) ||
              (prev !== null &&
                nextSelection !== null &&
                (prev.from !== nextSelection.from ||
                  prev.to !== nextSelection.to ||
                  prev.text !== nextSelection.text));
            if (changed) {
              lastSelectionRef.current = nextSelection;
              onSelectionRef.current?.(nextSelection);
            }
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    host.__cm6Inspect = () => {
      let hasStray = false;
      for (let i = 1; i <= view.state.doc.lines; i += 1) {
        const lineText = view.state.doc.line(i).text;
        if (lineText.includes("\r") || lineText.includes("\n")) {
          hasStray = true;
          break;
        }
      }
      const sel = view.state.selection.main;
      return {
        fullDoc: view.state.sliceDoc(),
        lines: view.state.doc.lines,
        lineBreak: view.state.lineBreak,
        hasStrayNewlineInAnyLine: hasStray,
        composing: view.composing,
        selection: { from: sel.from, to: sel.to },
      };
    };

    return () => {
      delete host.__cm6Inspect;
      onSlashRef.current?.(null);
      lastSelectionRef.current = null;
      onSelectionRef.current?.(null);
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Safe external sync (conflict "加载最新版本", AI apply):
  // Reconfigure lineSeparator FIRST, then replace doc using explicit Text.of(value.split(nextSep)).
  useEffect(() => {
    const view = viewRef.current;
    if (!view || view.composing) return;
    const current = view.state.sliceDoc();
    if (value === current) return;

    const nextSep = detectLineSeparator(value);
    if (nextSep !== activeLineSepRef.current) {
      activeLineSepRef.current = nextSep;
      view.dispatch({
        effects: lineSepCompartmentRef.current.reconfigure(
          EditorState.lineSeparator.of(nextSep)
        ),
        annotations: externalSyncAnnotation.of(true),
      });
    }

    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: Text.of(value.split(nextSep)),
      },
      annotations: externalSyncAnnotation.of(true),
    });
  }, [value]);

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        viewRef.current?.focus();
      },
      getDoc() {
        return viewRef.current?.state.sliceDoc() ?? "";
      },
      getSelection() {
        const view = viewRef.current;
        if (!view) return null;
        const sel = view.state.selection.main;
        return { from: sel.anchor, to: sel.head };
      },
      insertHtmlImage(assetRef, label = "图片") {
        const view = viewRef.current;
        if (!view || view.composing || !/^asset:\/\/[a-z0-9_-]+$/i.test(assetRef)) return false;
        const pos = view.state.selection.main.head;
        const source = view.state.doc.toString();
        const tree = htmlLanguage.parser.parse(source);
        for (const side of [-1, 1] as const) {
          let part = tree.resolveInner(pos, side);
          while (part.parent) {
            const inside = part.from < pos && pos < part.to;
            const atIncompleteEnd = part.from < pos && pos === part.to && source[pos - 1] !== ">";
            if ((inside || atIncompleteEnd) && /^(?:OpenTag|CloseTag|SelfClosingTag|Comment|EntityReference)$/.test(part.name)) {
              return false;
            }
            if (inside && part.name === "Element") {
              const tag = part.getChild("OpenTag")?.getChild("TagName");
              if (tag && /^(?:pre|code|script|style|textarea|title)$/i.test(source.slice(tag.from, tag.to))) return false;
              // A table row or list only accepts an image through an actual content child.
              if (tag && /^(?:table|thead|tbody|tfoot|tr|ul|ol)$/i.test(source.slice(tag.from, tag.to))) {
                const content = tree.resolveInner(pos, side);
                let parent = content.parent;
                let insideContentChild = false;
                while (parent && parent.from >= part.from && parent.to <= part.to &&
                  (parent.from !== part.from || parent.to !== part.to)) {
                  const childTag = parent.getChild("OpenTag")?.getChild("TagName");
                  if (childTag && /^(?:li|td|th)$/i.test(source.slice(childTag.from, childTag.to)) &&
                    parent.from < pos && pos < parent.to) {
                    insideContentChild = true;
                    break;
                  }
                  parent = parent.parent;
                }
                if (!insideContentChild) return false;
              }
            }
            part = part.parent;
          }
        }
        const alt = label.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
        const insert = `<img src="${assetRef}" alt="${alt}" />`;
        view.dispatch({ changes: { from: pos, insert }, selection: { anchor: pos + insert.length }, scrollIntoView: true });
        view.focus();
        return true;
      },
      revealRange(range) {
        const view = viewRef.current;
        if (!view || view.composing || range.from < 0 || range.to > view.state.doc.length) return;
        view.dispatch({ selection: { anchor: range.from, head: range.to }, scrollIntoView: true });
      },
      replaceMatches(source, ranges, replacement) {
        const view = viewRef.current;
        if (!view || view.composing || !ranges.length || view.state.sliceDoc() !== source) return false;
        const insert = Text.of(replacement.split(/\r\n?|\n/));
        view.dispatch({
          changes: ranges.map(({ from, to }) => ({ from, to, insert })),
          selection: { anchor: ranges[0].from + insert.length },
          scrollIntoView: true,
          annotations: isolateHistory.of("full"),
        });
        return true;
      },
      replaceDocument(text) {
        const view = viewRef.current;
        if (!view || view.composing) return false;
        const lb = view.state.lineBreak;
        const insert = Text.of(normalizeNewlinesForDoc(text, lb).split(lb));
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert },
          annotations: isolateHistory.of("full"),
        });
        view.focus();
        return true;
      },
      jumpToLine(line, column, length) {
        const view = viewRef.current;
        if (!view || view.composing || line < 1 || line > view.state.doc.lines) return;
        const row = view.state.doc.line(line);
        const from = Math.min(row.to, row.from + Math.max(0, column - 1));
        view.dispatch({ selection: { anchor: from, head: Math.min(row.to, from + length) }, scrollIntoView: true });
        view.focus();
      },
      insertAtCursor(rawText: string) {
        const view = viewRef.current;
        if (!view) return;
        const lb = view.state.lineBreak;
        const normalized = normalizeNewlinesForDoc(rawText, lb);
        const inserted = Text.of(normalized.split(lb));
        const { from, to } = view.state.selection.main;
        view.dispatch({
          changes: { from, to, insert: inserted },
          selection: { anchor: from + inserted.length },
          scrollIntoView: true,
        });
        view.focus();
      },
      insertAtCaret(rawText: string) {
        const view = viewRef.current;
        if (!view) return;
        const lb = view.state.lineBreak;
        const normalized = normalizeNewlinesForDoc(rawText, lb);
        const inserted = Text.of(normalized.split(lb));
        const pos = view.state.selection.main.head;
        view.dispatch({
          changes: { from: pos, to: pos, insert: inserted },
          selection: { anchor: pos + inserted.length },
          scrollIntoView: true,
        });
        view.focus();
      },
      replaceSlash(trigger, rawText, cursorOffset) {
        const view = viewRef.current;
        if (!view) return false;
        const current = computeSlashState(view);
        if (!current || current.from !== trigger.from || current.to !== trigger.to || current.query !== trigger.query) {
          return false;
        }
        const { from, to } = current;
        const lb = view.state.lineBreak;
        const normalized = normalizeNewlinesForDoc(rawText, lb);
        const inserted = Text.of(normalized.split(lb));
        const anchor =
          cursorOffset !== undefined
            ? from + Math.min(cursorOffset, inserted.length)
            : from + inserted.length;
        view.dispatch({
          changes: { from, to, insert: inserted },
          selection: { anchor },
          scrollIntoView: true,
        });
        view.focus();
        return true;
      },
      applyFormat(action: MarkdownFormatAction) {
        const view = viewRef.current;
        if (!view) return;
        const lb = view.state.lineBreak;
        const { from, to } = view.state.selection.main;
        const selected = view.state.sliceDoc(from, to);

        const wrapInline = (prefix: string, suffix: string, fallback: string) => {
          const content = selected || fallback;
          const insertedText = Text.of(`${prefix}${content}${suffix}`.split(lb));
          view.dispatch({
            changes: { from, to, insert: insertedText },
            selection: selected
              ? { anchor: from + insertedText.length }
              : { anchor: from + prefix.length, head: from + prefix.length + content.length },
            scrollIntoView: true,
          });
          view.focus();
        };

        const prefixSelectedLines = (makePrefix: (index: number) => string) => {
          const startLine = view.state.doc.lineAt(from);
          const effectiveTo =
            to > from && view.state.doc.lineAt(to).from === to ? to - 1 : to;
          const endLine = view.state.doc.lineAt(Math.max(from, effectiveTo));
          const lines: string[] = [];
          for (let lineNo = startLine.number; lineNo <= endLine.number; lineNo += 1) {
            const line = view.state.doc.line(lineNo);
            lines.push(`${makePrefix(lineNo - startLine.number)}${line.text}`);
          }
          const insertedText = Text.of(lines);
          view.dispatch({
            changes: { from: startLine.from, to: endLine.to, insert: insertedText },
            selection: { anchor: startLine.from + insertedText.length },
            scrollIntoView: true,
          });
          view.focus();
        };

        switch (action) {
          case "bold":
            wrapInline("**", "**", "加粗文字");
            return;
          case "italic":
            wrapInline("*", "*", "斜体文字");
            return;
          case "inlineCode":
            wrapInline("`", "`", "code");
            return;
          case "link": {
            const label = selected || "链接文字";
            const insertedText = Text.of(`[${label}](https://)`.split(lb));
            const labelDocLen = Text.of(label.split(lb)).length;
            const urlStart = from + labelDocLen + 3;
            view.dispatch({
              changes: { from, to, insert: insertedText },
              selection: { anchor: urlStart, head: urlStart + "https://".length },
              scrollIntoView: true,
            });
            view.focus();
            return;
          }
          case "h1":
            prefixSelectedLines(() => "# ");
            return;
          case "h2":
            prefixSelectedLines(() => "## ");
            return;
          case "h3":
            prefixSelectedLines(() => "### ");
            return;
          case "quote":
            prefixSelectedLines(() => "> ");
            return;
          case "ul":
            prefixSelectedLines(() => "- ");
            return;
          case "ol":
            prefixSelectedLines((idx) => `${idx + 1}. `);
            return;
          case "codeBlock": {
            const body = selected || "console.log('hello');";
            const snippet = normalizeNewlinesForDoc(`\`\`\`ts\n${body}\n\`\`\``, lb);
            const insertedText = Text.of(snippet.split(lb));
            view.dispatch({
              changes: { from, to, insert: insertedText },
              selection: { anchor: from + insertedText.length },
              scrollIntoView: true,
            });
            view.focus();
            return;
          }
          case "table": {
            const snippet = normalizeNewlinesForDoc(
              `| 列一 | 列二 | 列三 |\n| :--- | :--- | :--- |\n| 内容 1 | 内容 2 | 内容 3 |`,
              lb
            );
            const insertedText = Text.of(snippet.split(lb));
            view.dispatch({
              changes: { from, to, insert: insertedText },
              selection: { anchor: from + insertedText.length },
              scrollIntoView: true,
            });
            view.focus();
            return;
          }
          case "hr": {
            const snippet = normalizeNewlinesForDoc(`\n---\n`, lb);
            const insertedText = Text.of(snippet.split(lb));
            view.dispatch({
              changes: { from, to, insert: insertedText },
              selection: { anchor: from + insertedText.length },
              scrollIntoView: true,
            });
            view.focus();
            return;
          }
        }
      },
    }),
    []
  );

  return (
    <div
      className={`cm6-editor-frame ${dragOver ? "is-dragover" : ""}`}
      data-testid={mode === "html" ? "cm6-html-frame" : "cm6-markdown-frame"}
    >
      {dragOver && (
        <div className="cm6-drop-overlay" aria-live="polite">
          松开即可将本地图片保存至受控目录并插入当前位置
        </div>
      )}
      <div
        ref={hostRef}
        className="cm6-editor-host"
        data-testid={mode === "html" ? "cm6-html-editor" : "cm6-markdown-editor"}
      />
    </div>
  );
});
