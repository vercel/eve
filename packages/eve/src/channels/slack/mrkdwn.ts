import {
  escapeSlackText,
  formatSlackLink,
  markdownBoldToSlackMrkdwn,
  slackMrkdwnToMarkdown,
} from "@chat-adapter/slack/format";
import { truncate } from "#channel/text.js";

const BARE_USER_ID = /(?<![<A-Za-z0-9])@([UW](?=[A-Z0-9]*[0-9])[A-Z0-9]{8,12})(?![A-Za-z0-9])/gu;
const BARE_CHANNEL_ID = /(?<![<A-Za-z0-9])#([CG](?=[A-Z0-9]*[0-9])[A-Z0-9]{8,12})(?![A-Za-z0-9])/gu;

export function linkSlackEntityIds(input: string): string {
  if (!input.includes("@") && !input.includes("#")) return input;
  return rewriteSlackText(input, linkPlainSegment);
}

export function formatPromptMrkdwn(prompt: string): string {
  if (!prompt.includes("](")) return markdownBoldToSlackMrkdwn(escapeSlackText(prompt));
  const opaqueSegments: string[] = [];
  const mask = (escaped: string) => `<${opaqueSegments.push(escaped) - 1}>`;
  const maskedPrompt = rewriteSlackText(prompt, escapeSlackText, {
    literal: (text) => mask(escapeSlackText(text)),
    link: (input, start, end) => mask(formatPromptLink(input, start, end)),
    bareUrl: escapeSlackText,
  });
  return markdownBoldToSlackMrkdwn(maskedPrompt).replace(
    /<(\d+)>/gu,
    (placeholder, index: string) => opaqueSegments[Number(index)] ?? placeholder,
  );
}

export function truncatePromptMrkdwn(text: string, maxLength: number): string {
  const ellipsis = "...";
  if (text.length <= maxLength) return text;
  const parts: string[] = [];
  let offset = 0;
  let removed = 0;
  const budget = maxLength - ellipsis.length;
  for (const match of text.matchAll(/<https?:\/\/[^<>|\n]+\|([^<>\n]+)>/giu)) {
    const start = match.index - removed;
    if (text.length - removed <= maxLength || start >= budget) break;
    const token = match[0];
    if (start + token.length <= budget) continue;
    const label = match[1]!;
    parts.push(text.slice(offset, match.index), label);
    offset = match.index + token.length;
    removed += token.length - label.length;
  }
  return truncate(parts.join("") + text.slice(offset), maxLength, ellipsis);
}

function rewriteSlackText(
  input: string,
  plain: (text: string) => string,
  {
    literal = (text) => text,
    link,
    bareUrl = literal,
  }: {
    literal?: (text: string) => string;
    link?: (input: string, start: number, end: number) => string;
    bareUrl?: (text: string) => string;
  } = {},
): string {
  const inlineCodeIndex = input.includes("`") ? buildInlineCodeIndex(input) : undefined;
  let result = "";
  let plainStart = 0;
  let index = 0;
  while (index < input.length) {
    const fencedEnd = matchFencedCodeBlock(input, index);
    if (fencedEnd !== -1) {
      result += plain(input.slice(plainStart, index));
      result += literal(input.slice(index, fencedEnd));
      index = fencedEnd;
      plainStart = index;
      continue;
    }
    const ch = input[index];
    if (ch === "`" && inlineCodeIndex !== undefined) {
      const spanEnd = matchInlineCodeSpan(input, index, inlineCodeIndex);
      if (spanEnd !== -1) {
        result += plain(input.slice(plainStart, index));
        result += literal(input.slice(index, spanEnd));
        index = spanEnd;
        plainStart = index;
        continue;
      }
      index += countRun(input, index, "`");
      continue;
    }
    if (ch === "<") {
      const angleEnd = matchSlackAngleSpan(input, index);
      if (angleEnd !== -1) {
        result += plain(input.slice(plainStart, index));
        result += literal(input.slice(index, angleEnd));
        index = angleEnd;
        plainStart = index;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === "[") {
      const linkEnd = matchMarkdownLink(input, index);
      if (linkEnd !== -1) {
        result += plain(input.slice(plainStart, index));
        result += link?.(input, index, linkEnd) ?? literal(input.slice(index, linkEnd));
        index = linkEnd;
        plainStart = index;
        continue;
      }
      index += 1;
      continue;
    }
    if (ch === "h" && (input.startsWith("https://", index) || input.startsWith("http://", index))) {
      const urlEnd = matchBareUrl(input, index);
      if (urlEnd !== -1) {
        result += plain(input.slice(plainStart, index));
        result += bareUrl(input.slice(index, urlEnd));
        index = urlEnd;
        plainStart = index;
        continue;
      }
    }
    index += 1;
  }
  return result + plain(input.slice(plainStart));
}

function formatPromptLink(input: string, start: number, end: number): string {
  const labelEnd = input.indexOf("](", start + 1);
  const label = input.slice(start + 1, labelEnd);
  const destinationStart = skipHorizontalWhitespace(input, labelEnd + 2);
  const destinationEnd = matchLinkDestination(input, destinationStart);
  const destination = input.slice(destinationStart, destinationEnd);
  const url = destination.startsWith("<") ? destination.slice(1, -1) : destination;
  let escapeStart = start;
  while (input[escapeStart - 1] === "\\") escapeStart -= 1;
  if (
    (start - escapeStart) % 2 !== 0 ||
    input[start - 1] === "!" ||
    label.includes("|") ||
    !/^https?:\/\//iu.test(url) ||
    /[\s<>|\\]/u.test(url) ||
    !URL.canParse(url)
  ) {
    return escapeSlackText(input.slice(start, end));
  }
  return formatSlackLink(escapeSlackText(url), label);
}

function linkPlainSegment(segment: string): string {
  if (segment.length === 0) return "";
  return segment.replace(BARE_USER_ID, "<@$1>").replace(BARE_CHANNEL_ID, "<#$1>");
}

interface InlineCodeIndex {
  readonly blankLineStarts: readonly number[];
  readonly cursors: Map<number, number>;
  readonly runsByLength: Map<number, number[]>;
}

function buildInlineCodeIndex(input: string): InlineCodeIndex {
  const runsByLength = new Map<number, number[]>();
  const blankLineStarts: number[] = [];
  let index = 0;
  while (index < input.length) {
    const ch = input[index];
    if (ch === "`") {
      const len = countRun(input, index, "`");
      let list = runsByLength.get(len);
      if (list === undefined) {
        list = [];
        runsByLength.set(len, list);
      }
      list.push(index);
      index += len;
      continue;
    }
    if (ch === "\n") {
      let next = index + 1;
      if (input[next] === "\r") next += 1;
      if (input[next] === "\n") {
        blankLineStarts.push(index);
      }
    }
    index += 1;
  }
  return { blankLineStarts, cursors: new Map(), runsByLength };
}

function countRun(input: string, start: number, char: string): number {
  let end = start;
  while (end < input.length && input[end] === char) end += 1;
  return end - start;
}

function nextBlankLineAfter(blankLineStarts: readonly number[], pos: number): number {
  let low = 0;
  let high = blankLineStarts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (blankLineStarts[mid]! < pos) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low < blankLineStarts.length ? blankLineStarts[low]! : Infinity;
}

function matchInlineCodeSpan(input: string, start: number, index: InlineCodeIndex): number {
  const ticks = countRun(input, start, "`");
  const positions = index.runsByLength.get(ticks);
  if (positions === undefined) return -1;
  let cursor = index.cursors.get(ticks) ?? 0;
  while (cursor < positions.length && positions[cursor]! <= start) {
    cursor += 1;
  }
  index.cursors.set(ticks, cursor);
  if (cursor >= positions.length) return -1;
  const closePos = positions[cursor]!;
  if (closePos > nextBlankLineAfter(index.blankLineStarts, start + ticks)) {
    return -1;
  }
  return closePos + ticks;
}

function matchFencedCodeBlock(input: string, start: number): number {
  if (start > 0 && input[start - 1] !== "\n") return -1;
  let fenceStart = start;
  let spaces = 0;
  while (spaces < 3 && input[fenceStart] === " ") {
    fenceStart += 1;
    spaces += 1;
  }
  const marker = input[fenceStart];
  if (marker !== "`" && marker !== "~") return -1;
  const openLen = countRun(input, fenceStart, marker);
  if (openLen < 3) return -1;
  let lineEnd = input.indexOf("\n", fenceStart + openLen);
  if (lineEnd === -1) lineEnd = input.length;
  if (marker === "`" && input.slice(fenceStart + openLen, lineEnd).includes("`")) {
    return -1;
  }
  let pos = lineEnd < input.length ? lineEnd + 1 : input.length;
  while (pos < input.length) {
    let closeStart = pos;
    let indent = 0;
    while (indent < 3 && input[closeStart] === " ") {
      closeStart += 1;
      indent += 1;
    }
    let nextNewline = input.indexOf("\n", pos);
    if (nextNewline === -1) nextNewline = input.length;
    if (input[closeStart] === marker) {
      const closeLen = countRun(input, closeStart, marker);
      if (closeLen >= openLen && isRestOfLineBlank(input, closeStart + closeLen, nextNewline)) {
        return nextNewline < input.length ? nextNewline + 1 : nextNewline;
      }
    }
    pos = nextNewline < input.length ? nextNewline + 1 : input.length;
  }
  return input.length;
}

function isRestOfLineBlank(input: string, start: number, lineEnd: number): boolean {
  for (let i = start; i < lineEnd; i += 1) {
    const ch = input[i];
    if (ch !== " " && ch !== "\t" && ch !== "\r") return false;
  }
  return true;
}

function matchSlackAngleSpan(input: string, start: number): number {
  const next = input[start + 1];
  const isSlackToken =
    next === "@" ||
    next === "#" ||
    next === "!" ||
    input.startsWith("https://", start + 1) ||
    input.startsWith("http://", start + 1);
  if (!isSlackToken) return -1;
  let end = start + 2;
  while (end < input.length) {
    const ch = input[end];
    if (ch === ">") return end + 1;
    if (ch === "<" || ch === "\n" || ch === "\r") return -1;
    end += 1;
  }
  return -1;
}

function matchMarkdownLink(input: string, start: number): number {
  let labelEnd = start + 1;
  while (labelEnd < input.length) {
    const ch = input[labelEnd];
    if (ch === "[" || ch === "\n" || ch === "\r") return -1;
    if (ch === "]") break;
    labelEnd += 1;
  }
  if (labelEnd === start + 1 || labelEnd >= input.length || input[labelEnd] !== "]") return -1;
  if (input[labelEnd + 1] !== "(") return -1;

  let pos = skipHorizontalWhitespace(input, labelEnd + 2);
  if (pos >= input.length) return -1;

  const destEnd = matchLinkDestination(input, pos);
  if (destEnd === -1) return -1;
  pos = destEnd;

  if (pos < input.length && input[pos] === ")") return pos + 1;

  const afterSpace = skipHorizontalWhitespace(input, pos);
  if (afterSpace === pos || afterSpace >= input.length) return -1;
  pos = afterSpace;

  if (input[pos] === ")") return pos + 1;

  const titleEnd = matchLinkTitle(input, pos);
  if (titleEnd === -1) return -1;
  pos = skipHorizontalWhitespace(input, titleEnd);

  return pos < input.length && input[pos] === ")" ? pos + 1 : -1;
}

function matchLinkDestination(input: string, start: number): number {
  if (input[start] === "<") {
    let pos = start + 1;
    while (pos < input.length) {
      const ch = input[pos]!;
      if (ch === ">") return pos > start + 1 ? pos + 1 : -1;
      if (ch === "<" || ch === "\n" || ch === "\r") return -1;
      if (ch === "\\") {
        if (pos + 1 >= input.length || input[pos + 1] === "\n" || input[pos + 1] === "\r") {
          return -1;
        }
        pos += 2;
        continue;
      }
      pos += 1;
    }
    return -1;
  }
  let pos = start;
  let parenDepth = 0;
  while (pos < input.length) {
    const ch = input[pos]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (pos + 1 >= input.length || input[pos + 1] === "\n" || input[pos + 1] === "\r") {
        return -1;
      }
      pos += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      if (parenDepth === 0) break;
      parenDepth -= 1;
    } else if (isWhitespaceChar(ch)) {
      break;
    }
    pos += 1;
  }
  if (pos === start || parenDepth !== 0) return -1;
  return pos;
}

function matchLinkTitle(input: string, start: number): number {
  const open = input[start];
  const close = open === '"' ? '"' : open === "'" ? "'" : open === "(" ? ")" : undefined;
  if (close === undefined) return -1;
  let pos = start + 1;
  while (pos < input.length) {
    const ch = input[pos]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (pos + 1 >= input.length || input[pos + 1] === "\n" || input[pos + 1] === "\r") {
        return -1;
      }
      pos += 2;
      continue;
    }
    if (open === "(" && ch === "(") return -1;
    if (ch === close) return pos + 1;
    pos += 1;
  }
  return -1;
}

function skipHorizontalWhitespace(input: string, start: number): number {
  let pos = start;
  while (pos < input.length && (input[pos] === " " || input[pos] === "\t")) {
    pos += 1;
  }
  return pos;
}

function matchBareUrl(input: string, start: number): number {
  const schemeEnd = input.startsWith("https://", start) ? start + 8 : start + 7;
  let end = schemeEnd;
  while (end < input.length) {
    const ch = input[end]!;
    if (isWhitespaceChar(ch) || ch === "<" || ch === ">") break;
    end += 1;
  }
  return end > schemeEnd ? end : -1;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

export function slackMrkdwnToGfm(input: string): string {
  const segments = splitCodeFences(input);
  return segments
    .map((segment) => (segment.kind === "code" ? segment.text : slackToMarkdown(segment.text)))
    .join("");
}

type Segment = { readonly kind: "text" | "code"; readonly text: string };

function splitCodeFences(input: string): Segment[] {
  const segments: Segment[] = [];
  const fenceRe = /```[\s\S]*?```|`[^`\n]+`/gu;
  let lastIndex = 0;
  for (const match of input.matchAll(fenceRe)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      segments.push({ kind: "text", text: input.slice(lastIndex, start) });
    }
    segments.push({ kind: "code", text: match[0] });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < input.length) {
    segments.push({ kind: "text", text: input.slice(lastIndex) });
  }
  return segments;
}

function slackToMarkdown(input: string): string {
  return slackMrkdwnToMarkdown(input.replace(/<!(channel|here|everyone)>/gu, "@$1"));
}
