import { isSummaryMessage, type ModelMessage } from "ai";

import { createLogger } from "#context/logging.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { deepEqual } from "#shared/deep-equal.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactContext,
} from "#shared/harness-definition.js";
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
import { textCompactionStrategy, type TextCompactionOptions } from "./text.js";

const log = createLogger("harness.compaction");

const DEFAULT_DIRECTORY = "/tmp/.eve/compaction";
const MAX_TOOL_OUTPUT_CHARS = 100_000;
const REFERENCES_HEADING =
  "Saved transcripts of earlier messages, with their exact tool inputs, outputs and ids:";
const REFERENCES_USAGE =
  "When this summary lacks an exact value, inspect the relevant file instead of loading a whole file.";

/** Options for {@link referenceCompaction}. */
export interface ReferenceCompactionOptions extends TextCompactionOptions {
  readonly directory?: string;
  readonly ensureSandbox?: boolean;
}

/** Creates a harness that compacts history using external reference handles. */
export function referenceCompaction(options: ReferenceCompactionOptions = {}): Harness {
  const {
    directory: configured = DEFAULT_DIRECTORY,
    ensureSandbox = false,
    ...textOptions
  } = options;
  const directory = configured.replace(/\/+$/, "") || "/";
  const text = textCompactionStrategy(textOptions);
  const store = sandboxFileStore({ directory, label: "compacted transcripts" });
  const prefix = directory.endsWith("/") ? directory : `${directory}/`;
  const warnedSessions = new Set<string>();

  return defineHarness({
    compact: async (ctx, below) => {
      const history = await ctx.getHistory();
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
          role: "user",
        },
      ]);
      const kept = await text(
        {
          ...ctx,
          fixedTokens: ctx.fixedTokens + reserved,
          getHistory: async () => earlier.history,
        },
        below,
      );
      if (kept === undefined) return undefined;

      const keptAi = toAiSdkMessages(kept);
      const at = findCheckpoint(keptAi);
      const summary = extractPreviousCheckpoint(keptAi).previousCheckpoint;
      if (at === undefined || summary === undefined) return kept;

      const single = isSummaryMessage(keptAi[at]!);
      const span = single ? 1 : 2;
      const keptIndices = new Set<number>();
      const nonCheckpointKept = kept.filter((_, index) => index < at || index >= at + span);
      let searchEnd = history.length - 1;
      for (let k = nonCheckpointKept.length - 1; k >= 0; k -= 1) {
        const target = nonCheckpointKept[k]!;
        for (let h = searchEnd; h >= 0; h -= 1) {
          if (h >= earlier.at && h < earlier.at + earlier.span) continue;
          if (deepEqual(history[h], target)) {
            keptIndices.add(h);
            searchEnd = h - 1;
            break;
          }
        }
      }
      const compacted = withoutInjected(
        history.filter(
          (_, index) =>
            !keptIndices.has(index) && (index < earlier.at || index >= earlier.at + earlier.span),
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
              text: boundedTranscript(
                toAiSdkMessages(compacted),
                `${ctx.session.id} part ${sequence}`,
              ),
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
      const target = single ? at : at + 1;
      const replacement: EveModelMessage = single
        ? fromAiSdkMessages(checkpointHead(content))[0]!
        : { content, role: "assistant" };
      return kept.map((message, index) => (index === target ? replacement : message));
    },
  });
}

const MAX_COUNT_PLACEHOLDER = 9_999_999;

function referencesBlock(lines: readonly string[]): string {
  return [REFERENCES_HEADING, ...lines, REFERENCES_USAGE].join("\n");
}

function savedLine(path: string, count: number): string {
  return `- ${path} (${count} ${count === 1 ? "message" : "messages"})`;
}

async function openSandbox(
  ctx: HarnessCompactContext,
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
  ctx: HarnessCompactContext,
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
  ctx: HarnessCompactContext,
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
  history: readonly EveModelMessage[],
  prefix: string,
): {
  readonly at: number;
  readonly span: number;
  readonly history: readonly EveModelMessage[];
  readonly lines: string[];
} {
  const none = { at: -2, history, lines: [], span: 0 };
  const aiHistory = toAiSdkMessages(history);
  const at = findCheckpoint(aiHistory);
  const previous = extractPreviousCheckpoint(aiHistory).previousCheckpoint;
  if (at === undefined || previous === undefined) return none;
  const single = isSummaryMessage(aiHistory[at]!);
  const span = single ? 1 : 2;
  const heading = previous.indexOf(REFERENCES_HEADING);
  if (heading === -1) return { at, history, lines: [], span };
  const lines = previous
    .slice(heading)
    .split("\n")
    .filter((line) => SAVED_PATH_LINE.exec(line)?.[1]?.startsWith(prefix) === true);
  const clean = previous.slice(0, heading).trimEnd();
  const target = single ? at : at + 1;
  const replacement: EveModelMessage = single
    ? fromAiSdkMessages(checkpointHead(clean))[0]!
    : { content: clean, role: "assistant" };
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

function boundedTranscript(messages: readonly ModelMessage[], title: string): string {
  const transcript = [
    `# Compacted messages of session ${title}`,
    ...messages.map((message) => renderMessage(message)),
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
