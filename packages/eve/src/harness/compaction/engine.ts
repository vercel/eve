import type { ModelMessage } from "ai";

import {
  clipMiddleUtf16Safe,
  COMPACTION_CHECKPOINT_MARKER,
  COMPACTION_PROMPT_ENVELOPE,
  COMPACTION_RESUMPTION_MESSAGE,
  createCompactionPrompt,
  serializeToolResultOutput,
  sliceUtf16Safe,
  stubContentOutputFileParts,
  TRANSCRIPT_PAYLOAD_LIMIT,
} from "#harness/compaction/prompt.js";
import { createFrameworkUserMessage, isFrameworkUserMessage } from "#harness/messages.js";
import { CompactionOverLimitError } from "#harness/compaction/over-limit-error.js";
import { awaitsProviderToolResult } from "#harness/provider-tool-history.js";
import { estimateTokens } from "#harness/token-estimate.js";
import type {
  CompactionConfig,
  CompactionStage,
  CompactionState,
  PromptMeasurement,
} from "#harness/types.js";

const KEPT_TAIL_TOKENS = 20_000;

const DEFAULT_ESTIMATE_RATIO = 1.6;

const MIN_CLIP_CHARS = 40;

export function estimateRatio(config: CompactionState): number {
  return config.estimateRatio ?? DEFAULT_ESTIMATE_RATIO;
}

type ModelMessageContentPart = Exclude<ModelMessage["content"], string>[number];
type MessagePart = ModelMessageContentPart;

const COMPACTION_PROMPT_OVERHEAD_TOKENS = estimateTokens([
  { content: COMPACTION_PROMPT_ENVELOPE.system, role: "system" },
  createFrameworkUserMessage("context.compaction", COMPACTION_PROMPT_ENVELOPE.prompt),
] satisfies ModelMessage[]);

function estimateScale(ratio: number | undefined): number {
  if (ratio === undefined || !Number.isFinite(ratio) || ratio <= 1) return 1;
  return Math.min(DEFAULT_ESTIMATE_RATIO, ratio);
}

export function getInputTokenCount(
  messages: readonly ModelMessage[],
  config: CompactionState,
  requestEnvelopeTokens = 0,
  previousEnvelopeTokens = 0,
): number {
  const prior = config.lastKnownInputTokens;
  const priorCount = config.lastKnownPromptMessageCount;
  const scale = estimateScale(config.estimateRatio);

  if (
    prior === undefined ||
    priorCount === undefined ||
    !Number.isInteger(priorCount) ||
    priorCount < 0 ||
    priorCount > messages.length
  ) {
    return Math.ceil((estimateTokens(messages) + requestEnvelopeTokens) * scale);
  }

  const appended = messages.slice(priorCount);
  return (
    prior +
    (appended.length === 0 ? 0 : Math.ceil(estimateTokens(appended) * scale)) +
    Math.max(0, requestEnvelopeTokens - previousEnvelopeTokens)
  );
}

export function withoutPromptMeasurement(config: CompactionState): CompactionState {
  const {
    lastKnownInputTokens: _input,
    lastKnownPromptMessageCount: _count,
    measurementsByModel: _byModel,
    ...rest
  } = config;
  return rest;
}

export function withPromptMeasurement(
  config: CompactionState,
  measured: {
    readonly promptMessages?: readonly ModelMessage[];
    readonly inputTokens?: number;
    readonly modelId: string;
    readonly promptMessageCount?: number;
    readonly requestEnvelopeTokens?: number;
  },
): CompactionState {
  const { lastStage, requestEnvelopeTokens: _envelope, ...next } = withoutPromptMeasurement(config);
  const { inputTokens, promptMessageCount, requestEnvelopeTokens, promptMessages, modelId } =
    measured;
  if (inputTokens === undefined || promptMessageCount === undefined) {
    return config.measurementsByModel === undefined
      ? next
      : { ...next, measurementsByModel: config.measurementsByModel };
  }
  const estimatedTokens =
    promptMessages === undefined
      ? undefined
      : estimateTokens(promptMessages) + (requestEnvelopeTokens ?? 0);
  const measurement: PromptMeasurement = {
    inputTokens,
    promptMessageCount,
    ...(requestEnvelopeTokens !== undefined && { requestEnvelopeTokens }),
  };
  return {
    ...next,
    ...(lastStage !== undefined && config.lastKnownInputTokens === undefined && { lastStage }),
    ...(estimatedTokens !== undefined &&
      estimatedTokens > 0 &&
      inputTokens > 0 && { estimateRatio: inputTokens / estimatedTokens }),
    lastKnownInputTokens: measurement.inputTokens,
    lastKnownPromptMessageCount: measurement.promptMessageCount,
    ...(measurement.requestEnvelopeTokens !== undefined && {
      requestEnvelopeTokens: measurement.requestEnvelopeTokens,
    }),
    measurementsByModel: { ...config.measurementsByModel, [modelId]: measurement },
  };
}

export function withModelPromptMeasurement(
  config: CompactionState,
  modelId: string,
  prompt?: {
    readonly messages: readonly ModelMessage[];
    readonly requestEnvelopeTokens: number;
  },
): CompactionState {
  const own = config.measurementsByModel?.[modelId];
  if (own === undefined) return config;
  const { requestEnvelopeTokens: _envelope, ...rest } = config;
  const selected: CompactionState = {
    ...rest,
    lastKnownInputTokens: own.inputTokens,
    lastKnownPromptMessageCount: own.promptMessageCount,
    ...(own.requestEnvelopeTokens !== undefined && {
      requestEnvelopeTokens: own.requestEnvelopeTokens,
    }),
  };
  if (prompt === undefined) return selected;
  const ownTokens = getInputTokenCount(
    prompt.messages,
    selected,
    prompt.requestEnvelopeTokens,
    own.requestEnvelopeTokens,
  );
  const latestTokens = getInputTokenCount(
    prompt.messages,
    config,
    prompt.requestEnvelopeTokens,
    config.requestEnvelopeTokens,
  );
  return latestTokens > ownTokens ? config : selected;
}

export function shouldCompact(
  messages: readonly ModelMessage[],
  config: CompactionConfig,
  requestEnvelopeTokens = 0,
  previousEnvelopeTokens = 0,
): boolean {
  return (
    messages.length > 0 &&
    getInputTokenCount(messages, config, requestEnvelopeTokens, previousEnvelopeTokens) +
      COMPACTION_PROMPT_OVERHEAD_TOKENS >
      config.threshold
  );
}

export type CompactionSummarizer = (prompt: {
  readonly messages: ModelMessage[];
  readonly system: string;
}) => Promise<string>;

export async function compactMessages(
  messages: ModelMessage[],
  config: CompactionConfig,
  summarize: CompactionSummarizer,
  forceSummary = false,
  resume = true,
  transcriptBudgetTokens?: number,
): Promise<{ readonly messages: ModelMessage[]; readonly stage: CompactionStage }> {
  const { conversation, previousCheckpoint } = splitCheckpoint(messages);
  return await summarizeWithinLimit({
    config,
    conversation,
    forceSummary,
    previousCheckpoint,
    resume,
    summarize,
    transcriptBudgetTokens,
  });
}

interface CompactionInput {
  readonly config: CompactionConfig;
  readonly conversation: readonly ModelMessage[];
  readonly forceSummary: boolean;
  readonly previousCheckpoint: string | undefined;
  readonly resume: boolean;
  readonly summarize: CompactionSummarizer;
  readonly transcriptBudgetTokens?: number;
}

async function summarizeWithinLimit(
  input: CompactionInput,
): Promise<{ readonly messages: ModelMessage[]; readonly stage: CompactionStage }> {
  const { config, forceSummary, previousCheckpoint, resume, summarize, transcriptBudgetTokens } =
    input;
  const fits = (candidate: readonly ModelMessage[]) =>
    estimateTokens(candidate) <= config.threshold;
  const reachesTarget = (candidate: readonly ModelMessage[]) =>
    Math.ceil(estimateTokens(candidate) * estimateRatio(config)) <= config.target;

  const conversation = capToolResults(input.conversation);
  const budget = Math.min(KEPT_TAIL_TOKENS, Math.floor(config.threshold / 2));
  const recentConfig = forceSummary ? { ...config, recentWindowSize: 1 } : config;
  const keepWithin = (allowance: number) =>
    selectRecentWindowSize(conversation, recentConfig, allowance);

  const currentIndex = resume ? findLastRealUserIndex(conversation) : -1;
  const current = conversation[currentIndex];
  const fit = current === undefined ? undefined : fitCurrentMessage(current, budget);
  const replay = fit?.replay ?? current;
  let keep = keepWithin(budget);
  if (replay !== undefined && currentIndex < conversation.length - keep) {
    keep = keepWithin(Math.max(0, budget - estimateTokens([replay])));
  }

  const guarded = (
    kept: ModelMessage[],
    request: ModelMessage | undefined = replay,
    threshold = config.threshold,
  ) => (resume ? resumeAfter(kept, request, threshold) : kept);

  const noFiles = current === undefined ? undefined : omitFiles(current);
  const floorCut = noFiles === undefined ? undefined : fitCurrentMessage(noFiles, 1)?.replay;
  const floorRequest =
    noFiles !== undefined &&
    floorCut !== undefined &&
    estimateTokens([floorCut]) < estimateTokens([noFiles])
      ? floorCut
      : noFiles;
  const floor = guarded(checkpointHead(""), floorRequest, Number.POSITIVE_INFINITY);
  if (!fits(floor)) throw overLimitError(config);

  const recent = recentWindow(conversation, keep);
  const summaryPrompt = createCompactionPrompt({
    messages:
      fit === undefined
        ? conversation
        : conversation.map((message, index) => (index === currentIndex ? fit.cut : message)),
    previousCheckpoint,
    transcriptBudgetTokens: transcriptBudgetTokens ?? config.threshold,
  });
  const summary = await summarize({
    messages: [createFrameworkUserMessage("context.compaction", summaryPrompt.prompt)],
    system: summaryPrompt.system,
  });

  const start = nextStage(config.lastStage);
  if (start === "tail") {
    const verbatim = guarded([...checkpointHead(summary), ...recent]);
    if (reachesTarget(verbatim)) return { messages: verbatim, stage: "tail" };
  }
  if (start !== "summary-only") {
    const stripped = guarded([...checkpointHead(summary), ...keepNonToolResultMessages(recent)]);
    if (reachesTarget(stripped)) return { messages: stripped, stage: "text-tail" };
  }
  const noTail = guarded(checkpointHead(summary));
  if (fits(noTail)) return { messages: noTail, stage: "summary-only" };

  const headWith = (chars: number, request: ModelMessage | undefined) =>
    guarded(
      checkpointHead(
        chars < MIN_CLIP_CHARS
          ? sliceUtf16Safe(summary, chars)
          : clipMiddleUtf16Safe(summary, chars),
      ),
      request,
    );
  const clippedSummaryFor = (request: ModelMessage | undefined): ModelMessage[] | undefined => {
    if (!fits(headWith(0, request))) return undefined;
    let low = 0;
    let high = summary.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(headWith(mid, request))) low = mid;
      else high = mid - 1;
    }
    return headWith(low, request);
  };

  const clipped = clippedSummaryFor(replay);
  if (clipped !== undefined) return { messages: clipped, stage: "summary-only" };

  const requestBudget =
    config.threshold - estimateTokens(guarded(checkpointHead(""), undefined, config.threshold));
  const request =
    noFiles === undefined
      ? undefined
      : (fitCurrentMessage(noFiles, requestBudget)?.replay ?? noFiles);
  return {
    messages: clippedSummaryFor(request) ?? clippedSummaryFor(floorRequest) ?? floor,
    stage: "summary-only",
  };
}

function overLimitError(config: CompactionConfig): CompactionOverLimitError {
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
      if (serialized.length > TRANSCRIPT_PAYLOAD_LIMIT) {
        changed = true;
        return {
          ...part,
          output: {
            type: output.type === "error-text" ? ("error-text" as const) : ("text" as const),
            value: `${CAPPED_RESULT_PREFIX}${clipMiddleUtf16Safe(serialized, TRANSCRIPT_PAYLOAD_LIMIT - CAPPED_RESULT_PREFIX.length)}`,
          },
        };
      }
      if (output === part.output) {
        return part;
      }
      changed = true;
      return { ...part, output };
    });

    return changed ? { ...message, content } : message;
  });
}

function resumeAfter(
  messages: ModelMessage[],
  replay: ModelMessage | undefined,
  threshold: number,
): ModelMessage[] {
  const lastRole = messages.at(-1)?.role;
  const alreadyKept =
    replay !== undefined &&
    messages.some((message) => message.role === "user" && message.content === replay.content);

  if (lastRole !== undefined && lastRole !== "assistant") {
    if (
      lastRole === "tool" &&
      replay !== undefined &&
      !alreadyKept &&
      estimateTokens([replay]) <= threshold &&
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
      : createFrameworkUserMessage("execution.continuation", COMPACTION_RESUMPTION_MESSAGE),
  ];
}

function fitCurrentMessage(
  message: ModelMessage,
  budget: number,
): { readonly cut: ModelMessage; readonly replay: ModelMessage } | undefined {
  const text = messageText(message);
  if (text === undefined || budget <= 0 || estimateTokens([message]) <= budget) {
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
      if (estimateTokens([fitted.replay]) <= budget) {
        return fitted;
      }
    }
    keptChars = Math.floor(keptChars * 0.9) - 1;
  }
  return split(0, text.length);
}

const OMITTED_FILE_NOTE =
  "[eve: a file in this message was omitted during context compaction: it is too large for the context window.]";

function checkpointHead(summary: string): ModelMessage[] {
  return [
    createFrameworkUserMessage("context.compaction", COMPACTION_CHECKPOINT_MARKER),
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

function splitMessageText(
  message: ModelMessage,
  start: number,
  end: number,
  note: string,
): { readonly cut: ModelMessage; readonly replay: ModelMessage } {
  const parts =
    typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;
  let offset = 0;
  let noted = false;
  const cutParts: MessagePart[] = [];
  const replayParts: MessagePart[] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      cutParts.push(part);
      replayParts.push(part);
      continue;
    }
    const from = Math.max(0, Math.min(part.text.length, start - offset));
    const to = Math.max(from, Math.min(part.text.length, end - offset));
    offset += part.text.length;
    if (to > from) {
      cutParts.push({ ...part, text: part.text.slice(from, to) });
    }
    const cutHere: boolean = to > from && !noted;
    noted ||= cutHere;
    const text = `${part.text.slice(0, from)}${cutHere ? note : ""}${part.text.slice(to)}`;
    if (text.length > 0) {
      replayParts.push({ ...part, text });
    }
  }
  if (!noted) {
    replayParts.push({ type: "text", text: note });
  }
  const withParts = (kept: readonly MessagePart[]) =>
    ({
      ...message,
      content:
        typeof message.content === "string"
          ? kept.map((part) => (part.type === "text" ? part.text : "")).join("")
          : kept,
    }) as ModelMessage;
  return { cut: withParts(cutParts), replay: withParts(replayParts) };
}

function findLastRealUserIndex(conversation: readonly ModelMessage[]): number {
  return conversation.findLastIndex(
    (message) => message.role === "user" && !isFrameworkUserMessage(message),
  );
}

function splitCheckpoint(messages: readonly ModelMessage[]): {
  readonly conversation: ModelMessage[];
  readonly previousCheckpoint: string | undefined;
} {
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
    return text.length > 0 ? [{ content: text, role: "assistant" as const }] : [];
  });
}

function assistantMessageText(message: ModelMessage): string {
  return messageText(message)?.trim() ?? "";
}

function nextStage(lastStage: CompactionStage | undefined): CompactionStage {
  if (lastStage === undefined) return "tail";
  return lastStage === "tail" ? "text-tail" : "summary-only";
}

function selectRecentWindowSize(
  messages: readonly ModelMessage[],
  config: CompactionConfig,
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

    const messageTokens = estimateTokens([message]);
    if (recentTokens + messageTokens > budget) {
      break;
    }

    recentTokens += messageTokens;
    keep += 1;
  }

  return keep;
}

function recentWindow(messages: readonly ModelMessage[], keep: number): ModelMessage[] {
  if (keep <= 0) return [];
  let split = messages.length - keep;
  while (split < messages.length && opensWithEarlierResult(messages[split]!)) {
    split += 1;
  }
  return messages.slice(split);
}

function opensWithEarlierResult(message: ModelMessage): boolean {
  if (message.role === "tool") return true;
  if (message.role !== "assistant" || !Array.isArray(message.content)) return false;
  const calls = new Set(
    message.content.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : [])),
  );
  return message.content.some((part) => part.type === "tool-result" && !calls.has(part.toolCallId));
}
