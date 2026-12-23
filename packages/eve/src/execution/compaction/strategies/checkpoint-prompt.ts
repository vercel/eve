import type { ModelMessage } from "ai";

import { readSandboxRefMeta } from "#shared/attachments/media-metadata.js";
import { utf8ByteLength } from "#shared/bytes.js";

export const COMPACTION_RESUMPTION_MESSAGE = "Continue.";

export const COMPACTION_PROMPT_OVERHEAD_TOKENS = 566;

const COMPACTION_SYSTEM_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.

Include:

- Current progress and key decisions made
- Important context, constraints, or user preferences
- What remains to be done, with clear next steps
- Any critical data, examples, or references needed to continue

Be concise, structured, and focused on helping the next LLM seamlessly continue the work. Write in the same language as the conversation. Do not continue the conversation, answer its questions, or invent facts. Only output the handoff summary.`;

const COMPACTION_CHECKPOINT_PROMPT = `Write a standalone checkpoint that completely replaces the previous checkpoint, incorporating newer information from the conversation (or create one from the conversation if there is no previous checkpoint). The previous checkpoint is discarded and the next model will not see it, so carry forward everything still needed and never refer back to an earlier checkpoint (such as "as before" or "unchanged from earlier checkpoint").

Carry forward active user instructions, rules, and constraints verbatim until the user changes or cancels them. Do not omit earlier rules, replace them with references, or rewrite them to justify a violation — record any violation separately.

Make completed work explicit so the next model does not repeat it. Keep completed work separate from current and remaining work, and do not describe completed work as pending unless later messages show it must be redone. Preserve exact file paths, function names, commands, error messages, identifiers, and measured values when they are needed to continue.

Large tool outputs are the main thing to compress: reduce each to the findings the next model needs — what was searched or read, what it established, and the exact identifiers involved — rather than reproducing the output. The next model cannot see the originals, so nothing it would need to act on may be lost. Aim for about 1,000 words, expanding when needed for user instructions and critical continuation details.`;

const DEGRADED_TEXT_LIMIT = 2_000;
const DEGRADE_SLACK_CHARS = 64;
const MIN_CHECKPOINT_CLIP_CHARS = 40;
const MIN_DEGRADED_ENTRY_CHARS = 16;

interface CompactionTranscriptEntry {
  readonly content: string;
  readonly role: ModelMessage["role"];
}

interface CompactionPrompt {
  readonly prompt: string;
  readonly system: string;
}

export const COMPACTION_PROMPT_ENVELOPE = {
  prompt: formatCompactionPrompt({ previousCheckpoint: "", transcript: "" }),
  system: COMPACTION_SYSTEM_PROMPT,
} satisfies CompactionPrompt;

export function estimateCompactionPromptTokens(
  estimate: (messages: readonly ModelMessage[]) => number,
  previousCheckpoint: string,
  transcript = "(empty)",
): number {
  return estimate([
    { content: COMPACTION_SYSTEM_PROMPT, role: "system" },
    {
      content: formatCompactionPrompt({ previousCheckpoint, transcript }),
      role: "user",
    },
  ]);
}

export function createCompactionPrompt(input: {
  readonly estimate: (messages: readonly ModelMessage[]) => number;
  readonly messages: readonly ModelMessage[];
  readonly previousCheckpoint: string | undefined;
  readonly transcriptBudgetTokens?: number;
}): CompactionPrompt | undefined {
  const entries = input.messages.map((message) => ({
    content: renderCompactionMessageContent(message),
    role: message.role,
  }));
  const initialCheckpoint = input.previousCheckpoint?.trim() ?? "(none)";

  if (input.transcriptBudgetTokens === undefined) {
    return {
      prompt: formatCompactionPrompt({
        previousCheckpoint: initialCheckpoint,
        transcript: formatCompactionTranscript(entries),
      }),
      system: COMPACTION_SYSTEM_PROMPT,
    };
  }

  const degraded = degradeOversizedTranscript(
    {
      estimate: input.estimate,
      messages: input.messages,
      previousCheckpoint: input.previousCheckpoint,
      transcriptBudgetTokens: input.transcriptBudgetTokens,
    },
    initialCheckpoint,
    entries,
  );
  if (degraded === undefined) {
    return undefined;
  }

  return {
    prompt: formatCompactionPrompt({
      previousCheckpoint: degraded.previousCheckpoint,
      transcript: formatCompactionTranscript(degraded.entries),
    }),
    system: COMPACTION_SYSTEM_PROMPT,
  };
}

function degradeOversizedTranscript(
  input: {
    readonly estimate: (messages: readonly ModelMessage[]) => number;
    readonly messages: readonly ModelMessage[];
    readonly previousCheckpoint: string | undefined;
    readonly transcriptBudgetTokens: number;
  },
  initialCheckpoint: string,
  entries: { content: string; role: ModelMessage["role"] }[],
):
  | {
      readonly entries: readonly CompactionTranscriptEntry[];
      readonly previousCheckpoint: string;
    }
  | undefined {
  const budget = input.transcriptBudgetTokens;
  const measurePrompt = (
    checkpointText: string,
    transcriptEntries: readonly CompactionTranscriptEntry[],
  ): number =>
    estimateCompactionPromptTokens(
      input.estimate,
      checkpointText,
      formatCompactionTranscript(transcriptEntries),
    );

  const envelopeTokens = measurePrompt("(none)", []);
  if (envelopeTokens > budget) {
    return undefined;
  }

  let checkpointText = initialCheckpoint;
  if (measurePrompt(checkpointText, entries) <= budget) {
    return { entries, previousCheckpoint: checkpointText };
  }

  const checkpointLimit =
    entries.length === 0
      ? budget
      : Math.max(
          envelopeTokens,
          Math.min(budget, Math.floor(envelopeTokens + (budget - envelopeTokens) * 0.75)),
        );
  if (
    input.previousCheckpoint !== undefined &&
    checkpointText.length > 0 &&
    measurePrompt(checkpointText, []) > checkpointLimit
  ) {
    checkpointText = clipCheckpointToFit(
      checkpointText,
      (candidate) => measurePrompt(candidate, []) <= checkpointLimit,
    );
  }

  let excessTokens = measurePrompt(checkpointText, entries) - budget;
  for (let index = 0; index < entries.length && excessTokens > 0; index += 1) {
    const entry = entries[index];
    const message = input.messages[index];
    if (entry === undefined || message === undefined) {
      continue;
    }

    const limit = Math.max(
      DEGRADED_TEXT_LIMIT,
      entry.content.length - Math.ceil(excessTokens * 4) - DEGRADE_SLACK_CHARS,
    );
    const degraded = renderCompactionMessageContent(message, limit);
    if (degraded.length >= entry.content.length) {
      continue;
    }

    const byteDelta = (utf8ByteLength(entry.content) - utf8ByteLength(degraded)) / 4;
    entries[index] = { content: degraded, role: entry.role };
    excessTokens =
      excessTokens - byteDelta <= 0
        ? measurePrompt(checkpointText, entries) - budget
        : excessTokens - byteDelta;
  }

  if (measurePrompt(checkpointText, entries) <= budget) {
    return { entries, previousCheckpoint: checkpointText };
  }

  const bounded = boundEntriesToBudget(
    entries,
    (candidate) => measurePrompt(checkpointText, candidate) <= budget,
  );
  return bounded === undefined
    ? undefined
    : { entries: bounded, previousCheckpoint: checkpointText };
}

function boundEntriesToBudget(
  entries: readonly CompactionTranscriptEntry[],
  fits: (candidate: readonly CompactionTranscriptEntry[]) => boolean,
): readonly CompactionTranscriptEntry[] | undefined {
  const normalized = entries.map((entry) => ({
    content: entry.content.replace(/\s+/g, " ").trim(),
    role: entry.role,
  }));
  const nonEmptyCount = normalized.filter((entry) => entry.content.length > 0).length;
  if (nonEmptyCount === 0) return fits([]) ? [] : undefined;
  const maxLen = normalized.reduce((max, entry) => Math.max(max, entry.content.length), 0);
  const render = (charCap: number): readonly CompactionTranscriptEntry[] =>
    normalized.map((entry) =>
      entry.content.length <= charCap
        ? entry
        : {
            content: `${sliceUtf16Safe(entry.content, charCap).trimEnd()}…`,
            role: entry.role,
          },
    );
  const floor = nonEmptyCount === 1 ? 1 : MIN_DEGRADED_ENTRY_CHARS;
  if (!fits(render(floor))) return undefined;
  let low = floor;
  let high = maxLen;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(render(mid))) low = mid;
    else high = mid - 1;
  }
  return render(low);
}

function clipCheckpointToFit(checkpointText: string, fits: (candidate: string) => boolean): string {
  const render = (chars: number) =>
    chars < MIN_CHECKPOINT_CLIP_CHARS
      ? sliceUtf16Safe(checkpointText, chars)
      : clipMiddleUtf16Safe(checkpointText, chars);
  if (!fits(render(0))) return "(none)";
  let low = 0;
  let high = checkpointText.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(render(mid))) low = mid;
    else high = mid - 1;
  }
  return render(low);
}

function formatCompactionPrompt(input: {
  readonly previousCheckpoint: string;
  readonly transcript: string;
}): string {
  return `<previous-checkpoint>\n${input.previousCheckpoint}\n</previous-checkpoint>\n\n<conversation>\nConversation transcript:\n${input.transcript}\n</conversation>\n\n${COMPACTION_CHECKPOINT_PROMPT}`;
}

function formatCompactionTranscript(messages: readonly CompactionTranscriptEntry[]): string {
  const sections = messages
    .filter((m) => m.content.trim().length > 0)
    .map((m) => `### ${m.role}\n${m.content.trim()}`);
  return sections.length ? sections.join("\n\n") : "(empty)";
}

const isMedia = (
  v: unknown,
): v is { readonly type: "file" | "media"; readonly mediaType?: unknown } =>
  v !== null &&
  typeof v === "object" &&
  ((v as { readonly type?: unknown }).type === "file" ||
    (v as { readonly type?: unknown }).type === "media");

const fileStub = (filename: string | undefined, mediaType: unknown): string =>
  `Attached file ${filename ?? "attachment"} (${typeof mediaType === "string" ? mediaType : "unknown"})`;

function renderCompactionMessageContent(message: ModelMessage, textLimit?: number): string {
  if (typeof message.content === "string") {
    return textLimit === undefined ? message.content.trim() : capText(message.content, textLimit);
  }
  const lim = textLimit === undefined ? TRANSCRIPT_PAYLOAD_LIMIT : COMPACT_PAYLOAD_LIMIT;
  return message.content
    .map((part) => {
      if (part.type === "text") {
        return textLimit === undefined ? part.text.trim() : capText(part.text, textLimit);
      }
      if (part.type === "file") return fileStub(part.filename, part.mediaType);
      if (part.type === "tool-call") {
        const input = renderPayload(part.input, lim);
        return input ? `Called ${part.toolName} with ${input}` : `Called ${part.toolName}`;
      }
      if (part.type === "tool-result") {
        const t =
          part.output !== null && typeof part.output === "object" ? part.output.type : undefined;
        const status =
          (part as { readonly isError?: boolean }).isError === true ||
          t === "error-text" ||
          t === "error-json" ||
          t === "execution-denied"
            ? "errored"
            : "returned";
        const parts = contentToolOutputParts(part.output);
        const output = capPayload(
          parts === undefined
            ? serializeToolResultOutput(part.output)
            : parts
                .map((p) => {
                  if (p === null || typeof p !== "object") return renderPayload(p, lim);
                  const c = p as { readonly type?: unknown; readonly text?: unknown };
                  if (c.type === "text" && typeof c.text === "string") return c.text;
                  return isMedia(p)
                    ? fileStub(contentFileName(p), p.mediaType)
                    : renderPayload(p, lim);
                })
                .filter(Boolean)
                .join(" "),
          lim,
        );
        return output
          ? `Tool ${part.toolName} ${status} ${output}`
          : `Tool ${part.toolName} ${status}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

export const TRANSCRIPT_PAYLOAD_LIMIT = 2_000;
const COMPACT_PAYLOAD_LIMIT = 280;

export function serializeToolResultOutput(output: unknown): string {
  if (output !== null && typeof output === "object") {
    const c = output as { readonly type?: unknown; readonly value?: unknown };
    if ((c.type === "text" || c.type === "error-text") && typeof c.value === "string") {
      return c.value;
    }
  }
  return JSON.stringify(output) ?? "";
}

function contentToolOutputParts(value: unknown): readonly unknown[] | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const c = value as { readonly type?: unknown; readonly value?: unknown };
  return c.type === "content" && Array.isArray(c.value) ? c.value : undefined;
}

export function stubContentOutputFileParts(output: unknown): unknown {
  const parts = contentToolOutputParts(output);
  if (parts === undefined) return output;
  let changed = false;
  const value = parts.map((p) => {
    if (!isMedia(p)) return p;
    changed = true;
    return { text: fileStub(contentFileName(p), p.mediaType), type: "text" };
  });
  return changed ? { type: "content", value } : output;
}

function contentFileName(part: object): string | undefined {
  const { data, filename } = part as { readonly data?: unknown; readonly filename?: unknown };
  const tagged = data as { readonly type?: unknown; readonly url?: unknown } | undefined;
  const ref = tagged?.type === "url" ? readSandboxRefMeta(tagged.url) : undefined;
  return ref ? ref.path : typeof filename === "string" ? filename : undefined;
}

const renderPayload = (value: unknown, limit: number): string =>
  value === undefined ? "" : capPayload(JSON.stringify(value) ?? "", limit);

export function sliceUtf16Safe(value: string, limit: number): string {
  if (limit <= 0) return "";
  if (value.length <= limit) return value;
  let end = limit;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

export function clipMiddleUtf16Safe(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const marker = (omitted: number) => ` … [${omitted} chars omitted] … `;
  const kept = limit - marker(value.length).length;
  const head = sliceUtf16Safe(value, Math.ceil(kept * 0.6));
  let tailStart = value.length - (kept - head.length);
  const first = value.charCodeAt(tailStart);
  if (first >= 0xdc00 && first <= 0xdfff) tailStart += 1;
  return `${head}${marker(tailStart - head.length)}${value.slice(tailStart)}`;
}

function capPayload(value: string, limit: number): string {
  return clipMiddleUtf16Safe(value.replace(/\s+/g, " ").trim(), limit);
}

function capText(value: string, limit: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= limit
    ? normalized
    : `${sliceUtf16Safe(normalized, limit).trimEnd()}…`;
}
