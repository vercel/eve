import { isSummaryMessage, type ModelMessage } from "ai";

import { createLogger } from "#context/logging.js";
import { type CompactionContext, deriveCompactionContext } from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { SandboxSession } from "#shared/sandbox-session.js";
import {
  MAX_SAVED_BYTES,
  type SandboxFileStore,
  sandboxFileStore,
} from "#tools/sandbox-file-store.js";

import {
  clipMiddleUtf16Safe,
  serializeToolResultOutput,
  stubContentOutputFileParts,
} from "./checkpoint-prompt.js";
import { checkpointHead, extractPreviousCheckpoint, findCheckpoint } from "./default-engine.js";
import { withoutInjected } from "./injected.js";
import { textCompaction, type TextCompactionOptions } from "./text.js";

const log = createLogger("harness.compaction");

const DEFAULT_DIRECTORY = "/tmp/.eve/compaction";
const MAX_TOOL_OUTPUT_CHARS = 100_000;
const REFERENCES_HEADING =
  "Saved transcripts of earlier messages, with their exact tool inputs, outputs and ids:";
const REFERENCES_USAGE =
  "When this summary lacks an exact value, inspect the relevant file instead of loading a whole file.";

/** What `referenceCompaction()` can change: everything `textCompaction()` takes, and where it saves. */
export interface ReferenceCompactionOptions extends TextCompactionOptions {
  /** The sandbox directory the transcripts go in. Defaults to `/tmp/.eve/compaction`. */
  readonly directory?: string;
  /**
   * Start the session's sandbox when a compaction needs to save and it is not open yet, which can
   * take seconds. Defaults to `false`: a compaction that finds no open sandbox saves nothing.
   */
  readonly ensureSandbox?: boolean;
}

/**
 * `textCompaction()` that saves what it compacts. The messages the summary replaces go to a
 * transcript file in the session's sandbox, and the summary ends with the file's path, so the
 * model can look up an exact value the summary left out. Each compaction adds a file and the
 * summary keeps the paths of the earlier ones that are still there. The files share the
 * 100-file, 100 MB limit `offloadContent()` keeps its saved results to. When no sandbox is open
 * the summary is `textCompaction()`'s and eve logs that nothing was saved.
 *
 * ```ts
 * experimental: {
 *   compaction: referenceCompaction({ threshold: 0.8 }),
 * },
 * ```
 */
export function referenceCompaction(
  options: ReferenceCompactionOptions = {},
): (ctx: CompactionContext) => Promise<readonly StoredHistoryMessage[] | undefined> {
  const {
    directory: configured = DEFAULT_DIRECTORY,
    ensureSandbox = false,
    ...textOptions
  } = options;
  const directory = configured.replace(/\/+$/, "") || "/";
  const text = textCompaction(textOptions);
  const store = sandboxFileStore({ directory, label: "compacted transcripts" });
  const prefix = directory.endsWith("/") ? directory : `${directory}/`;
  const warnedSessions = new Set<string>();

  return async (ctx: CompactionContext) => {
    const history = ctx.history as StoredHistoryMessage[];
    const earlier = earlierReferences(history, prefix);
    const reserved = ctx.estimate([
      {
        content: referencesBlock([
          ...earlier.lines,
          savedLine(
            `${prefix}${safeName(ctx.session.id)}-${MAX_COUNT_PLACEHOLDER}.md`,
            MAX_COUNT_PLACEHOLDER,
          ),
        ]),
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
          !keptSet.has(message) && (index < earlier.at || index >= earlier.at + earlier.span),
      ),
    );
    const sandbox = await openSandbox(ctx, ensureSandbox && compacted.length > 0);
    const present = sandbox === undefined ? undefined : await listPaths(store, sandbox, ctx);
    let paths = earlier.lines.filter(
      (line) => present === undefined || present.has(pathOf(line) ?? ""),
    );
    const sequence = nextSequence(
      [...earlier.lines.map((line) => pathOf(line) ?? ""), ...(present ?? [])],
      prefix,
      ctx.session.id,
    );
    const path = `${prefix}${safeName(ctx.session.id)}-${sequence}.md`;
    const evicted =
      compacted.length > 0
        ? await save(store, sandbox, ctx, warnedSessions, {
            path,
            text: boundedTranscript(compacted, `${ctx.session.id} part ${sequence}`),
          })
        : undefined;
    paths = paths.filter((line) => !evicted?.has(pathOf(line) ?? ""));
    const references = [
      ...paths,
      ...(evicted === undefined ? [] : [savedLine(path, compacted.length)]),
    ];
    const content = [
      summary,
      ...(references.length === 0 ? [] : [referencesBlock(references)]),
    ].join("\n\n");
    const single = isSummaryMessage(kept[at] as ModelMessage);
    const target = single ? at : at + 1;
    const replacement = single
      ? (checkpointHead(content)[0] as StoredHistoryMessage)
      : ({ content, role: "assistant" } as StoredHistoryMessage);
    return kept.map((message, index) => (index === target ? replacement : message));
  };
}

const MAX_COUNT_PLACEHOLDER = 9_999_999;

function referencesBlock(lines: readonly string[]): string {
  return [REFERENCES_HEADING, ...lines, REFERENCES_USAGE].join("\n");
}

function savedLine(path: string, count: number): string {
  return `- ${path} (${count} ${count === 1 ? "message" : "messages"})`;
}

async function openSandbox(
  ctx: CompactionContext,
  start: boolean,
): Promise<SandboxSession | undefined> {
  try {
    return await ctx.getSandbox?.({ start });
  } catch (error) {
    log.warn("The sandbox for the compacted messages could not be opened", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: ctx.session.id,
    });
    return undefined;
  }
}

async function listPaths(
  store: SandboxFileStore,
  sandbox: SandboxSession,
  ctx: CompactionContext,
): Promise<Set<string> | undefined> {
  try {
    return new Set((await store.list(sandbox)).map((file) => file.path));
  } catch (error) {
    log.warn("The saved transcripts could not be listed, so earlier paths are kept unchecked", {
      error: error instanceof Error ? error.message : String(error),
      sessionId: ctx.session.id,
    });
    return undefined;
  }
}

async function save(
  store: SandboxFileStore,
  sandbox: SandboxSession | undefined,
  ctx: CompactionContext,
  warnedSessions: Set<string>,
  file: { readonly path: string; readonly text: string },
): Promise<ReadonlySet<string> | undefined> {
  if (sandbox === undefined) {
    if (!warnedSessions.has(ctx.session.id)) {
      warnedSessions.add(ctx.session.id);
      log.warn(
        "The compacted messages were not saved: the agent has no open sandbox. Set `ensureSandbox: true` to start one.",
        { path: file.path, sessionId: ctx.session.id },
      );
    }
    return undefined;
  }
  try {
    return new Set(await store.save(sandbox, file));
  } catch (error) {
    log.warn(
      "The compacted messages could not be saved to the sandbox, so the summary stands alone",
      {
        error: error instanceof Error ? error.message : String(error),
        path: file.path,
        sessionId: ctx.session.id,
      },
    );
    return undefined;
  }
}

const SAVED_PATH_LINE = /^- (.+) \(\d+ messages?\)$/;

function earlierReferences(
  history: StoredHistoryMessage[],
  prefix: string,
): {
  readonly at: number;
  readonly span: number;
  readonly history: StoredHistoryMessage[];
  readonly lines: string[];
} {
  const none = { at: -2, history, lines: [], span: 0 };
  const at = findCheckpoint(history as ModelMessage[]);
  const previous = extractPreviousCheckpoint(history as ModelMessage[]).previousCheckpoint;
  if (at === undefined || previous === undefined) return none;
  const single = isSummaryMessage(history[at] as ModelMessage);
  const span = single ? 1 : 2;
  const heading = previous.indexOf(REFERENCES_HEADING);
  if (heading === -1) return { at, history, lines: [], span };
  const lines = previous
    .slice(heading)
    .split("\n")
    .filter((line) => SAVED_PATH_LINE.exec(line)?.[1]?.startsWith(prefix) === true);
  const clean = previous.slice(0, heading).trimEnd();
  const target = single ? at : at + 1;
  const replacement = single
    ? (checkpointHead(clean)[0] as StoredHistoryMessage)
    : ({ content: clean, role: "assistant" } as const);
  return {
    at,
    history: history.map((message, index) => (index === target ? replacement : message)),
    lines,
    span,
  };
}

function pathOf(line: string): string | undefined {
  return SAVED_PATH_LINE.exec(line)?.[1];
}

function nextSequence(paths: readonly string[], prefix: string, sessionId: string): number {
  const own = `${prefix}${safeName(sessionId)}-`;
  const sequences = paths.flatMap((path) => {
    const match = path.startsWith(own) ? /-(\d+)\.md$/.exec(path) : null;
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
      const output = serializeToolResultOutput(stubContentOutputFileParts(part.output));
      return `Tool ${part.toolName} (${part.toolCallId}) ${status}\n${clipMiddleUtf16Safe(output, MAX_TOOL_OUTPUT_CHARS)}`;
    }
    default:
      return undefined;
  }
}
