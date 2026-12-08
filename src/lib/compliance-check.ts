import type { ComplianceIssue, ComplianceIssueCategory } from "./types";

interface LocalRule {
  category: ComplianceIssueCategory;
  severity: "high" | "medium" | "info";
  pattern: RegExp;
  message: string;
  suggestion: string;
}

const LOCAL_COMPLIANCE_RULES: readonly LocalRule[] = [
  {
    category: "wechat_policy",
    severity: "high",
    pattern:
      /(?:转发到朋友圈领取|必须转发|不转不是|点在看解锁|集赞领取|长按识别加微信领福利|转发免费领|私聊转账)/g,
    message: "命中微信平台高风险诱导分享/违规引流表述，可能导致文章限流或违规处理。",
    suggestion: "改为温和自然的互动引导，避免以转发、点赞、集赞或加微信作为领取条件。",
  },
  {
    category: "ad_law",
    severity: "high",
    pattern:
      /(?:国家级|世界级|最高级|全网第一|第一品牌|销量第一|100%\s*有效|100%\s*保证|永久有效|零风险|稳赚不赔|彻底根治|绝对有效|史上最强)/g,
    message: "命中广告法常见极限词或绝对化承诺，推广/评测类图文存在合规风险。",
    suggestion: "替换为可核验的客观数据、测试条件或限定范围表述（如“实测显示”“在本次场景中”）。",
  },
  {
    category: "ai_cliche",
    severity: "info",
    pattern:
      /(?:值得注意的是|总而言之|综上所述|在这个快节奏的时代|不仅如此，更令人惊讶的是|不可否认的是|归根结底|让我们一起探讨|显而易见的是|毋庸置疑)/g,
    message: "命中高频 AI 模板过渡套话，容易削弱真实表达感。",
    suggestion: "直接删除过渡词，用具体事实、动作或观点开头会更像真人写作。",
  },
];

const LONG_PARAGRAPH_THRESHOLD = 320;

function scanLineWithRules(
  text: string,
  lineNumber: number,
  prefixLabel: string,
  out: ComplianceIssue[]
): void {
  for (const rule of LOCAL_COMPLIANCE_RULES) {
    rule.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.pattern.exec(text)) !== null) {
      const matchedText = m[0];
      const column = m.index + 1;
      out.push({
        id: `local_${rule.category}_${lineNumber}_${column}_${out.length}`,
        source: "local_rule",
        severity: rule.severity,
        category: rule.category,
        matchedText,
        message: prefixLabel ? `${prefixLabel}${rule.message}` : rule.message,
        suggestion: rule.suggestion,
        line: lineNumber,
        column,
        length: matchedText.length,
      });
    }
  }
}

/**
 * Pure zero-network local pre-publish compliance & AI-cliche scanner.
 * Skips fenced code blocks (``` and ~~~) while keeping exact 1-based line/column positions.
 */
export function runLocalComplianceAudit(input: {
  title: string;
  digest: string;
  markdown: string;
}): ComplianceIssue[] {
  const issues: ComplianceIssue[] = [];
  const title = (input.title ?? "").trim();
  const digest = (input.digest ?? "").trim();

  if (title) {
    scanLineWithRules(title, 0, "标题：", issues);
    const punctCount = (title.match(/[！!？?]/g) ?? []).length;
    if (punctCount >= 3) {
      issues.push({
        id: `local_structure_title_punct_${issues.length}`,
        source: "local_rule",
        severity: "medium",
        category: "structure",
        matchedText: title,
        message: `标题包含 ${punctCount} 个感叹号/问号，可能显得情绪化或接近标题党。`,
        suggestion: "建议精简标点，用明确主题或关键信息吸引点击。",
        line: 0,
        column: 1,
        length: title.length,
      });
    }
  }

  if (digest) {
    scanLineWithRules(digest, 0, "摘要：", issues);
  }

  const lines = (input.markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    const lineNo = i + 1;
    if (!activeFenceChar) {
      const openBacktick = lineText.match(/^\s*(`{3,})([^`]*)$/);
      const openTilde = lineText.match(/^\s*(~{3,})(.*)$/);
      const openMarker = openBacktick?.[1] ?? openTilde?.[1];
      if (openMarker) {
        activeFenceChar = openMarker[0] as "`" | "~";
        activeFenceLen = openMarker.length;
        continue;
      }
    } else {
      const closeFence = new RegExp(`^\\s*${activeFenceChar}{${activeFenceLen},}\\s*$`);
      if (closeFence.test(lineText)) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    scanLineWithRules(lineText, lineNo, "", issues);

    const trimmed = lineText.trim();
    if (
      trimmed.length > LONG_PARAGRAPH_THRESHOLD &&
      !trimmed.startsWith("|") &&
      !trimmed.startsWith("![")
    ) {
      issues.push({
        id: `local_structure_long_${lineNo}_${issues.length}`,
        source: "local_rule",
        severity: "info",
        category: "structure",
        matchedText: `${trimmed.slice(0, 28)}…`,
        message: `第 ${lineNo} 行单段较长（${trimmed.length} 字），在手机端阅读容易产生大段压迫感。`,
        suggestion: "建议按意思拆成 2–3 个短段落，或提炼小标题与列表。",
        line: lineNo,
        column: 1,
        length: Math.min(28, trimmed.length),
      });
    }
  }

  const rank = { high: 0, medium: 1, info: 2 } as const;
  return issues.sort((a, b) => rank[a.severity] - rank[b.severity] || a.line - b.line);
}

/**
 * Resolves a quoted snippet to exact 1-based (line, column, length) in Markdown.
 */
export function locateQuoteInMarkdown(
  markdown: string,
  quote: string
): { line: number; column: number; length: number } | null {
  const needle = (quote ?? "").trim();
  if (!needle) return null;
  const lines = (markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const idx = lines[i].indexOf(needle);
    if (idx !== -1) {
      return {
        line: i + 1,
        column: idx + 1,
        length: needle.length,
      };
    }
  }
  return null;
}
