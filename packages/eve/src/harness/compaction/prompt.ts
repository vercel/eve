import type { ModelMessage, ToolResultPart } from "ai";

import { estimateTokens } from "#harness/token-estimate.js";
import { decodeSandboxRef, isSandboxRefUrl } from "#internal/attachments/sandbox-refs.js";

export const COMPACTION_CHECKPOINT_MARKER = "Summary of our conversation so far:";

export const COMPACTION_RESUMPTION_MESSAGE = "Continue.";

const COMPACTION_SYSTEM_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:

- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done, with clear next steps
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work. Write in the same language as the conversation. Do not continue the conversation, answer its questions, or invent facts. Only output the handoff summary.`;

const COMPACTION_CHECKPOINT_PROMPT = `Update the previous checkpoint with the newer information in the conversation. If there is no previous checkpoint, create one from the conversation.

Make completed work explicit so the next model does not repeat it. Keep completed work separate from current and remaining work, and do not describe completed work as pending unless later messages show it must be redone. Preserve exact file paths, function names, commands, error messages, identifiers, and measured values when they are needed to continue.

Large tool outputs are the main thing to compress: reduce each to the findings the next model needs — what was searched or read, what it established, and the exact identifiers involved — rather than reproducing the output. The next model cannot see the originals, so nothing it would need to act on may be lost.`;

const DEGRADED_TEXT_LIMIT = 2_000;
const DEGRADE_SLACK_CHARS = 64;

export const TRANSCRIPT_PAYLOAD_LIMIT = 2_000;
const COMPACT_PAYLOAD_LIMIT = 280;

type ContentPart = Exclude<ModelMessage["content"], string>[number];
type FileLikePart = {
  readonly data?: unknown;
  readonly filename?: unknown;
  readonly mediaType?: unknown;
};
type TranscriptEntry = { content: string; role: ModelMessage["role"] };

export const COMPACTION_PROMPT_ENVELOPE = {
  prompt: formatPromptText("", ""),
  system: COMPACTION_SYSTEM_PROMPT,
};

export function createCompactionPrompt(input: {
  readonly messages: readonly ModelMessage[];
  readonly previousCheckpoint: string | undefined;
  readonly transcriptBudgetTokens?: number;
}): { readonly prompt: string; readonly system: string } {
  const previousCheckpoint = input.previousCheckpoint?.trim() ?? "(none)";
  const entries: TranscriptEntry[] = input.messages.map((message) => ({
    content: renderMessage(message),
    role: message.role,
  }));
  const render = () => renderPrompt(previousCheckpoint, entries);

  const budget = input.transcriptBudgetTokens;
  let excessTokens = budget === undefined ? 0 : estimateTokens(render()) - budget;
  for (const [index, entry] of entries.entries()) {
    if (excessTokens <= 0) break;
    const keep = entry.content.length - Math.ceil(excessTokens * 4) - DEGRADE_SLACK_CHARS;
    const limit = Math.max(DEGRADED_TEXT_LIMIT, keep);
    const degraded = renderMessage(input.messages[index]!, limit);
    if (degraded.length >= entry.content.length) continue;
    excessTokens -= (Buffer.byteLength(entry.content) - Buffer.byteLength(degraded)) / 4;
    entry.content = degraded;
  }
  return { prompt: render(), system: COMPACTION_SYSTEM_PROMPT };
}

function formatPromptText(previousCheckpoint: string, transcript: string): string {
  return (
    `<previous-checkpoint>\n${previousCheckpoint}\n</previous-checkpoint>\n\n` +
    `<conversation>\nConversation transcript:\n${transcript}\n</conversation>\n\n` +
    COMPACTION_CHECKPOINT_PROMPT
  );
}

function renderPrompt(previousCheckpoint: string, entries: readonly TranscriptEntry[]): string {
  const sections = entries.flatMap((entry) => {
    const content = entry.content.trim();
    return content.length === 0 ? [] : [`### ${entry.role}\n${content}`];
  });
  return formatPromptText(
    previousCheckpoint,
    sections.length === 0 ? "(empty)" : sections.join("\n\n"),
  );
}

function joinParts(parts: readonly string[], separator: string): string {
  return parts.filter((part) => part.length > 0).join(separator);
}

function partType(value: unknown): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, "type") : undefined;
}

function payloadLimit(textLimit: number | undefined): number {
  return textLimit === undefined ? TRANSCRIPT_PAYLOAD_LIMIT : COMPACT_PAYLOAD_LIMIT;
}

function renderMessage(message: ModelMessage, textLimit?: number): string {
  const { content } = message;
  if (typeof content === "string") return renderConversationText(content, textLimit);
  const parts = content.map((part) => renderContentPart(part, textLimit));
  return joinParts(parts, "\n").trim();
}

function renderContentPart(part: ContentPart, textLimit?: number): string {
  switch (part.type) {
    case "text":
      return renderConversationText(part.text, textLimit);
    case "file":
      return fileStub(part);
    case "tool-call": {
      const input = renderPayload(part.input, payloadLimit(textLimit));
      return input ? `Called ${part.toolName} with ${input}` : `Called ${part.toolName}`;
    }
    case "tool-result":
      return renderToolResult(part, textLimit);
    default:
      return "";
  }
}

function renderToolResult(
  part: ToolResultPart & { readonly isError?: boolean },
  textLimit?: number,
): string {
  const type = partType(part.output);
  const errored = part.isError === true || type === "error-text" || type === "error-json";
  const head = `Tool ${part.toolName} ${errored ? "errored" : "returned"}`;
  const output = renderToolResultOutput(part.output, payloadLimit(textLimit));
  return output ? `${head} ${output}` : head;
}

function renderToolResultOutput(value: unknown, limit: number): string {
  const parts = contentToolOutputParts(value);
  const rendered =
    parts === undefined
      ? serializeToolResultOutput(value)
      : joinParts(
          parts.map((part) => renderContentToolOutputPart(part, limit)),
          " ",
        );
  return capPayload(rendered, limit);
}

export function serializeToolResultOutput(output: unknown): string {
  const type = partType(output);
  const value = (output as { readonly value?: unknown } | null)?.value;
  if ((type === "text" || type === "error-text") && typeof value === "string") return value;
  return JSON.stringify(output) ?? "";
}

function contentToolOutputParts(value: unknown): readonly unknown[] | undefined {
  const { value: parts } = Object(value) as { readonly value?: unknown };
  return partType(value) === "content" && Array.isArray(parts) ? parts : undefined;
}

function isFileLikePart(part: unknown): part is FileLikePart {
  const type = partType(part);
  return type === "file" || type === "media";
}

export function stubContentOutputFileParts(output: unknown): unknown {
  const parts = contentToolOutputParts(output);
  if (parts === undefined) return output;
  const value = parts.map((part) =>
    isFileLikePart(part) ? { text: fileStub(part), type: "text" } : part,
  );
  return value.some((part, index) => part !== parts[index]) ? { type: "content", value } : output;
}

function renderContentToolOutputPart(part: unknown, limit: number): string {
  if (isFileLikePart(part)) return fileStub(part);
  const candidate = part as { readonly text?: unknown; readonly type?: unknown } | null;
  if (candidate?.type === "text" && typeof candidate.text === "string") return candidate.text;
  return renderPayload(part, limit);
}

function fileStub(part: FileLikePart): string {
  const tagged = part.data as { readonly type?: unknown; readonly url?: unknown } | null;
  const name =
    tagged?.type === "url" && isSandboxRefUrl(tagged.url)
      ? decodeSandboxRef(tagged.url).path
      : part.filename;
  const mediaType = typeof part.mediaType === "string" ? part.mediaType : "unknown";
  return `Attached file ${typeof name === "string" ? name : "attachment"} (${mediaType})`;
}

function renderPayload(value: unknown, limit: number): string {
  return value === undefined ? "" : capPayload(JSON.stringify(value) ?? "", limit);
}

function renderConversationText(value: string, limit?: number): string {
  if (limit === undefined) return value.trim();
  const normalized = value.replace(/\s+/g, " ").trim();
  const capped = `${sliceUtf16Safe(normalized, limit).trimEnd()}…`;
  return normalized.length <= limit ? normalized : capped;
}

export function sliceUtf16Safe(value: string, limit: number): string {
  if (limit <= 0) return "";
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

export function clipMiddleUtf16Safe(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const kept = limit - elisionMarker(value.length).length;
  const head = sliceUtf16Safe(value, Math.ceil(kept * 0.6));
  let tailStart = value.length - (kept - head.length);
  const first = value.charCodeAt(tailStart);
  if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
  return `${head}${elisionMarker(tailStart - head.length)}${value.slice(tailStart)}`;
}

function elisionMarker(omitted: number): string {
  return ` … [${omitted} chars omitted] … `;
}

function capPayload(value: string, limit: number): string {
  return clipMiddleUtf16Safe(value.replace(/\s+/g, " ").trim(), limit);
}
