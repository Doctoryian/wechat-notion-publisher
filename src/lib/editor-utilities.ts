import type { EditMode } from "./types";

export type TextRange = { from: number; to: number };
export const MATCH_LIMIT = 10000;

export function findLiteral(source: string, query: string, matchCase: boolean): TextRange[] {
  const matches: TextRange[] = [];
  if (!query) return matches;
  // CM positions count one document unit per line ending, even in a CRLF file.
  const text = source.replace(/\r\n?/g, "\n");
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const match of text.matchAll(new RegExp(escaped, matchCase ? "gu" : "giu"))) {
    matches.push({ from: match.index, to: match.index + match[0].length });
    if (matches.length > MATCH_LIMIT) break;
  }
  return matches;
}

export function documentOutline(text: string, mode: EditMode) {
  const headings: { title: string; level: number; line: number }[] = [];
  let fence = "";
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (mode === "html") {
      for (const match of line.matchAll(/<h([1-6])\b[^>]*>(.*?)<\/h\1\s*>/gi)) {
        headings.push({ title: match[2].replace(/<[^>]*>/g, "").trim(), level: Number(match[1]), line: index + 1 });
      }
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !line.slice(marker[0].length).trim()) fence = "";
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    const match = /^ {0,3}(#{1,6})[ \t]+(.+)/.exec(line);
    if (match) headings.push({ title: match[2].replace(/\s+#+\s*$/, "").trim(), level: match[1].length, line: index + 1 });
  }
  return headings;
}

export function writingStats(source: string, mode: EditMode) {
  const text = (mode === "markdown" ? source
    .replace(/!\[[^\]\n]*\]\([^\n)]*\)/g, "")
    .replace(/\[([^\]\n]+)\]\([^\n)]*\)/g, "$1") : source)
    .replace(/<[^>\n]+>/g, " ").replace(/&(?:[A-Za-z]+|#\d+);/g, " ");
  // Count Han characters individually and Latin words/numbers as runs.
  const words = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{Script=Latin}\p{N}]+|[\p{L}]/gu)?.length ?? 0;
  return { words, minutes: words ? Math.ceil(words / 400) : 0 };
}
