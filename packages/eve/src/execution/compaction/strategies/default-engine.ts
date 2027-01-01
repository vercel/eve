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
import { turnAnchorOf } from "#shared/turn-anchor.js";
import {
  clipMiddleUtf16Safe,
  COMPACTION_PROMPT_OVERHEAD_TOKENS,
  COMPACTION_RESUMPTION_MESSAGE,
  createCompactionPrompt,
  serializeToolResultOutput,
  sliceUtf16Safe,
  stubContentOutputFileParts,
  TRANSCRIPT_PAYLOAD_LIMIT,
} from "./checkpoint-prompt.js";

const KEPT_TAIL_TOKENS = 20_000;
const MIN_CLIP_CHARS = 40;
const MIN_DEGRADED_ENTRY_CHARS = 16;
const MAX_CHECKPOINT_CHUNKS = 8;
const CAPPED_RESULT_PREFIX =
  "[Truncated by eve: tool result reduced during context compaction. Re-run the tool if you need the full output.]\n\n";
const OMITTED_FILE_NOTE =
  "[eve: a file in this message was omitted during context compaction: it is too large for the context window.]";

type ContentPart = Exclude<ModelMessage["content"], string>[number];

export type CompactionStage = "summary-only" | "tail" | "text-tail";

/** Where a text compaction summary checkpoint is placed in compacted history. */
export type CheckpointPlacement = "top" | "bottom";

export interface CompactionBudget {
  readonly estimate: (messages: readonly ModelMessage[]) => number;
  readonly keepRecentTokens?: number;
  readonly lastStage?: CompactionStage;
  readonly nextStepRoom?: "optional" | "required";
  readonly placement?: CheckpointPlacement;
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
    replays: readonly ModelMessage[],
    threshold: number,
  ): ModelMessage[] => (resume ? resumeAfter(kept, replays, threshold, config.estimate) : kept);

  const bottom = config.placement === "bottom";
  const withCheckpoint = (summary: string, tail: readonly ModelMessage[]): ModelMessage[] =>
    bottom ? [...tail, ...checkpointHead(summary)] : [...checkpointHead(summary), ...tail];
  const defaultTailBudget = Math.min(KEPT_TAIL_TOKENS, Math.floor(config.threshold / 2));
  const budget =
    config.keepRecentTokens !== undefined
      ? Math.min(
          config.keepRecentTokens,
          Math.floor(config.threshold / 2),
          Math.floor(config.target * 0.8),
        )
      : defaultTailBudget;
  const liveBudget = Math.max(defaultTailBudget, budget);
  const checkpointCap = Math.floor(config.threshold / 2);
  const summaryBudget =
    transcriptBudgetTokens ?? config.threshold + COMPACTION_PROMPT_OVERHEAD_TOKENS;
  const recentConfig = forceSummary ? { ...config, recentWindowSize: 1 } : config;
  const start: CompactionStage =
    config.lastStage === undefined
      ? "tail"
      : config.lastStage === "tail"
        ? "text-tail"
        : "summary-only";

  const capped = mapToolResults(conversation, ({ output }) => capToolResult(output));
  const unansweredIndices = resume ? findTrailingUnansweredUserIndices(capped, forceSummary) : [];
  const currentIndex = unansweredIndices.at(-1) ?? -1;
  const current = currentIndex < 0 ? undefined : capped[currentIndex];
  const fit =
    current === undefined ? undefined : fitCurrentMessage(current, liveBudget, config.estimate);
  const latestReplay = fit?.replay ?? current;
  const replays: ModelMessage[] = [];
  const replayIndices: number[] = [];
  if (latestReplay !== undefined) {
    replays.push(latestReplay);
    replayIndices.push(currentIndex);
    if (fit === undefined) {
      for (let i = unansweredIndices.length - 2; i >= 0; i -= 1) {
        const idx = unansweredIndices[i]!;
        const candidate = capped[idx];
        if (candidate === undefined) continue;
        if (config.estimate([candidate, ...replays]) > liveBudget) break;
        replays.unshift(candidate);
        replayIndices.unshift(idx);
      }
    }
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
  const floorRequests = floorRequest === undefined ? [] : [floorRequest];
  const floor = withResumptionGuard(
    withCheckpoint("", []),
    floorRequests,
    Number.POSITIVE_INFINITY,
  );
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
  const fits = (candidate: readonly ModelMessage[]) => config.estimate(candidate) <= limit;
  const reachesTarget = (candidate: readonly ModelMessage[]) =>
    config.estimate(candidate) <= Math.min(config.target, limit);

  let preparedCheckpoint: Promise<string | undefined> | undefined;
  const summarizeMessages = async (messages: readonly ModelMessage[]) => {
    const activeCheckpoint = await (preparedCheckpoint ??= fitPreviousCheckpoint({
      budget: summaryBudget,
      estimate: config.estimate,
      previousCheckpoint,
      summarize,
    }));
    const summaryPrompt = createBoundedCompactionPrompt({
      budget: summaryBudget,
      estimate: config.estimate,
      messages,
      previousCheckpoint: activeCheckpoint,
    });
    if (summaryPrompt === undefined) {
      throw new CompactionOverLimitError(
        `The compaction summary prompt exceeds the ~${summaryBudget}-token summary budget.`,
      );
    }
    return await summarize({
      messages: [frameworkMessage("context.compaction", summaryPrompt.prompt)],
      system: summaryPrompt.system,
    });
  };

  if (resume && !forceSummary && config.lastStage === undefined) {
    const kept = await keepCurrentTurn({
      bottom,
      budget,
      checkpointCap,
      config,
      conversation,
      fits,
      summarizeMessages,
      withCheckpoint,
    });
    if (kept !== undefined) return { messages: kept, stage: "tail" };
  }

  let everything: readonly ModelMessage[] =
    fit === undefined
      ? capped
      : capped.map((message, index) => (index === currentIndex ? fit.cut : message));
  let removed: readonly ModelMessage[] | undefined;
  let recent: ModelMessage[];
  if (bottom) {
    const trailingStart = contiguousTrailingUserStart(capped.length, replayIndices);
    const liveAtEnd = trailingStart >= 0;
    const pool = liveAtEnd ? capped.slice(0, trailingStart) : capped;
    const cutOfLive = liveAtEnd && fit !== undefined ? [fit.cut] : [];
    const kept =
      liveAtEnd && replays.length > 0
        ? selectRecent(pool, recentConfig, Math.max(0, budget - config.estimate(replays)))
        : selectRecent(pool, recentConfig, budget);
    if (liveAtEnd && pool.length + cutOfLive.length > 0) everything = [...pool, ...cutOfLive];
    const older = [...pool.slice(0, pool.length - kept.length), ...cutOfLive];
    const nothingRemoved = older.length === 0 && previousCheckpoint === undefined;
    removed = nothingRemoved ? undefined : older;
    recent = nothingRemoved ? [] : kept;
  } else {
    recent = selectRecent(capped, recentConfig, budget);
    const tailStart = capped.length - recent.length;
    const missingReplays = replays.filter((_, index) => replayIndices[index]! < tailStart);
    if (missingReplays.length > 0) {
      recent = selectRecent(
        capped,
        recentConfig,
        Math.max(0, budget - config.estimate(missingReplays)),
      );
    }
  }
  let whole: Promise<string> | undefined;
  const stageSummary = async (stage: CompactionStage): Promise<string> => {
    if (removed !== undefined && removed.length > 0 && stage === "tail") {
      return await summarizeMessages(removed);
    }
    if (
      removed !== undefined &&
      removed.length === 0 &&
      stage === "tail" &&
      previousCheckpoint !== undefined
    ) {
      return previousCheckpoint;
    }
    return await (whole ??= summarizeMessages(everything));
  };

  if (start === "tail") {
    const summary = await stageSummary("tail");
    const verbatim = withResumptionGuard(withCheckpoint(summary, recent), replays, limit);
    if (reachesTarget(verbatim)) {
      const cappedSummary = capSummaryText(summary, checkpointCap, config.estimate);
      const result =
        cappedSummary === summary
          ? verbatim
          : withResumptionGuard(withCheckpoint(cappedSummary, recent), replays, limit);
      return { messages: result, stage: "tail" };
    }
  }

  if (start !== "summary-only") {
    const summary = await stageSummary("text-tail");
    const strippedTail = keepNonToolResultMessages(recent);
    const stripped = withResumptionGuard(withCheckpoint(summary, strippedTail), replays, limit);
    if (reachesTarget(stripped)) {
      const cappedSummary = capSummaryText(summary, checkpointCap, config.estimate);
      const result =
        cappedSummary === summary
          ? stripped
          : withResumptionGuard(withCheckpoint(cappedSummary, strippedTail), replays, limit);
      return { messages: result, stage: "text-tail" };
    }
  }

  const summary = capSummaryText(
    await stageSummary("summary-only"),
    checkpointCap,
    config.estimate,
  );
  const noTail = withResumptionGuard(withCheckpoint(summary, []), replays, limit);
  if (fits(noTail)) return { messages: noTail, stage: "summary-only" };

  const withClippedSummary = (requests: readonly ModelMessage[]): ModelMessage[] | undefined =>
    clipSummaryToFit(
      summary,
      (summaryText) => withResumptionGuard(withCheckpoint(summaryText, []), requests, limit),
      fits,
    );

  for (let startIdx = 0; startIdx < replays.length; startIdx += 1) {
    const clipped = withClippedSummary(replays.slice(startIdx));
    if (clipped !== undefined) return { messages: clipped, stage: "summary-only" };
  }
  if (replays.length === 0) {
    const clipped = withClippedSummary([]);
    if (clipped !== undefined) return { messages: clipped, stage: "summary-only" };
  }

  const requestBudget =
    limit - config.estimate(withResumptionGuard(withCheckpoint("", []), [], limit));
  const request =
    noFiles === undefined
      ? undefined
      : (fitCurrentMessage(noFiles, requestBudget, config.estimate)?.replay ?? noFiles);
  return {
    messages:
      withClippedSummary(request === undefined ? [] : [request]) ??
      withClippedSummary(floorRequest === undefined ? [] : [floorRequest]) ??
      floor,
    stage: "summary-only",
  };
}

async function keepCurrentTurn(input: {
  readonly bottom: boolean;
  readonly budget: number;
  readonly checkpointCap: number;
  readonly config: CompactionBudget;
  readonly conversation: readonly ModelMessage[];
  readonly fits: (candidate: readonly ModelMessage[]) => boolean;
  readonly summarizeMessages: (messages: readonly ModelMessage[]) => Promise<string>;
  readonly withCheckpoint: (summary: string, tail: readonly ModelMessage[]) => ModelMessage[];
}): Promise<ModelMessage[] | undefined> {
  const { bottom, checkpointCap, config, conversation, fits } = input;
  const currentIndex = findLastRealUserIndex(conversation);
  if (currentIndex <= 0) return undefined;

  const turnStart = currentTurnStart(conversation, currentIndex);
  const earlier = conversation.slice(0, turnStart);
  if (earlier.every(isFrameworkMessage)) return undefined;

  const currentTurn = conversation.slice(turnStart);
  if (
    (currentIndex === conversation.length - 1 || config.keepRecentTokens !== undefined) &&
    config.estimate(currentTurn) <= input.budget &&
    !hasModifiedToolResult(currentTurn)
  ) {
    return undefined;
  }
  if (
    bottom &&
    config.estimate(currentTurn) <= input.budget &&
    !hasModifiedToolResult(currentTurn)
  ) {
    return undefined;
  }

  const build = (summaryText: string) =>
    resumeAfter(
      input.withCheckpoint(summaryText, currentTurn),
      [],
      config.threshold,
      config.estimate,
    );
  if (!fits(build(""))) return undefined;

  const cappedEarlier = mapToolResults(earlier, ({ output }) => capToolResult(output));
  const summary = capSummaryText(
    await input.summarizeMessages(cappedEarlier),
    checkpointCap,
    config.estimate,
  );
  const kept = build(summary);
  return fits(kept) ? kept : (clipSummaryToFit(summary, build, fits) ?? build(""));
}

function hasModifiedToolResult(messages: readonly ModelMessage[]): boolean {
  for (const message of messages) {
    if (message.role !== "tool" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      if (capToolResult(part.output) !== part.output) return true;
    }
  }
  return false;
}

function currentTurnStart(conversation: readonly ModelMessage[], currentIndex: number): number {
  const current = conversation[currentIndex];
  const turnId = current === undefined ? undefined : turnAnchorOf(current);
  if (turnId === undefined) return currentIndex;
  let start = currentIndex;
  while (start > 0) {
    const previous = conversation[start - 1];
    if (
      previous === undefined ||
      !isFrameworkMessage(previous) ||
      turnAnchorOf(previous) !== turnId
    ) {
      break;
    }
    start -= 1;
  }
  return start;
}

function measureSummaryPrompt(
  estimate: CompactionBudget["estimate"],
  prompt: { readonly prompt: string; readonly system: string },
): number {
  return estimate([
    { content: prompt.system, role: "system" },
    frameworkMessage("context.compaction", prompt.prompt),
  ]);
}

function estimateSummaryPromptTokens(
  estimate: CompactionBudget["estimate"],
  previousCheckpoint: string | undefined,
): number {
  return measureSummaryPrompt(
    estimate,
    createCompactionPrompt({ estimate, messages: [], previousCheckpoint }),
  );
}

function createBoundedCompactionPrompt(input: {
  readonly budget: number;
  readonly estimate: CompactionBudget["estimate"];
  readonly messages: readonly ModelMessage[];
  readonly previousCheckpoint: string | undefined;
}): { readonly prompt: string; readonly system: string } | undefined {
  const { budget, estimate, messages } = input;
  const envelopeTokens = estimateSummaryPromptTokens(estimate, undefined);
  if (envelopeTokens > budget) return undefined;

  let previousCheckpoint = input.previousCheckpoint;
  let built = createCompactionPrompt({
    estimate,
    messages,
    previousCheckpoint,
    transcriptBudgetTokens: budget,
  });
  if (measureSummaryPrompt(estimate, built) <= budget) return built;

  if (
    previousCheckpoint !== undefined &&
    previousCheckpoint.trim().length > 0 &&
    messages.length > 0
  ) {
    const checkpointLimit = Math.max(
      envelopeTokens,
      Math.min(budget, Math.floor(envelopeTokens + (budget - envelopeTokens) * 0.75)),
    );
    if (estimateSummaryPromptTokens(estimate, previousCheckpoint.trim()) > checkpointLimit) {
      previousCheckpoint = clipCheckpointToBudget(previousCheckpoint.trim(), estimate, budget);
      built = createCompactionPrompt({
        estimate,
        messages,
        previousCheckpoint,
        transcriptBudgetTokens: budget,
      });
      if (measureSummaryPrompt(estimate, built) <= budget) return built;
    }
  }

  const cpText = previousCheckpoint?.trim() ?? "(none)";
  const prefix = `<previous-checkpoint>\n${cpText}\n</previous-checkpoint>\n\n<conversation>\nConversation transcript:\n`;
  const suffixStart = built.prompt.lastIndexOf("\n</conversation>\n\n");
  if (!built.prompt.startsWith(prefix) || suffixStart < prefix.length) return undefined;

  const suffix = built.prompt.slice(suffixStart);
  const transcript = built.prompt.slice(prefix.length, suffixStart);
  if (transcript === "(empty)") return undefined;

  const sections = transcript
    .split(/\n\n(?=### (?:system|user|assistant|tool)\n)/u)
    .map((section) => {
      const nl = section.indexOf("\n");
      if (nl === -1) return { body: section.replace(/\s+/g, " ").trim(), header: "" };
      return {
        body: section
          .slice(nl + 1)
          .replace(/\s+/g, " ")
          .trim(),
        header: section.slice(0, nl),
      };
    });
  const maxLen = sections.reduce((max, s) => Math.max(max, s.body.length), 0);
  const render = (charCap: number): { readonly prompt: string; readonly system: string } => {
    const rendered = sections
      .map(({ body, header }) => {
        const bounded =
          body.length <= charCap ? body : `${sliceUtf16Safe(body, charCap).trimEnd()}…`;
        return header.length > 0 ? `${header}\n${bounded}` : bounded;
      })
      .join("\n\n");
    return { prompt: `${prefix}${rendered}${suffix}`, system: built.system };
  };

  const floor = sections.length === 1 ? 1 : MIN_DEGRADED_ENTRY_CHARS;
  if (measureSummaryPrompt(estimate, render(floor)) > budget) return undefined;
  let low = floor;
  let high = maxLen;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measureSummaryPrompt(estimate, render(mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return render(low);
}

function clipCheckpointToBudget(
  checkpointText: string,
  estimate: CompactionBudget["estimate"],
  budget: number,
): string {
  const envelopeTokens = estimateSummaryPromptTokens(estimate, undefined);
  const checkpointLimit = Math.max(
    envelopeTokens,
    Math.min(budget, Math.floor(envelopeTokens + (budget - envelopeTokens) * 0.75)),
  );
  if (estimateSummaryPromptTokens(estimate, checkpointText) <= checkpointLimit) {
    return checkpointText;
  }
  const clipped = clipTextToFit(
    checkpointText,
    (candidate) => estimateSummaryPromptTokens(estimate, candidate) <= checkpointLimit,
  );
  return clipped ?? "";
}

async function fitPreviousCheckpoint(input: {
  readonly budget: number;
  readonly estimate: CompactionBudget["estimate"];
  readonly previousCheckpoint: string | undefined;
  readonly summarize: CompactionSummarizer;
}): Promise<string | undefined> {
  const { budget, estimate, previousCheckpoint, summarize } = input;
  if (previousCheckpoint === undefined) return undefined;
  const trimmed = previousCheckpoint.trim();
  if (trimmed.length === 0) return previousCheckpoint;
  if (estimateSummaryPromptTokens(estimate, trimmed) <= budget) {
    return previousCheckpoint;
  }
  const availableTokens = budget - estimateSummaryPromptTokens(estimate, undefined);
  if (availableTokens < 256) return clipCheckpointToBudget(trimmed, estimate, budget);
  const maxChunkChars = Math.max(1_000, Math.floor(availableTokens * 2));
  const source =
    trimmed.length > maxChunkChars * MAX_CHECKPOINT_CHUNKS
      ? clipMiddleUtf16Safe(trimmed, maxChunkChars * MAX_CHECKPOINT_CHUNKS)
      : trimmed;
  const chunks: string[] = [];
  for (let offset = 0; offset < source.length;) {
    const chunk = sliceUtf16Safe(source.slice(offset), maxChunkChars);
    if (chunk.length === 0) break;
    chunks.push(chunk);
    offset += chunk.length;
  }
  if (chunks.length <= 1) return clipCheckpointToBudget(trimmed, estimate, budget);
  const runningTokenCap = Math.max(128, Math.floor(availableTokens * 0.4));
  let running: string | undefined;
  for (const chunk of chunks) {
    const prompt = createBoundedCompactionPrompt({
      budget,
      estimate,
      messages: [{ content: chunk, role: "user" }],
      previousCheckpoint: running,
    });
    if (prompt === undefined) return clipCheckpointToBudget(trimmed, estimate, budget);
    const next = await summarize({
      messages: [frameworkMessage("context.compaction", prompt.prompt)],
      system: prompt.system,
    });
    if (
      next.length >= chunk.length &&
      estimate([{ content: next, role: "user" }]) > runningTokenCap
    ) {
      return clipCheckpointToBudget(trimmed, estimate, budget);
    }
    running =
      estimate([{ content: next, role: "user" }]) <= runningTokenCap
        ? next
        : (clipTextToFit(
            next,
            (c) => estimate([{ content: c, role: "user" }]) <= runningTokenCap,
          ) ?? sliceUtf16Safe(next, runningTokenCap * 2));
  }
  return running;
}

function capSummaryText(
  summary: string,
  checkpointCap: number,
  estimate: CompactionBudget["estimate"],
): string {
  if (estimate(checkpointHead(summary)) <= checkpointCap) return summary;
  return (
    clipTextToFit(summary, (candidate) => estimate(checkpointHead(candidate)) <= checkpointCap) ??
    ""
  );
}

function clipTextToFit(text: string, fitsText: (candidate: string) => boolean): string | undefined {
  const render = (chars: number) =>
    chars < MIN_CLIP_CHARS ? sliceUtf16Safe(text, chars) : clipMiddleUtf16Safe(text, chars);
  if (!fitsText(render(0))) return undefined;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fitsText(render(mid))) low = mid;
    else high = mid - 1;
  }
  return render(low);
}

function clipSummaryToFit(
  summary: string,
  build: (summaryText: string) => ModelMessage[],
  fits: (candidate: readonly ModelMessage[]) => boolean,
): ModelMessage[] | undefined {
  const clipped = clipTextToFit(summary, (candidate) => fits(build(candidate)));
  return clipped === undefined ? undefined : build(clipped);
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
  replays: readonly ModelMessage[],
  threshold: number,
  estimate: (messages: readonly ModelMessage[]) => number,
): ModelMessage[] {
  const last = messages.at(-1);
  const isKept = (replay: ModelMessage) =>
    messages.some((message) => message.role === "user" && message.content === replay.content);
  const missing = replays.filter((replay) => !isKept(replay));
  if (last !== undefined && last.role !== "assistant" && !isSummaryMessage(last)) {
    if (missing.length === 0) return messages;
    if (last.role === "user") {
      const suffixLen = trailingReplaySuffixLength(messages, replays);
      if (suffixLen > 0) {
        const merged = [...messages.slice(0, messages.length - suffixLen), ...replays];
        return estimate(merged) <= threshold ? merged : messages;
      }
      return messages;
    }
    return last.role === "tool" &&
      estimate(missing) <= threshold &&
      !awaitsProviderToolResult(messages)
      ? [...messages, ...missing]
      : messages;
  }
  return [
    ...messages,
    ...(missing.length > 0
      ? missing
      : [frameworkMessage("execution.continuation", COMPACTION_RESUMPTION_MESSAGE)]),
  ];
}

function trailingReplaySuffixLength(
  messages: readonly ModelMessage[],
  replays: readonly ModelMessage[],
): number {
  let matched = 0;
  while (matched < replays.length && matched < messages.length) {
    const m = messages[messages.length - 1 - matched];
    const r = replays[replays.length - 1 - matched];
    if (m?.role !== "user" || r?.role !== "user" || m.content !== r.content) break;
    matched += 1;
  }
  return matched;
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
  let noted = false;
  const parts: ContentPart[] = [];
  for (const p of message.content) {
    if (p.type === "text") parts.push(p);
    else if (!noted) {
      noted = true;
      parts.push({ text: OMITTED_FILE_NOTE, type: "text" });
    }
  }
  return noted ? ({ ...message, content: parts } as ModelMessage) : message;
}

function messageText(message: ModelMessage): string | undefined {
  if (typeof message.content === "string") return message.content;
  const texts = message.content.flatMap((p) => (p.type === "text" ? [p.text] : []));
  return texts.length ? texts.join("") : undefined;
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
  const cut: ContentPart[] = [];
  const replay: ContentPart[] = [];
  for (const p of message.content) {
    if (p.type !== "text") {
      cut.push(p);
      replay.push(p);
      continue;
    }
    const from = Math.max(0, Math.min(p.text.length, start - offset));
    const to = Math.max(from, Math.min(p.text.length, end - offset));
    offset += p.text.length;
    if (to > from) cut.push({ ...p, text: p.text.slice(from, to) });
    const here = to > from && !noted;
    if (here) noted = true;
    const text = `${p.text.slice(0, from)}${here ? note : ""}${p.text.slice(to)}`;
    if (text) replay.push({ ...p, text });
  }
  if (!noted) replay.push({ text: note, type: "text" });
  return {
    cut: { ...message, content: cut } as ModelMessage,
    replay: { ...message, content: replay } as ModelMessage,
  };
}

const findLastRealUserIndex = (conversation: readonly ModelMessage[]): number =>
  conversation.findLastIndex((m) => m.role === "user" && !isFrameworkMessage(m));

function findTrailingUnansweredUserIndices(
  conversation: readonly ModelMessage[],
  sinceAssistantReply: boolean,
): number[] {
  const lastUser = findLastRealUserIndex(conversation);
  if (lastUser < 0) return [];
  if (!sinceAssistantReply) {
    const boundaryIndex = conversation.findLastIndex((m) => m.role !== "user");
    const indices: number[] = [];
    for (let i = boundaryIndex + 1; i < conversation.length; i += 1) {
      const message = conversation[i];
      if (message !== undefined && message.role === "user" && !isFrameworkMessage(message)) {
        indices.push(i);
      }
    }
    return indices.length > 0 ? indices : [lastUser];
  }
  const currentTurnId = turnAnchorOf(conversation[lastUser]!);
  const hasAssistantAfterLastUser = conversation
    .slice(lastUser + 1)
    .some((m) => m.role === "assistant");
  const indices: number[] = [];
  let sawAssistantBeforeUser = false;
  for (let i = lastUser; i >= 0; i -= 1) {
    const message = conversation[i]!;
    if (message.role === "assistant") {
      if (hasAssistantAfterLastUser || assistantMessageText(message).length > 0) break;
      if (currentTurnId === undefined && sawAssistantBeforeUser) break;
      sawAssistantBeforeUser = true;
      continue;
    }
    if (message.role === "user" && !isFrameworkMessage(message)) {
      const turnId = turnAnchorOf(message);
      if (currentTurnId !== undefined && turnId !== undefined && turnId !== currentTurnId) break;
      indices.unshift(i);
    }
  }
  return indices.length > 0 ? indices : [lastUser];
}

function contiguousTrailingUserStart(length: number, replayIndices: readonly number[]): number {
  if (replayIndices.length === 0) return -1;
  let expected = length - 1;
  let start = -1;
  for (let i = replayIndices.length - 1; i >= 0; i -= 1) {
    if (replayIndices[i] !== expected) break;
    start = expected;
    expected -= 1;
  }
  return start;
}

export function findCheckpoint(messages: readonly ModelMessage[]): number | undefined {
  const sum = messages.findLastIndex(isSummaryMessage);
  if (sum !== -1) return sum;
  for (let i = messages.length - 2; i >= 0; i -= 1) {
    const m = messages[i];
    if (
      m?.role === "user" &&
      (m as { readonly kind?: string }).kind === "context.compaction" &&
      m.content === COMPACTION_CHECKPOINT_MARKER &&
      messages[i + 1]?.role === "assistant"
    ) {
      return i;
    }
  }
  return undefined;
}

export function extractPreviousCheckpoint(messages: readonly ModelMessage[]): {
  readonly conversation: ModelMessage[];
  readonly previousCheckpoint: string | undefined;
} {
  const { summary, messages: rest } = extractSummary(messages);
  if (summary !== undefined) {
    const text = assistantMessageText(summary);
    return {
      conversation: rest,
      previousCheckpoint: text.startsWith(COMPACTION_CHECKPOINT_MARKER)
        ? text.slice(COMPACTION_CHECKPOINT_MARKER.length).trimStart()
        : text,
    };
  }
  const i = findCheckpoint(messages);
  return i === undefined
    ? { conversation: [...messages], previousCheckpoint: undefined }
    : {
        conversation: [...messages.slice(0, i), ...messages.slice(i + 2)],
        previousCheckpoint: assistantMessageText(messages[i + 1]!),
      };
}

function keepNonToolResultMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  return messages.flatMap((m): ModelMessage[] => {
    if (m.role === "tool") return [];
    if (m.role !== "assistant") return [m];
    const text = assistantMessageText(m);
    return text ? [{ content: text, role: "assistant" }] : [];
  });
}

const assistantMessageText = (m: ModelMessage): string => (messageText(m) ?? "").trim();

function selectRecent(
  messages: readonly ModelMessage[],
  config: CompactionBudget,
  budget: number,
): ModelMessage[] {
  const exchanges = groupMessageExchanges(messages);
  const cap = Math.max(0, Math.min(config.recentWindowSize, messages.length - 1));
  let counted = 0;
  let kept = 0;
  for (let i = exchanges.length - 1; i >= 0; i -= 1) {
    const size = exchanges[i]!.messages.length;
    if (counted + size > cap) break;
    counted += size;
    kept += 1;
  }
  return splitMessages({
    countTokens: config.estimate,
    keepCurrentTurn: false,
    keepRecentExchanges: kept,
    maxRecentTokens: budget,
    messages,
  }).recent;
}

const frameworkMessage = (
  kind: "context.compaction" | "execution.continuation",
  content: string,
): ModelMessage => ({ content, kind, role: "user" }) as ModelMessage;

const isFrameworkMessage = (m: ModelMessage): boolean => {
  const { kind } = m as { readonly kind?: string };
  return kind !== undefined && kind !== "user";
};
