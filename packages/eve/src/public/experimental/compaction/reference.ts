import type { ModelMessage } from "ai";

import { createLogger } from "#internal/logging.js";
import {
  type CompactionContext,
  deriveCompactionContext,
  withStrategyName,
} from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

import {
  clipMiddleUtf16Safe,
  serializeToolResultOutput,
  stubContentOutputFileParts,
} from "./checkpoint-prompt.js";
import { extractPreviousCheckpoint, findCheckpoint } from "./default-engine.js";
import { withoutInjected } from "./injected.js";
import { textCompaction, type TextCompactionOptions } from "./text.js";

const log = createLogger("harness.compaction");

const DEFAULT_DIRECTORY = "/tmp/.eve/compaction";
const MAX_SAVED_BYTES = 10 * 1024 * 1024;
const REFERENCES_HEADING =
  "Saved transcripts of earlier messages, with their exact tool inputs, outputs and ids:";
const REFERENCES_USAGE =
  "When this summary lacks an exact value, find it in these files with read_file or bash (for example grep or sed) instead of loading a whole file.";

/** What `referenceCompaction()` can change: everything `textCompaction()` takes, and where it saves. */
export interface ReferenceCompactionOptions extends TextCompactionOptions {
  /** The sandbox directory the transcripts go in. Defaults to `/tmp/.eve/compaction`. */
  readonly directory?: string;
}

/**
 * `textCompaction()` that saves what it compacts. The messages the summary replaces go to a
 * transcript file in the session's sandbox, and the summary ends with the file's path, so the
 * model can look up an exact value the summary left out. Each compaction adds a file and the
 * summary keeps the paths of the earlier ones. Without a sandbox it is `textCompaction()`, and the
 * summary says nothing was saved.
 *
 * ```ts
 * experimental: {
 *   compaction: referenceCompaction({ threshold: 0.8 }),
 * },
 * ```
 */
export function referenceCompaction(options: ReferenceCompactionOptions = {}): ((
  ctx: CompactionContext,
) => Promise<readonly StoredHistoryMessage[] | undefined>) & {
  readonly strategyName: string;
} {
  const { directory: configured = DEFAULT_DIRECTORY, ...textOptions } = options;
  const directory = configured.replace(/\/+$/, "") || "/";
  const text = textCompaction(textOptions);

  const prefix = directory.endsWith("/") ? directory : `${directory}/`;

  return withStrategyName(async (ctx: CompactionContext) => {
    const history = ctx.history as StoredHistoryMessage[];
    const earlier = earlierReferences(history, prefix);
    const sequence = nextSequence(earlier.paths);
    const path = `${prefix}${safeName(ctx.session.id)}-${sequence}.md`;
    const reserved = ctx.estimate([
      {
        content: [
          referencesBlock([...earlier.paths, savedLine(path, MAX_COUNT_PLACEHOLDER)]),
          UNSAVED_NOTES.reduce((longest, note) => (note.length > longest.length ? note : longest)),
        ].join("\n\n"),
        role: "assistant",
      },
    ]);
    const kept = await text(
      deriveCompactionContext(ctx, {
        fixedTokens: ctx.fixedTokens + reserved,
        history: earlier.history,
      }),
    );
    if (kept === undefined) return undefined;

    const at = findCheckpoint(kept as ModelMessage[]);
    const summary = extractPreviousCheckpoint(kept as ModelMessage[]).previousCheckpoint;
    if (at === undefined || summary === undefined) return kept;

    const keptSet = new Set<StoredHistoryMessage>(kept);
    const compacted = withoutInjected(
      history.filter(
        (message, index) =>
          !keptSet.has(message) && index !== earlier.at && index !== earlier.at + 1,
      ),
    );
    const saved = await save(ctx, { compacted, path, sequence });
    const references = [...earlier.paths, ...(saved.line === undefined ? [] : [saved.line])];
    const content = [
      summary,
      ...(references.length === 0 ? [] : [referencesBlock(references)]),
      ...(saved.note === undefined ? [] : [saved.note]),
    ].join("\n\n");
    return kept.map((message, index) =>
      index === at + 1 ? ({ content, role: "assistant" } as StoredHistoryMessage) : message,
    );
  }, "reference");
}

const MAX_COUNT_PLACEHOLDER = 9_999_999;

const NOT_SAVED = "The compacted messages were not saved to a file.";
const NO_SANDBOX =
  "The compacted messages were not saved to a file, because the agent has no sandbox.";
const NOT_WRITTEN = "The compacted messages could not be saved to a file.";
const UNSAVED_NOTES = [NOT_SAVED, NO_SANDBOX, NOT_WRITTEN] as const;

function referencesBlock(lines: readonly string[]): string {
  return [REFERENCES_HEADING, ...lines, REFERENCES_USAGE].join("\n");
}

function savedLine(path: string, count: number): string {
  return `- ${path} (${count} ${count === 1 ? "message" : "messages"})`;
}

interface Saved {
  readonly line?: string;
  readonly note?: string;
}

async function save(
  ctx: CompactionContext,
  input: {
    readonly compacted: readonly StoredHistoryMessage[];
    readonly path: string;
    readonly sequence: number;
  },
): Promise<Saved> {
  const { path } = input;
  if (input.compacted.length === 0) return {};
  if (ctx.getSandbox === undefined) return { note: NOT_SAVED };
  try {
    const sandbox = await ctx.getSandbox();
    if (sandbox === undefined) return { note: NO_SANDBOX };
    await sandbox.writeTextFile({
      content: boundedTranscript(input.compacted, `${ctx.session.id} part ${input.sequence}`),
      path,
    });
  } catch (error) {
    log.warn(
      "The compacted messages could not be saved to the sandbox, so the summary stands alone",
      {
        error: error instanceof Error ? error.message : String(error),
        path,
        sessionId: ctx.session.id,
      },
    );
    return { note: NOT_WRITTEN };
  }
  return { line: savedLine(path, input.compacted.length) };
}

const SAVED_PATH_LINE = /^- (.+) \(\d+ messages?\)$/;

function earlierReferences(
  history: StoredHistoryMessage[],
  prefix: string,
): {
  readonly at: number;
  readonly history: StoredHistoryMessage[];
  readonly paths: string[];
} {
  const none = { at: -2, history, paths: [] };
  const at = findCheckpoint(history as ModelMessage[]);
  const previous = extractPreviousCheckpoint(history as ModelMessage[]).previousCheckpoint;
  if (at === undefined || previous === undefined) return none;
  const heading = previous.indexOf(REFERENCES_HEADING);
  if (heading === -1) return { at, history, paths: [] };
  const paths = previous
    .slice(heading)
    .split("\n")
    .filter((line) => SAVED_PATH_LINE.exec(line)?.[1]?.startsWith(prefix) === true);
  return {
    at,
    history: history.map((message, index) =>
      index === at + 1
        ? ({ content: previous.slice(0, heading).trimEnd(), role: "assistant" } as const)
        : message,
    ),
    paths,
  };
}

function nextSequence(lines: readonly string[]): number {
  const sequences = lines.flatMap((line) => {
    const match = /-(\d+)\.md \(/.exec(line);
    return match === null ? [] : [Number(match[1])];
  });
  return Math.max(0, ...sequences) + 1;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function boundedTranscript(messages: readonly StoredHistoryMessage[], title: string): string {
  const transcript = [
    `# Compacted messages of session ${title}`,
    ...messages.map((message) => renderMessage(message as ModelMessage)),
  ].join("\n\n");
  const encoder = new TextEncoder();
  let clipped = transcript;
  let limit = transcript.length;
  for (let bytes = encoder.encode(clipped).byteLength; bytes > MAX_SAVED_BYTES;) {
    limit = Math.floor(limit * Math.min(0.98, MAX_SAVED_BYTES / bytes));
    clipped = clipMiddleUtf16Safe(transcript, limit);
    bytes = encoder.encode(clipped).byteLength;
  }
  return clipped;
}

function renderMessage(message: ModelMessage): string {
  const kind = (message as { readonly kind?: string }).kind;
  const heading = `## ${message.role}${kind === undefined || kind === "user" ? "" : ` (${kind})`}`;
  if (typeof message.content === "string") return `${heading}\n${message.content}`;
  const parts = (message.content as readonly { readonly type: string }[]).flatMap((part) => {
    const rendered = renderPart(part as never);
    return rendered === undefined ? [] : [rendered];
  });
  return [heading, ...parts].join("\n");
}

function renderPart(part: {
  readonly type: string;
  readonly filename?: string;
  readonly input?: unknown;
  readonly isError?: boolean;
  readonly mediaType?: string;
  readonly output?: unknown;
  readonly text?: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
}): string | undefined {
  switch (part.type) {
    case "text":
      return part.text;
    case "file":
      return `[attached file ${part.filename ?? "attachment"} (${part.mediaType ?? "unknown"})]`;
    case "tool-call":
      return `Called ${part.toolName} (${part.toolCallId}) with ${JSON.stringify(part.input) ?? ""}`;
    case "tool-result": {
      const type = (part.output as { readonly type?: string } | null)?.type;
      const status =
        part.isError === true || type === "error-text" || type === "error-json"
          ? "errored"
          : "returned";
      return `Tool ${part.toolName} (${part.toolCallId}) ${status}\n${serializeToolResultOutput(stubContentOutputFileParts(part.output))}`;
    }
    default:
      return undefined;
  }
}
