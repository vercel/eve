import { escapeSlackText, slackMrkdwnToMarkdown } from "#compiled/@chat-adapter/slack/format.js";

const FENCED_CODE_RE = /```[\s\S]*?```/gu;
const CODE_SEGMENT_RE = /```[\s\S]*?```|`[^`\r\n]+`/gu;
const INLINE_CODE_RE = /`[^`\r\n]+`/gu;
const GFM_HEADING_RE = /^([ \t]*)#{1,6}[ \t]+([^\r\n]+)(\r?)$/gmu;
const GFM_BOLD_ITALIC_RE = /(?<!\*)\*\*\*([^\s*](?:[^*\r\n]*[^\s*])?)\*\*\*(?!\*)/gu;
const GFM_BOLD_RE = /(?<!\*)\*\*([^\s*](?:[^*\r\n]*[^\s*])?)\*\*(?!\*)/gu;
const GFM_STRIKE_RE = /(?<!~)~~([^\s~](?:[^~\r\n]*[^\s~])?)~~(?!~)/gu;

export function slackMrkdwnToGfm(input: string): string {
  return splitByPattern(input, CODE_SEGMENT_RE)
    .map((segment) => (segment.kind === "code" ? segment.text : slackToMarkdown(segment.text)))
    .join("");
}

export function formatSlackPromptMrkdwn(input: string): string {
  return gfmFormattingToSlackMrkdwn(escapeSlackText(input));
}

export function gfmFormattingToSlackMrkdwn(input: string): string {
  return splitByPattern(input, FENCED_CODE_RE)
    .map((segment) => (segment.kind === "code" ? segment.text : convertGfmText(segment.text)))
    .join("");
}

type Segment = { readonly kind: "text" | "code"; readonly text: string };

function splitByPattern(input: string, pattern: RegExp): Segment[] {
  const segments: Segment[] = [];
  let lastIndex = 0;
  for (const match of input.matchAll(pattern)) {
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

function convertGfmText(input: string): string {
  const inlineCode: string[] = [];
  let markerPrefix = "\uE000eve_slack_code_";
  while (input.includes(markerPrefix)) markerPrefix += "_";

  let result = input.replace(INLINE_CODE_RE, (code) => {
    const marker = `${markerPrefix}${inlineCode.length}\uE001`;
    inlineCode.push(code);
    return marker;
  });

  result = result.replace(
    GFM_HEADING_RE,
    (full, indent: string, rawHeading: string, cr: string) => {
      const content = rawHeading.replace(/(?:^|[ \t]+)#+[ \t]*$/u, "").trimEnd();
      if (content.length === 0) return full;
      const stripped = content.replace(GFM_BOLD_ITALIC_RE, "_$1_").replace(GFM_BOLD_RE, "$1");
      return stripped.includes("*") ? `${indent}${stripped}${cr}` : `${indent}*${stripped}*${cr}`;
    },
  );

  result = result
    .replace(GFM_BOLD_ITALIC_RE, "*_$1_*")
    .replace(GFM_BOLD_RE, "*$1*")
    .replace(GFM_STRIKE_RE, "~$1~");

  for (const [index, code] of inlineCode.entries()) {
    result = result.replaceAll(`${markerPrefix}${index}\uE001`, code);
  }
  return result;
}
