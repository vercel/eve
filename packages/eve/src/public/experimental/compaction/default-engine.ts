import type { ModelMessage } from "ai";

import {
  clipMiddleUtf16Safe,
  COMPACTION_RESUMPTION_MESSAGE,
  createCompactionPrompt,
  serializeToolResultOutput,
  sliceUtf16Safe,
  stubContentOutputFileParts,
  TRANSCRIPT_PAYLOAD_LIMIT,
} from "./checkpoint-prompt.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { COMPACTION_CHECKPOINT_MARKER } from "#shared/compaction-checkpoint.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";

const KEPT_TAIL_TOKENS = 20_000;

type ModelMessageContentPart = Exclude<ModelMessage["content"], string>[number];

export type CompactionStage = "summary-only" | "tail" | "text-tail";

/** Where a compaction puts its summary: `"top"` before the messages it keeps, `"bottom"` after them. */
export type CheckpointPlacement = "top" | "bottom";

export interface CompactionBudget {
  readonly estimate: (messages: readonly ModelMessage[]) => number;
  readonly lastStage?: CompactionStage;
  readonly placement?: CheckpointPlacement;
  readonly recentWindowSize: number;
  readonly target: number;
  readonly threshold: number;
}

export type CompactionSummarizer = (prompt: {
  readonly messages: ModelMessage[];
  readonly system: string;
}) => Promise<string>;

function evaluateThreshold(
  messages: readonly ModelMessage[],
  config: CompactionBudget,
): { readonly estimatedTokens: number; readonly type: "over-limit" | "within-limit" } {
  const estimatedTokens = config.estimate(messages);
  return {
    estimatedTokens,
    type: estimatedTokens <= config.threshold ? "within-limit" : "over-limit",
  };
}

function startStage(lastStage: CompactionStage | undefined): CompactionStage {
  if (lastStage === undefined) return "tail";
  return lastStage === "tail" ? "text-tail" : "summary-only";
}

interface CompactionHeuristicInput {
  readonly config: CompactionBudget;
  readonly conversation: readonly ModelMessage[];
  readonly forceSummary: boolean;
  readonly previousCheckpoint: string | undefined;
  readonly resume: boolean;
  readonly summarize: CompactionSummarizer;
  readonly transcriptBudgetTokens?: number;
}

type CompactionHeuristicOutcome =
  | {
      readonly messages: ModelMessage[];
      readonly stage: CompactionStage;
      readonly type: "compacted";
    }
  | { readonly type: "insufficient" };

type CompactionHeuristic = (input: CompactionHeuristicInput) => Promise<CompactionHeuristicOutcome>;

const COMPACTION_HEURISTICS: readonly CompactionHeuristic[] = [fixedTailHeuristic];

export async function compactMessages(
  messages: ModelMessage[],
  config: CompactionBudget,
  summarize: CompactionSummarizer,
  forceSummary = false,
  resume = true,
  transcriptBudgetTokens?: number,
): Promise<{ readonly messages: ModelMessage[]; readonly stage: CompactionStage }> {
  const { conversation, previousCheckpoint } = extractPreviousCheckpoint(messages);
  for (const heuristic of COMPACTION_HEURISTICS) {
    const outcome = await heuristic({
      config,
      conversation,
      forceSummary,
      previousCheckpoint,
      resume,
      summarize,
      transcriptBudgetTokens,
    });
    if (outcome.type === "compacted") {
      return { messages: outcome.messages, stage: outcome.stage };
    }
  }
  throw overLimitError(config);
}

async function fixedTailHeuristic({
  config,
  conversation,
  forceSummary,
  previousCheckpoint,
  resume,
  summarize,
  transcriptBudgetTokens,
}: CompactionHeuristicInput): Promise<CompactionHeuristicOutcome> {
  const withResumptionGuard = (
    kept: ModelMessage[],
    replay: ModelMessage | undefined,
    threshold: number,
  ): ModelMessage[] => (resume ? resumeAfter(kept, replay, threshold, config.estimate) : kept);
  const budget = keptTailBudget(config);
  const recentConfig = forceSummary ? { ...config, recentWindowSize: 1 } : config;

  const planTail = (history: readonly ModelMessage[]) => {
    const index = resume ? findLastRealUserIndex(history) : -1;
    const current = history[index];
    const fit =
      current === undefined ? undefined : fitCurrentMessage(current, budget, config.estimate);
    const replay = fit?.replay ?? current;
    let keep = selectRecentWindowSize(history, recentConfig, budget);
    if (replay !== undefined && index < history.length - keep) {
      keep = selectRecentWindowSize(
        history,
        recentConfig,
        Math.max(0, budget - config.estimate([replay])),
      );
    }
    return { currentIndex: index, fit, keep, replay };
  };

  const start = startStage(config.lastStage);
  const bottom = config.placement === "bottom";
  const withCheckpoint = (summary: string, tail: readonly ModelMessage[]): ModelMessage[] =>
    bottom ? [...tail, ...checkpointHead(summary)] : [...checkpointHead(summary), ...tail];

  const cappedConversation = capToolResults(conversation);
  const summaryPlan = planTail(cappedConversation);
  const { currentIndex, fit, keep, replay } = summaryPlan;

  const current = currentIndex < 0 ? undefined : cappedConversation[currentIndex];
  const noFiles = current === undefined ? undefined : omitFiles(current);
  const floorCut =
    noFiles === undefined ? undefined : fitCurrentMessage(noFiles, 1, config.estimate)?.replay;
  const floorRequest =
    noFiles !== undefined &&
    floorCut !== undefined &&
    config.estimate([floorCut]) < config.estimate([noFiles])
      ? floorCut
      : noFiles;
  const floor = withResumptionGuard(withCheckpoint("", []), floorRequest, Number.POSITIVE_INFINITY);
  if (evaluateThreshold(floor, config).type === "over-limit") {
    throw overLimitError(config);
  }

  const summarizeMessages = async (messages: readonly ModelMessage[]) => {
    const summaryPrompt = createCompactionPrompt({
      estimate: config.estimate,
      messages,
      previousCheckpoint,
      transcriptBudgetTokens: transcriptBudgetTokens ?? config.threshold,
    });
    return await summarize({
      messages: [frameworkMessage("context.compaction", summaryPrompt.prompt)],
      system: summaryPrompt.system,
    });
  };

  // A top summary covers the whole conversation, so every stage shares it. A bottom summary sits
  // after the turns eve keeps verbatim, so the first stage summarizes only the turns it removes,
  // and a stage that drops more of the kept turns summarizes the whole conversation instead. When
  // the conversation ends on the live user turn, that turn stays verbatim after the summary, and
  // only the middle that was cut from it is summarized.
  let everything: readonly ModelMessage[] =
    fit === undefined
      ? cappedConversation
      : cappedConversation.map((message, index) => (index === currentIndex ? fit.cut : message));
  let removed: readonly ModelMessage[] | undefined;
  let recent: ModelMessage[];
  if (bottom) {
    const liveAtEnd = currentIndex >= 0 && currentIndex === cappedConversation.length - 1;
    const pool = liveAtEnd ? cappedConversation.slice(0, currentIndex) : cappedConversation;
    const cutOfLive = liveAtEnd && fit !== undefined ? [fit.cut] : [];
    const poolKeep =
      liveAtEnd && replay !== undefined
        ? selectRecentWindowSize(
            pool,
            recentConfig,
            Math.max(0, budget - config.estimate([replay])),
          )
        : keep;
    const split = splitMessagesForCompaction(pool, poolKeep);
    if (liveAtEnd && pool.length + cutOfLive.length > 0) everything = [...pool, ...cutOfLive];
    const older = [...split.older, ...cutOfLive];
    const nothingRemoved = older.length === 0 && previousCheckpoint === undefined;
    removed = nothingRemoved ? undefined : older;
    recent = nothingRemoved ? [] : split.recent;
  } else {
    recent = splitMessagesForCompaction(cappedConversation, keep).recent;
  }
  let whole: Promise<string> | undefined;
  const stageSummary = async (stage: CompactionStage): Promise<string> => {
    if (removed !== undefined && stage === "tail") return await summarizeMessages(removed);
    return await (whole ??= summarizeMessages(everything));
  };

  const fits = (candidate: readonly ModelMessage[]) =>
    evaluateThreshold(candidate, config).type === "within-limit";
  const reachesTarget = (candidate: readonly ModelMessage[]) =>
    config.estimate(candidate) <= config.target;

  if (start === "tail") {
    const summary = await stageSummary("tail");
    const verbatim = withResumptionGuard(withCheckpoint(summary, recent), replay, config.threshold);
    if (reachesTarget(verbatim)) {
      return { messages: verbatim, stage: "tail", type: "compacted" };
    }
  }

  if (start !== "summary-only") {
    const summary = await stageSummary("text-tail");
    const textTail = keepNonToolResultMessages(recent);
    const stripped = withResumptionGuard(
      withCheckpoint(summary, textTail),
      replay,
      config.threshold,
    );
    if (reachesTarget(stripped)) {
      return { messages: stripped, stage: "text-tail", type: "compacted" };
    }
  }

  const summary = await stageSummary("summary-only");
  const noTail = withResumptionGuard(withCheckpoint(summary, []), replay, config.threshold);
  if (fits(noTail)) {
    return { messages: noTail, stage: "summary-only", type: "compacted" };
  }

  const withClippedSummary = (request: ModelMessage | undefined): ModelMessage[] | undefined => {
    const build = (chars: number) =>
      withResumptionGuard(
        withCheckpoint(
          chars < MIN_CLIP_CHARS
            ? sliceUtf16Safe(summary, chars)
            : clipMiddleUtf16Safe(summary, chars),
          [],
        ),
        request,
        config.threshold,
      );
    if (!fits(build(0))) {
      return undefined;
    }
    let low = 0;
    let high = summary.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(build(mid))) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return build(low);
  };

  const clipped = withClippedSummary(replay);
  if (clipped !== undefined) {
    return { messages: clipped, stage: "summary-only", type: "compacted" };
  }

  const requestBudget =
    config.threshold -
    config.estimate(withResumptionGuard(withCheckpoint("", []), undefined, config.threshold));
  const request =
    noFiles === undefined
      ? undefined
      : (fitCurrentMessage(noFiles, requestBudget, config.estimate)?.replay ?? noFiles);
  const cutRequest = withClippedSummary(request) ?? withClippedSummary(floorRequest) ?? floor;
  return { messages: cutRequest, stage: "summary-only", type: "compacted" };
}

function overLimitError(config: CompactionBudget): CompactionOverLimitError {
  return new CompactionOverLimitError(
    `The agent's system prompt, tools and memory leave only ~${config.threshold} tokens for the conversation, too few to compact it. Shorten the instructions, remove tools or trim memory, or raise \`compaction.threshold\`.`,
  );
}

const CAPPED_RESULT_ANNOTATION =
  "[Truncated by eve: tool result reduced during context compaction. Re-run the tool if you need the full output.]";
const CAPPED_RESULT_PREFIX = `${CAPPED_RESULT_ANNOTATION}\n\n`;

function capToolResults(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== "tool" || typeof message.content === "string") {
      return message;
    }

    let changed = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result") {
        return part;
      }
      const output = stubContentOutputFileParts(part.output) as typeof part.output;
      const serialized = serializeToolResultOutput(output);
      if (serialized.length <= TRANSCRIPT_PAYLOAD_LIMIT) {
        if (output === part.output) {
          return part;
        }
        changed = true;
        return { ...part, output };
      }

      changed = true;
      return {
        ...part,
        output: {
          type: output.type === "error-text" ? ("error-text" as const) : ("text" as const),
          value: `${CAPPED_RESULT_PREFIX}${clipMiddleUtf16Safe(serialized, TRANSCRIPT_PAYLOAD_LIMIT - CAPPED_RESULT_PREFIX.length)}`,
        },
      };
    });

    return changed ? { ...message, content } : message;
  });
}

function resumeAfter(
  messages: ModelMessage[],
  replay: ModelMessage | undefined,
  threshold: number,
  estimate: (messages: readonly ModelMessage[]) => number,
): ModelMessage[] {
  const lastRole = messages.at(-1)?.role;
  const alreadyKept = replay !== undefined && messages.includes(replay);

  if (lastRole !== undefined && lastRole !== "assistant") {
    if (
      lastRole === "tool" &&
      replay !== undefined &&
      !alreadyKept &&
      estimate([replay]) <= threshold &&
      !awaitsProviderToolResult(messages)
    ) {
      return [...messages, replay];
    }
    return messages;
  }

  return [
    ...messages,
    replay !== undefined && !alreadyKept
      ? replay
      : frameworkMessage("execution.continuation", COMPACTION_RESUMPTION_MESSAGE),
  ];
}

function fitCurrentMessage(
  message: ModelMessage,
  budget: number,
  estimate: (messages: readonly ModelMessage[]) => number,
): { readonly cut: ModelMessage; readonly replay: ModelMessage } | undefined {
  const text = messageText(message);
  if (text === undefined || budget <= 0 || estimate([message]) <= budget) {
    return undefined;
  }

  const note = (omitted: number) =>
    `\n\n[eve: ${omitted} characters from the middle of this message were cut during context compaction to fit the context window.]\n\n`;
  const split = (start: number, end: number) =>
    splitMessageText(message, start, end, note(end - start));
  let keptChars = Math.floor(budget * 4);
  while (keptChars > 0) {
    keptChars = Math.min(keptChars, text.length);
    const lead = Math.floor(keptChars * 0.2);
    const start = sliceUtf16Safe(text, lead).length;
    let end = text.length - (keptChars - lead);
    const after = text.charCodeAt(end);
    if (after >= 0xdc00 && after <= 0xdfff) {
      end += 1;
    }
    if (start < end) {
      const fitted = split(start, end);
      if (estimate([fitted.replay]) <= budget) {
        return fitted;
      }
    }
    keptChars = Math.floor(keptChars * 0.9) - 1;
  }
  return split(0, text.length);
}

const MIN_CLIP_CHARS = 40;

const OMITTED_FILE_NOTE =
  "[eve: a file in this message was omitted during context compaction: it is too large for the context window.]";

export function checkpointHead(summary: string): ModelMessage[] {
  return [
    frameworkMessage("context.compaction", COMPACTION_CHECKPOINT_MARKER),
    { content: summary, role: "assistant" },
  ];
}

function omitFiles(message: ModelMessage): ModelMessage {
  if (typeof message.content === "string") {
    return message;
  }
  const parts: MessagePart[] = [];
  let noted = false;
  for (const part of message.content) {
    if (part.type === "text") {
      parts.push(part);
    } else if (!noted) {
      noted = true;
      parts.push({ type: "text", text: OMITTED_FILE_NOTE });
    }
  }
  return noted ? ({ ...message, content: parts } as ModelMessage) : message;
}

function messageText(message: ModelMessage): string | undefined {
  if (typeof message.content === "string") {
    return message.content;
  }
  const texts = message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return texts.length === 0 ? undefined : texts.join("");
}

type MessagePart = Exclude<ModelMessage["content"], string>[number];

function splitMessageText(
  message: ModelMessage,
  start: number,
  end: number,
  note: string,
): { readonly cut: ModelMessage; readonly replay: ModelMessage } {
  if (typeof message.content === "string") {
    return {
      cut: { ...message, content: message.content.slice(start, end) } as ModelMessage,
      replay: {
        ...message,
        content: `${message.content.slice(0, start)}${note}${message.content.slice(end)}`,
      } as ModelMessage,
    };
  }
  let offset = 0;
  let noted = false;
  const cutParts: MessagePart[] = [];
  const replay: MessagePart[] = [];
  for (const part of message.content) {
    if (part.type !== "text") {
      cutParts.push(part);
      replay.push(part);
      continue;
    }
    const from = Math.max(0, Math.min(part.text.length, start - offset));
    const to = Math.max(from, Math.min(part.text.length, end - offset));
    offset += part.text.length;
    if (to > from) {
      cutParts.push({ ...part, text: part.text.slice(from, to) });
    }
    const before = part.text.slice(0, from);
    const after = part.text.slice(to);
    const cutHere: boolean = to > from && !noted;
    if (cutHere) {
      noted = true;
    }
    const text = `${before}${cutHere ? note : ""}${after}`;
    if (text.length > 0) {
      replay.push({ ...part, text });
    }
  }
  if (!noted) {
    replay.push({ type: "text", text: note });
  }
  return {
    cut: { ...message, content: cutParts } as ModelMessage,
    replay: { ...message, content: replay } as ModelMessage,
  };
}

function findLastRealUserIndex(conversation: readonly ModelMessage[]): number {
  for (let index = conversation.length - 1; index >= 0; index -= 1) {
    const message = conversation[index];
    if (message?.role === "user" && !isFrameworkMessage(message)) {
      return index;
    }
  }

  return -1;
}

export function findCheckpoint(messages: readonly ModelMessage[]): number | undefined {
  for (let index = messages.length - 2; index >= 0; index -= 1) {
    const marker = messages[index];
    if (
      marker?.role === "user" &&
      (marker as { readonly kind?: string }).kind === "context.compaction" &&
      marker.content === COMPACTION_CHECKPOINT_MARKER &&
      messages[index + 1]?.role === "assistant"
    ) {
      return index;
    }
  }
  return undefined;
}

export function extractPreviousCheckpoint(messages: readonly ModelMessage[]): {
  readonly conversation: ModelMessage[];
  readonly previousCheckpoint: string | undefined;
} {
  const index = findCheckpoint(messages);
  if (index === undefined) return { conversation: [...messages], previousCheckpoint: undefined };
  return {
    conversation: [...messages.slice(0, index), ...messages.slice(index + 2)],
    previousCheckpoint: assistantMessageText(messages[index + 1]!),
  };
}

function keepNonToolResultMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const kept: ModelMessage[] = [];

  for (const message of messages) {
    if (message.role === "tool") {
      continue;
    }

    if (message.role === "assistant") {
      const text = assistantMessageText(message);
      if (text.length > 0) {
        kept.push({ content: text, role: "assistant" });
      }
      continue;
    }

    kept.push(message);
  }

  return kept;
}

function assistantMessageText(message: ModelMessage): string {
  if (typeof message.content === "string") {
    return message.content.trim();
  }

  return message.content
    .filter(
      (part): part is Extract<ModelMessageContentPart, { type: "text" }> => part.type === "text",
    )
    .map((part) => part.text)
    .join("")
    .trim();
}

function keptTailBudget(config: CompactionBudget): number {
  return Math.min(KEPT_TAIL_TOKENS, Math.floor(config.threshold / 2));
}

function selectRecentWindowSize(
  messages: readonly ModelMessage[],
  config: CompactionBudget,
  budget: number,
): number {
  const maxKeep = Math.min(config.recentWindowSize, Math.max(messages.length - 1, 0));
  let keep = 0;
  let recentTokens = 0;

  for (let index = messages.length - 1; index >= 0 && keep < maxKeep; index -= 1) {
    const message = messages[index];
    if (message === undefined) {
      continue;
    }

    const messageTokens = config.estimate([message]);
    if (recentTokens + messageTokens > budget) {
      break;
    }

    recentTokens += messageTokens;
    keep += 1;
  }

  return keep;
}

function splitMessagesForCompaction(
  messages: readonly ModelMessage[],
  keep: number,
): {
  readonly older: ModelMessage[];
  readonly recent: ModelMessage[];
} {
  if (keep <= 0) {
    return {
      older: [...messages],
      recent: [],
    };
  }

  let split = messages.length - keep;
  while (split < messages.length && opensWithEarlierResult(messages[split]!)) {
    split += 1;
  }

  return {
    older: messages.slice(0, split),
    recent: messages.slice(split),
  };
}

function opensWithEarlierResult(message: ModelMessage): boolean {
  if (message.role === "tool") return true;
  if (message.role !== "assistant" || !Array.isArray(message.content)) return false;
  const calls = new Set(
    message.content.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : [])),
  );
  return message.content.some((part) => part.type === "tool-result" && !calls.has(part.toolCallId));
}

function frameworkMessage(
  kind: "context.compaction" | "execution.continuation",
  content: string,
): ModelMessage {
  return { content, kind, role: "user" } as ModelMessage;
}

function isFrameworkMessage(message: ModelMessage): boolean {
  const { kind } = message as { readonly kind?: string };
  return kind !== undefined && kind !== "user";
}
