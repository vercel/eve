import { BOARD_TEXT_MAX } from "./board-limits.ts";

const MAX_RECEIPT_EXCERPT_CHARS = 3000;
const MAX_RECEIPT_EXPERIMENT_CHARS = 512;
const MAX_RECEIPT_UNIT_CHARS = 128;
const MAX_RECEIPT_CHECK_ID_CHARS = 128;
const RECEIPT_TRUNCATION_MARKER = "...[truncated]";
const INLINE_TRUNCATION_MARKER = "...";

function escapeReceiptChar(ch: string): string {
  if (ch === "`") return "\\u0060";
  if (ch === "@") return "\\u0040";
  return ch;
}

function escapeAndLimitInline(raw: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const singleLine = raw.replace(/[\r\n]+/g, " ");
  const prefixLimit = Math.max(0, maxChars - INLINE_TRUNCATION_MARKER.length);
  let full = "";
  let prefix = "";
  for (const ch of singleLine) {
    const piece = escapeReceiptChar(ch);
    if (full.length + piece.length > maxChars) {
      return maxChars >= INLINE_TRUNCATION_MARKER.length
        ? `${prefix}${INLINE_TRUNCATION_MARKER}`
        : INLINE_TRUNCATION_MARKER.slice(0, maxChars);
    }
    full += piece;
    if (full.length <= prefixLimit) prefix = full;
  }
  return full;
}

function escapeAndLimitExcerpt(raw: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const prefixLimit = Math.max(0, maxChars - RECEIPT_TRUNCATION_MARKER.length - 1);
  let full = "";
  let prefix = "";
  for (const ch of raw) {
    const piece = escapeReceiptChar(ch);
    if (full.length + piece.length > maxChars) {
      if (maxChars < RECEIPT_TRUNCATION_MARKER.length) {
        return RECEIPT_TRUNCATION_MARKER.slice(0, maxChars);
      }
      const sep = prefix.length === 0 || prefix.endsWith("\n") ? "" : "\n";
      return `${prefix}${sep}${RECEIPT_TRUNCATION_MARKER}`;
    }
    full += piece;
    if (full.length <= prefixLimit) prefix = full;
  }
  return full;
}

export interface CheckReceiptEntry {
  id: string;
  pass: boolean;
  exit: number;
  output: string;
}

export interface JudgeReceiptEntry {
  id: string;
  pass: boolean;
  cites?: readonly { evidence: string; quote: string }[];
  note?: string;
}

/** Input for rendering a measurement receipt from outputs, checks, and judgments. */
export interface FormatMeasurementReceiptInput {
  experimentId: string;
  baseSha: string;
  headSha: string;
  baseValue?: number;
  headValue?: number;
  delta?: number;
  unit?: string;
  baseOutput?: string;
  headOutput?: string;
  checks?: readonly CheckReceiptEntry[];
  judgments?: readonly JudgeReceiptEntry[];
  evidenceManifestSha256?: string;
  achieved?: boolean;
  maxTotalChars?: number;
}

/** Renders a compact measurement receipt that escapes untrusted text and respects the total character budget. */
export function formatMeasurementReceipt(input: FormatMeasurementReceiptInput): string {
  const maxTotalChars = input.maxTotalChars ?? BOARD_TEXT_MAX;
  const escapedExpId = escapeAndLimitInline(input.experimentId, MAX_RECEIPT_EXPERIMENT_CHARS);
  const hasMetric =
    input.baseValue !== undefined && input.headValue !== undefined && input.delta !== undefined;
  const checks = input.checks ?? [];
  const judgments = input.judgments ?? [];

  const headerLines: string[] = [
    `Measurement receipt for \`${escapedExpId}\` (base \`${input.baseSha.slice(0, 12)}\` -> head \`${input.headSha.slice(0, 12)}\`)`,
  ];
  if (hasMetric) {
    const unit = escapeAndLimitInline(input.unit ?? "", MAX_RECEIPT_UNIT_CHARS);
    const unitSuffix = unit ? ` ${unit}` : "";
    headerLines.push(`- Base value: ${input.baseValue}${unitSuffix}`);
    headerLines.push(`- Head value: ${input.headValue}${unitSuffix}`);
    headerLines.push(`- Delta: ${input.delta}${unitSuffix}`);
  }
  if (input.evidenceManifestSha256) {
    const manifest = escapeAndLimitInline(input.evidenceManifestSha256, MAX_RECEIPT_CHECK_ID_CHARS);
    headerLines.push(`- Evidence manifest: \`${manifest}\``);
  }
  if ((checks.length > 0 || judgments.length > 0) && input.achieved !== undefined) {
    headerLines.push(`- Achieved: ${input.achieved}`);
  }

  const build = (
    baseExcerpt: string,
    headExcerpt: string,
    checkExcerpts: readonly string[],
    judgeExcerpts: readonly string[],
  ) => {
    const lines = [...headerLines];
    if (hasMetric) {
      lines.push(
        "",
        "Base output excerpt (untrusted data; escaped backticks and at-signs):",
        "```",
        baseExcerpt,
        "```",
        "Head output excerpt (untrusted data; escaped backticks and at-signs):",
        "```",
        headExcerpt,
        "```",
      );
    }
    if (checks.length > 0) {
      lines.push("", "Check results (untrusted data; escaped backticks and at-signs):");
      for (let i = 0; i < checks.length; i++) {
        const c = checks[i]!;
        const id = escapeAndLimitInline(c.id, MAX_RECEIPT_CHECK_ID_CHARS);
        lines.push(`- \`${id}\`: ${c.pass ? "pass" : "fail"} (exit ${c.exit})`);
        lines.push("```", checkExcerpts[i] ?? "", "```");
      }
    }
    if (judgments.length > 0) {
      lines.push("", "Judge results (untrusted data; escaped backticks and at-signs):");
      for (let i = 0; i < judgments.length; i++) {
        const j = judgments[i]!;
        const id = escapeAndLimitInline(j.id, MAX_RECEIPT_CHECK_ID_CHARS);
        lines.push(`- \`${id}\`: ${j.pass ? "pass" : "fail"}`);
        lines.push("```", judgeExcerpts[i] ?? "", "```");
      }
    }
    return lines.join("\n");
  };

  const emptyChecks = checks.map(() => "");
  const emptyJudgments = judgments.map(() => "");
  const scaffoldLength = build("", "", emptyChecks, emptyJudgments).length;
  const available = Math.max(0, maxTotalChars - scaffoldLength);
  const slotCount = (hasMetric ? 2 : 0) + checks.length + judgments.length;
  if (slotCount === 0) return build("", "", [], []).slice(0, maxTotalChars);

  const rawSlots: string[] = [];
  if (hasMetric) {
    rawSlots.push(input.baseOutput ?? "", input.headOutput ?? "");
  }
  for (const c of checks) rawSlots.push(c.output);
  for (const j of judgments) {
    const parts: string[] = [];
    if (j.note) parts.push(`note: ${j.note}`);
    for (const cite of j.cites ?? []) {
      parts.push(`cite[${cite.evidence}]: ${cite.quote}`);
    }
    rawSlots.push(parts.join("\n"));
  }

  const perSlotCap = Math.min(MAX_RECEIPT_EXCERPT_CHARS, available);
  let excerpts = rawSlots.map((raw) => escapeAndLimitExcerpt(raw, perSlotCap));
  const totalLen = excerpts.reduce((sum, s) => sum + s.length, 0);
  if (totalLen > available) {
    const evenShare = Math.floor(available / slotCount);
    const small = excerpts.map((s) => s.length <= evenShare);
    const usedBySmall = excerpts.reduce((sum, s, i) => sum + (small[i] ? s.length : 0), 0);
    const largeCount = small.filter((isSmall) => !isSmall).length;
    const remaining = Math.max(0, available - usedBySmall);
    const largeShare = largeCount > 0 ? Math.floor(remaining / largeCount) : 0;
    excerpts = rawSlots.map((raw, i) =>
      small[i] ? excerpts[i]! : escapeAndLimitExcerpt(raw, largeShare),
    );
  }

  const metricOffset = hasMetric ? 2 : 0;
  const baseExcerpt = hasMetric ? excerpts[0]! : "";
  const headExcerpt = hasMetric ? excerpts[1]! : "";
  const checkExcerpts = excerpts.slice(metricOffset, metricOffset + checks.length);
  const judgeExcerpts = excerpts.slice(metricOffset + checks.length);
  return build(baseExcerpt, headExcerpt, checkExcerpts, judgeExcerpts);
}
