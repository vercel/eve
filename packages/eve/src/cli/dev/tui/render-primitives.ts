import { clipVisible, renderInputText, renderInputWithBlockCursor } from "#cli/ui/terminal-text.js";

import type { AgentTUIInputOption, AgentTUIInputQuestion } from "./runner.js";
import type { Block, BlockKind } from "./blocks.js";
import { layoutPromptInput, visibleLine } from "./line-editor.js";
import type { Theme } from "./theme.js";

export function clip(line: string, width: number): string {
  return clipVisible(line, width);
}

interface PromptInputRowsInput {
  readonly text: string;
  readonly cursor: number;
  readonly width: number;
  readonly theme: Theme;
  readonly caretVisible: boolean;
  readonly ghost: string;
  readonly maxRows: number;
  placeholder?: string;
  inert?: boolean;
}

export function promptInputRows({
  text,
  cursor,
  width,
  theme,
  caretVisible,
  ghost,
  maxRows,
  placeholder,
  inert,
}: PromptInputRowsInput): string[] {
  const c = theme.colors;

  if (text.length === 0 && placeholder !== undefined) {
    const body = renderInputWithBlockCursor({
      ...visibleLine(
        { text: placeholder, cursor: 0 },
        Math.max(1, width - 3),
        theme.glyph.ellipsis,
      ),
      visible: caretVisible,
      inverse: c.inverse,
      render: (segment) => c.dim(renderInputText(segment)),
    });
    return [clip(`${theme.glyph.prompt} ${body}`, width), ""];
  }

  const layout = layoutPromptInput({ text, cursor });
  const visibleCount = Math.min(Math.max(1, maxRows), layout.rows.length);
  const top = Math.max(
    0,
    Math.min(layout.caretRow - visibleCount + 1, layout.rows.length - visibleCount),
  );
  const promptGlyph =
    inert === true
      ? c.dim(theme.glyph.prompt)
      : text.startsWith("/")
        ? theme.glyph.user
        : theme.glyph.prompt;
  const ellipsis = c.dim(theme.glyph.ellipsis);
  const budget = Math.max(1, width - 3);
  const out: string[] = [];
  for (let r = top; r < top + visibleCount; r += 1) {
    const row = layout.rows[r]!;
    let gutter = r === 0 ? promptGlyph : " ";
    if (r === top && top > 0) gutter = ellipsis;
    else if (r === top + visibleCount - 1 && top + visibleCount < layout.rows.length) {
      gutter = ellipsis;
    }

    let body: string;
    if (r === layout.caretRow) {
      const { before, under, after } = visibleLine(
        { text: row.text, cursor: layout.caretOffset },
        budget,
        theme.glyph.ellipsis,
      );
      body = renderInputWithBlockCursor({
        before,
        under,
        after,
        visible: caretVisible,
        inverse: c.inverse,
        render: renderInputText,
      });
      if (ghost.length > 0 && layout.rows.length === 1) body += ghost;
    } else {
      body = renderInputText(row.text);
    }
    out.push(clip(`${gutter} ${body}`, width));
  }
  out.push("");
  return out;
}

export type PreviousBlock = { kind: BlockKind; title?: string; subagentCallId?: string };

export function previousBlockOf(block: Block): PreviousBlock {
  const previous: PreviousBlock = { kind: block.kind };
  if (block.title !== undefined) previous.title = block.title;
  if (block.subagentCallId !== undefined) previous.subagentCallId = block.subagentCallId;
  return previous;
}

export function leadsWithGap(block: Block, previous: PreviousBlock | undefined): boolean {
  if (
    (block.kind === "tool" || block.kind === "task") &&
    (previous?.kind === "user" || previous?.kind === "assistant" || previous?.kind === "question")
  ) {
    return true;
  }
  if (block.kind === "sandbox" && previous?.kind === "sandbox") return false;
  if (previous?.kind === "sandbox" && block.kind !== "sandbox") return true;
  if (previous?.kind === "log") return true;
  return GAP_LEADING_KINDS.has(block.kind);
}

const GAP_LEADING_KINDS: ReadonlySet<BlockKind> = new Set<BlockKind>([
  "user",
  "assistant",
  "reasoning",
  "error",
  "notice",
  "question",
  "connection-auth",
  "sandbox",
  "log",
  "command",
  "warning",
  "flow",
  "turn-stats",
  "session-boundary",
  "agent-header",
]);

export function parseSandboxLogLine(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("eve: ")) return undefined;
  const message = trimmed.slice("eve: ".length);
  return /\bsandbox\b/i.test(message) && !isLowValueSandboxLogLine(message) ? message : undefined;
}

function isLowValueSandboxLogLine(message: string): boolean {
  return (
    /^initializing (?:\d+ )?sandbox templates?\b/i.test(message) ||
    /^initialized \d+ sandbox\b/i.test(message) ||
    /^reused cached sandbox template\b/i.test(message) ||
    /^sandbox template "[^"]+" \([^)]+\): (checking|reusing)\b/i.test(message)
  );
}

export function clipLiveRows(
  rows: readonly string[],
  maxRows: number,
  width: number,
  theme: Theme,
): string[] {
  if (maxRows <= 0) return [];
  if (rows.length <= maxRows) return [...rows];
  if (maxRows <= 1) return [clip(hiddenRowsMarker(rows.length, theme), width)];

  const visibleTailCount = maxRows - 1;
  const hidden = rows.length - visibleTailCount;
  return [
    clip(hiddenRowsMarker(hidden, theme), width),
    ...rows.slice(rows.length - visibleTailCount),
  ];
}

function hiddenRowsMarker(hidden: number, theme: Theme): string {
  const count = hidden.toLocaleString();
  const noun = hidden === 1 ? "row" : "rows";
  return theme.colors.dim(
    `${theme.glyph.dot} ${theme.glyph.ellipsis} ${count} earlier ${noun} hidden while streaming`,
  );
}

export function questionSectionId(requestId: string): string {
  return `question:${requestId}`;
}

export function resolveQuestionText(
  rawText: string,
  question: AgentTUIInputQuestion,
): { optionId?: string; text?: string; label: string } | undefined {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return undefined;

  const normalized = trimmed.toLowerCase();
  const options = question.options ?? [];
  if (options.length > 0) {
    const matched = matchQuestionOption(normalized, options);
    if (matched !== undefined) return { optionId: matched.id, label: matched.label };
  }

  const acceptsFreeform = question.allowFreeform === true || options.length === 0;
  return acceptsFreeform ? { text: trimmed, label: trimmed } : undefined;
}

function matchQuestionOption(
  normalized: string,
  options: ReadonlyArray<AgentTUIInputOption>,
): AgentTUIInputOption | undefined {
  const byId = options.find((option) => option.id.toLowerCase() === normalized);
  if (byId !== undefined) return byId;
  const byLabel = options.find((option) => option.label.toLowerCase() === normalized);
  if (byLabel !== undefined) return byLabel;
  const numericIndex = Number(normalized);
  if (Number.isInteger(numericIndex) && numericIndex > 0 && numericIndex <= options.length) {
    return options[numericIndex - 1];
  }
  return undefined;
}
