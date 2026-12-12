import type { ModelMessage, ToolResultPart } from "ai";
import {
  extractSummary,
  groupMessageExchanges,
  isSummaryMessage,
  mapToolResults,
  markSummaryMessage,
  splitMessages,
} from "ai";

type ToolResultOutput = ToolResultPart["output"];

import { COMPACTION_CHECKPOINT_MARKER } from "#shared/compaction-checkpoint.js";
import { CompactionOverLimitError } from "#shared/compaction-over-limit-error.js";
import { awaitsProviderToolResult } from "#shared/provider-tool-history.js";
import {
  clipMiddleUtf16Safe,
  COMPACTION_RESUMPTION_MESSAGE,
  createCompactionPrompt,
  serializeToolResultOutput,
  sliceUtf16Safe,
  stubContentOutputFileParts,
  TRANSCRIPT_PAYLOAD_LIMIT,
} from "./checkpoint-prompt.js";

const KEPT_TAIL_TOKENS = 20_000;
const MIN_CLIP_CHARS = 40;
const CAPPED_RESULT_PREFIX =
  "[Truncated by eve: tool result reduced during context compaction. Re-run the tool if you need the full output.]\n\n";
const OMITTED_FILE_NOTE =
  "[eve: a file in this message was omitted during context compaction: it is too large for the context window.]";

type ContentPart = Exclude<ModelMessage["content"], string>[number];

export type CompactionStage = "summary-only" | "tail" | "text-tail";

export interface CompactionBudget {
  readonly estimate: (messages: readonly ModelMessage[]) => number;
  readonly lastStage?: CompactionStage;
  readonly nextStepRoom?: "optional" | "required";
  readonly recentWindowSize: number;
  readonly target: number;
  readonly threshold: number;
}

export type CompactionSummarizer = (prompt: {
  readonly messages: ModelMessage[];
  readonly system: string;
}) => Promise<string>;

function latestToolStepTokens(
  messages: readonly ModelMessage[],
  estimate: CompactionBudget["estimate"],
): number {
  let start = messages.length;
  while (messages[start - 1]?.role === "tool") start -= 1;
  if (start === messages.length) return 0;
  if (messages[start - 1]?.role === "assistant") start -= 1;
  return estimate(messages.slice(start));
}

export async function compactMessages(
  messages: ModelMessage[],
  config: CompactionBudget,
  summarize: CompactionSummarizer,
  forceSummary = false,
  resume = true,
  transcriptBudgetTokens?: number,
): Promise<{ readonly messages: ModelMessage[]; readonly stage: CompactionStage }> {
  const { conversation, previousCheckpoint } = extractPreviousCheckpoint(messages);
  const roomForNextStep = config.nextStepRoom !== undefined && !forceSummary;
  const progressLimit =
    roomForNextStep && previousCheckpoint !== undefined
      ? config.estimate(messages) - 1
      : Number.POSITIVE_INFINITY;
  const stepTokens = roomForNextStep ? latestToolStepTokens(conversation, config.estimate) : 0;
  const withResumptionGuard = (
    kept: ModelMessage[],
    replay: ModelMessage | undefined,
    threshold: number,
  ): ModelMessage[] => (resume ? resumeAfter(kept, replay, threshold, config.estimate) : kept);

  const budget = Math.min(KEPT_TAIL_TOKENS, Math.floor(config.threshold / 2));
  const recentConfig = forceSummary ? { ...config, recentWindowSize: 1 } : config;
  const start: CompactionStage =
    config.lastStage === undefined
      ? "tail"
      : config.lastStage === "tail"
        ? "text-tail"
        : "summary-only";

  const capped = mapToolResults(conversation, ({ output }) => capToolResult(output));
  const currentIndex = resume ? findLastRealUserIndex(capped) : -1;
  const current = currentIndex < 0 ? undefined : capped[currentIndex];
  const fit =
    current === undefined ? undefined : fitCurrentMessage(current, budget, config.estimate);
  const replay = fit?.replay ?? current;
  let recent = selectRecent(capped, recentConfig, budget);
  if (replay !== undefined && currentIndex < capped.length - recent.length) {
    recent = selectRecent(capped, recentConfig, Math.max(0, budget - config.estimate([replay])));
  }

  const noFiles = current === undefined ? undefined : omitFiles(current);
  const floorCut =
    noFiles === undefined ? undefined : fitCurrentMessage(noFiles, 1, config.estimate)?.replay;
  const floorRequest =
    noFiles !== undefined &&
    floorCut !== undefined &&
    config.estimate([floorCut]) < config.estimate([noFiles])
      ? floorCut
      : noFiles;
  const floor = withResumptionGuard(checkpointHead(""), floorRequest, Number.POSITIVE_INFINITY);
  const floorTokens = config.estimate(floor);
  const shrinks = floorTokens <= progressLimit;
  if (floorTokens > config.threshold || (!shrinks && config.nextStepRoom === "required")) {
    throw new CompactionOverLimitError(
      `The agent's system prompt, tools and memory leave only ~${config.threshold} tokens for the conversation, too few to compact it. Shorten the instructions, remove tools or trim memory, or raise \`compaction.threshold\`.`,
    );
  }
  const headroom =
    floorTokens + stepTokens <= config.threshold
      ? Math.min(stepTokens, Math.max(0, config.threshold - config.target))
      : 0;
  const limit = shrinks ? Math.min(config.threshold - headroom, progressLimit) : config.threshold;

  const summaryPrompt = createCompactionPrompt({
    estimate: config.estimate,
    messages:
      fit === undefined
        ? capped
        : capped.map((message, index) => (index === currentIndex ? fit.cut : message)),
    previousCheckpoint,
    transcriptBudgetTokens: transcriptBudgetTokens ?? config.threshold,
  });

  const summary = await summarize({
    messages: [frameworkMessage("context.compaction", summaryPrompt.prompt)],
    system: summaryPrompt.system,
  });

  const fits = (candidate: readonly ModelMessage[]) => config.estimate(candidate) <= limit;
  const reachesTarget = (candidate: readonly ModelMessage[]) =>
    config.estimate(candidate) <= Math.min(config.target, limit);

  if (start === "tail") {
    const verbatim = withResumptionGuard([...checkpointHead(summary), ...recent], replay, limit);
    if (reachesTarget(verbatim)) return { messages: verbatim, stage: "tail" };
  }

  if (start !== "summary-only") {
    const stripped = withResumptionGuard(
      [...checkpointHead(summary), ...keepNonToolResultMessages(recent)],
      replay,
      limit,
    );
    if (reachesTarget(stripped)) return { messages: stripped, stage: "text-tail" };
  }

  const noTail = withResumptionGuard(checkpointHead(summary), replay, limit);
  if (fits(noTail)) return { messages: noTail, stage: "summary-only" };

  const withClippedSummary = (request: ModelMessage | undefined): ModelMessage[] | undefined => {
    const build = (chars: number) =>
      withResumptionGuard(
        checkpointHead(
          chars < MIN_CLIP_CHARS
            ? sliceUtf16Safe(summary, chars)
            : clipMiddleUtf16Safe(summary, chars),
        ),
        request,
        limit,
      );
    if (!fits(build(0))) return undefined;
    let low = 0;
    let high = summary.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(build(mid))) low = mid;
      else high = mid - 1;
    }
    return build(low);
  };

  const clipped = withClippedSummary(replay);
  if (clipped !== undefined) return { messages: clipped, stage: "summary-only" };

  const requestBudget =
    limit - config.estimate(withResumptionGuard(checkpointHead(""), undefined, limit));
  const request =
    noFiles === undefined
      ? undefined
      : (fitCurrentMessage(noFiles, requestBudget, config.estimate)?.replay ?? noFiles);
  return {
    messages: withClippedSummary(request) ?? withClippedSummary(floorRequest) ?? floor,
    stage: "summary-only",
  };
}

function capToolResult(output: ToolResultOutput): ToolResultOutput | undefined {
  const stubbed = stubContentOutputFileParts(output) as ToolResultOutput;
  const serialized = serializeToolResultOutput(stubbed);
  if (serialized.length <= TRANSCRIPT_PAYLOAD_LIMIT) return stubbed;
  return {
    type: stubbed.type === "error-text" ? "error-text" : "text",
    value: `${CAPPED_RESULT_PREFIX}${clipMiddleUtf16Safe(serialized, TRANSCRIPT_PAYLOAD_LIMIT - CAPPED_RESULT_PREFIX.length)}`,
  };
}

function resumeAfter(
  messages: ModelMessage[],
  replay: ModelMessage | undefined,
  threshold: number,
  estimate: (messages: readonly ModelMessage[]) => number,
): ModelMessage[] {
  const last = messages.at(-1);
  const alreadyKept =
    replay !== undefined &&
    messages.some((message) => message.role === "user" && message.content === replay.content);
  if (last !== undefined && last.role !== "assistant" && !isSummaryMessage(last)) {
    return last.role === "tool" &&
      replay !== undefined &&
      !alreadyKept &&
      estimate([replay]) <= threshold &&
      !awaitsProviderToolResult(messages)
      ? [...messages, replay]
      : messages;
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
  if (text === undefined || budget <= 0 || estimate([message]) <= budget) return undefined;
  const split = (start: number, end: number) =>
    splitMessageText(
      message,
      start,
      end,
      `\n\n[eve: ${end - start} characters from the middle of this message were cut during context compaction to fit the context window.]\n\n`,
    );
  let keptChars = Math.floor(budget * 4);
  while (keptChars > 0) {
    keptChars = Math.min(keptChars, text.length);
    const lead = Math.floor(keptChars * 0.2);
    const start = sliceUtf16Safe(text, lead).length;
    let end = text.length - (keptChars - lead);
    const after = text.charCodeAt(end);
    if (after >= 0xdc00 && after <= 0xdfff) end += 1;
    if (start < end) {
      const fitted = split(start, end);
      if (estimate([fitted.replay]) <= budget) return fitted;
    }
    keptChars = Math.floor(keptChars * 0.9) - 1;
  }
  return split(0, text.length);
}

export function checkpointHead(summary: string): ModelMessage[] {
  return [
    markSummaryMessage(
      frameworkMessage("context.compaction", `${COMPACTION_CHECKPOINT_MARKER}\n\n${summary}`),
    ) as ModelMessage,
  ];
}

function omitFiles(message: ModelMessage): ModelMessage {
  if (typeof message.content === "string") return message;
  const parts: ContentPart[] = [];
  let noted = false;
  for (const part of message.content) {
    if (part.type === "text") parts.push(part);
    else if (!noted) {
      noted = true;
      parts.push({ text: OMITTED_FILE_NOTE, type: "text" });
    }
  }
  return noted ? ({ ...message, content: parts } as ModelMessage) : message;
}

function messageText(message: ModelMessage): string | undefined {
  if (typeof message.content === "string") return message.content;
  const texts = message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return texts.length === 0 ? undefined : texts.join("");
}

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
  const cutParts: ContentPart[] = [];
  const replay: ContentPart[] = [];
  for (const part of message.content) {
    if (part.type !== "text") {
      cutParts.push(part);
      replay.push(part);
      continue;
    }
    const from = Math.max(0, Math.min(part.text.length, start - offset));
    const to = Math.max(from, Math.min(part.text.length, end - offset));
    offset += part.text.length;
    if (to > from) cutParts.push({ ...part, text: part.text.slice(from, to) });
    const cutHere = to > from && !noted;
    if (cutHere) noted = true;
    const text = `${part.text.slice(0, from)}${cutHere ? note : ""}${part.text.slice(to)}`;
    if (text.length > 0) replay.push({ ...part, text });
  }
  if (!noted) replay.push({ text: note, type: "text" });
  return {
    cut: { ...message, content: cutParts } as ModelMessage,
    replay: { ...message, content: replay } as ModelMessage,
  };
}

function findLastRealUserIndex(conversation: readonly ModelMessage[]): number {
  for (let index = conversation.length - 1; index >= 0; index -= 1) {
    const message = conversation[index];
    if (message?.role === "user" && !isFrameworkMessage(message)) return index;
  }
  return -1;
}

export function extractPreviousCheckpoint(messages: readonly ModelMessage[]): {
  readonly conversation: ModelMessage[];
  readonly previousCheckpoint: string | undefined;
} {
  const { summary, messages: rest } = extractSummary(messages);
  if (summary !== undefined) {
    return { conversation: rest, previousCheckpoint: assistantMessageText(summary) };
  }
  const [marker, checkpoint] = messages;
  if (
    marker?.role !== "user" ||
    marker.content !== COMPACTION_CHECKPOINT_MARKER ||
    checkpoint?.role !== "assistant"
  ) {
    return { conversation: [...messages], previousCheckpoint: undefined };
  }
  return {
    conversation: messages.slice(2),
    previousCheckpoint: assistantMessageText(checkpoint),
  };
}

function keepNonToolResultMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.flatMap((message): ModelMessage[] => {
    if (message.role === "tool") return [];
    if (message.role !== "assistant") return [message];
    const text = assistantMessageText(message);
    return text.length > 0 ? [{ content: text, role: "assistant" }] : [];
  });
}

function assistantMessageText(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content.trim();
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
}

function selectRecent(
  messages: readonly ModelMessage[],
  config: CompactionBudget,
  budget: number,
): ModelMessage[] {
  return splitMessages({
    countTokens: config.estimate,
    keepCurrentTurn: false,
    keepRecentExchanges: recentExchangeCount(messages, config.recentWindowSize),
    maxRecentTokens: budget,
    messages,
  }).recent;
}

function recentExchangeCount(messages: readonly ModelMessage[], maxMessages: number): number {
  const exchanges = groupMessageExchanges(messages);
  const cap = Math.max(0, Math.min(maxMessages, messages.length - 1));
  let counted = 0;
  let kept = 0;
  for (let index = exchanges.length - 1; index >= 0; index -= 1) {
    const size = exchanges[index]!.messages.length;
    if (counted + size > cap) break;
    counted += size;
    kept += 1;
  }
  return kept;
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
