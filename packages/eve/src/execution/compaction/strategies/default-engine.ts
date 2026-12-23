import type { ModelMessage, ToolCallPart, ToolResultPart } from "ai";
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
import { isObject } from "#shared/guards.js";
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

/** Where a text compaction summary checkpoint is placed in compacted history. */
export type CheckpointPlacement = "top" | "bottom";

export class RetainedSkillsOverLimitError extends CompactionOverLimitError {}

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
    replay: ModelMessage | undefined,
    threshold: number,
  ): ModelMessage[] => (resume ? resumeAfter(kept, replay, threshold, config.estimate) : kept);

  const bottom = config.placement === "bottom";
  const withCheckpoint = (summary: string, tail: readonly ModelMessage[]): ModelMessage[] =>
    bottom ? [...tail, ...checkpointHead(summary)] : [...checkpointHead(summary), ...tail];
  const liveBudget = Math.min(KEPT_TAIL_TOKENS, Math.floor(config.threshold / 2));
  const budget =
    config.keepRecentTokens !== undefined
      ? Math.min(
          config.keepRecentTokens,
          Math.floor(config.threshold / 2),
          Math.floor(config.target * 0.8),
        )
      : liveBudget;
  const recentConfig = forceSummary ? { ...config, recentWindowSize: 1 } : config;
  const start: CompactionStage =
    config.lastStage === undefined
      ? "tail"
      : config.lastStage === "tail"
        ? "text-tail"
        : "summary-only";

  const capped = mapToolResults(conversation, ({ messageIndex, output, partIndex }) => {
    const message = conversation[messageIndex];
    const rawPart = Array.isArray(message?.content) ? message.content[partIndex] : undefined;
    return isSkillLoadResultPart(rawPart) ? output : capToolResult(output);
  });
  const { latest: activatedSkills, supersededCallIds } = collectActivatedSkills(capped);
  const allRetainedSkills = retainedSkillMessagesFor(activatedSkills, []);
  const currentIndex = resume ? findLastRealUserIndex(capped) : -1;
  const current = currentIndex < 0 ? undefined : capped[currentIndex];
  const fit =
    current === undefined ? undefined : fitCurrentMessage(current, liveBudget, config.estimate);
  const replay = fit?.replay ?? current;

  const noFiles = current === undefined ? undefined : omitFiles(current);
  const floorCut =
    noFiles === undefined ? undefined : fitCurrentMessage(noFiles, 1, config.estimate)?.replay;
  const floorRequest =
    noFiles !== undefined &&
    floorCut !== undefined &&
    config.estimate([floorCut]) < config.estimate([noFiles])
      ? floorCut
      : noFiles;
  const floorWithoutSkills = withResumptionGuard(
    withCheckpoint("", []),
    floorRequest,
    Number.POSITIVE_INFINITY,
  );
  const floor = withResumptionGuard(
    withCheckpoint("", allRetainedSkills),
    floorRequest,
    Number.POSITIVE_INFINITY,
  );
  const floorTokens = config.estimate(floor);
  const shrinks = floorTokens <= progressLimit;
  if (floorTokens > config.threshold || (!shrinks && config.nextStepRoom === "required")) {
    if (allRetainedSkills.length > 0 && config.estimate(floorWithoutSkills) <= config.threshold) {
      const skillTokens = Math.round(config.estimate(allRetainedSkills));
      throw new RetainedSkillsOverLimitError(
        `Retained activated skill instructions (~${skillTokens} tokens) do not fit in the ~${config.threshold}-token conversation budget for this model. Use a model with a larger context window, clear the session history, or shorten the activated skills.`,
      );
    }
    throw new CompactionOverLimitError(
      `The agent's system prompt, tools and memory leave only ~${config.threshold} tokens for the conversation, too few to compact it. Shorten the instructions, remove tools or trim memory, or raise \`compaction.threshold\`.`,
    );
  }
  const headroom =
    floorTokens + stepTokens <= config.threshold
      ? Math.min(stepTokens, Math.max(0, config.threshold - config.target))
      : 0;
  const limit = shrinks ? Math.min(config.threshold - headroom, progressLimit) : config.threshold;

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

  let everything: readonly ModelMessage[] =
    fit === undefined
      ? capped
      : capped.map((message, index) => (index === currentIndex ? fit.cut : message));
  let removed: readonly ModelMessage[] | undefined;
  let recent: ModelMessage[];
  if (bottom) {
    const liveAtEnd = currentIndex >= 0 && currentIndex === capped.length - 1;
    const pool = liveAtEnd ? capped.slice(0, currentIndex) : capped;
    const cutOfLive = liveAtEnd && fit !== undefined ? [fit.cut] : [];
    const kept =
      liveAtEnd && replay !== undefined
        ? selectRecent(pool, recentConfig, Math.max(0, budget - config.estimate([replay])))
        : selectRecent(pool, recentConfig, budget);
    if (liveAtEnd && pool.length + cutOfLive.length > 0) everything = [...pool, ...cutOfLive];
    const older = [...pool.slice(0, pool.length - kept.length), ...cutOfLive];
    const nothingRemoved = older.length === 0 && previousCheckpoint === undefined;
    removed = nothingRemoved ? undefined : older;
    recent = nothingRemoved ? [] : kept;
  } else {
    recent = selectRecent(capped, recentConfig, budget);
    if (replay !== undefined && currentIndex < capped.length - recent.length) {
      recent = selectRecent(capped, recentConfig, Math.max(0, budget - config.estimate([replay])));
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

  const fits = (candidate: readonly ModelMessage[]) => config.estimate(candidate) <= limit;
  const reachesTarget = (candidate: readonly ModelMessage[]) =>
    config.estimate(candidate) <= Math.min(config.target, limit);

  if (start === "tail") {
    const summary = await stageSummary("tail");
    const dedupedRecent = stripSupersededSkillLoads(recent, supersededCallIds);
    const retainedForRecent = retainedSkillMessagesFor(activatedSkills, dedupedRecent);
    const verbatim = withResumptionGuard(
      withCheckpoint(summary, [...retainedForRecent, ...dedupedRecent]),
      replay,
      limit,
    );
    if (reachesTarget(verbatim)) return { messages: verbatim, stage: "tail" };
  }

  if (start !== "summary-only") {
    const summary = await stageSummary("text-tail");
    const strippedTail = keepNonToolResultMessages(recent);
    const retainedForTextTail = retainedSkillMessagesFor(activatedSkills, strippedTail);
    const stripped = withResumptionGuard(
      withCheckpoint(summary, [...retainedForTextTail, ...strippedTail]),
      replay,
      limit,
    );
    if (reachesTarget(stripped)) return { messages: stripped, stage: "text-tail" };
  }

  const summary = await stageSummary("summary-only");
  const noTail = withResumptionGuard(withCheckpoint(summary, allRetainedSkills), replay, limit);
  if (fits(noTail)) return { messages: noTail, stage: "summary-only" };

  const withClippedSummary = (request: ModelMessage | undefined): ModelMessage[] | undefined => {
    const build = (chars: number) =>
      withResumptionGuard(
        withCheckpoint(
          chars < MIN_CLIP_CHARS
            ? sliceUtf16Safe(summary, chars)
            : clipMiddleUtf16Safe(summary, chars),
          allRetainedSkills,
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
    limit -
    config.estimate(withResumptionGuard(withCheckpoint("", allRetainedSkills), undefined, limit));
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

interface ActivatedSkillRecord {
  readonly call: ToolCallPart;
  readonly identity: string;
  readonly result: ToolResultPart;
}

function readSkillLoadIdentity(part: unknown): string | undefined {
  if (!isObject(part) || part.type !== "tool-result") return undefined;
  const load = (part as { readonly skillLoad?: unknown }).skillLoad;
  if (
    !isObject(load) ||
    typeof load.identity !== "string" ||
    typeof load.revision !== "string" ||
    typeof load.scope !== "string"
  ) {
    return undefined;
  }
  return load.identity;
}

export function isSkillLoadResultPart(part: unknown): boolean {
  return readSkillLoadIdentity(part) !== undefined;
}

function collectActivatedSkills(messages: readonly ModelMessage[]): {
  readonly latest: readonly ActivatedSkillRecord[];
  readonly supersededCallIds: ReadonlySet<string>;
} {
  const callsById = new Map<string, ToolCallPart>();
  const latestByIdentity = new Map<string, ActivatedSkillRecord>();
  const supersededCallIds = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "tool-call") {
          callsById.set(part.toolCallId, part);
        }
      }
      continue;
    }
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      const identity = readSkillLoadIdentity(part);
      if (identity === undefined) continue;
      const result = part as ToolResultPart;
      const call = callsById.get(result.toolCallId);
      if (call === undefined) continue;
      const previous = latestByIdentity.get(identity);
      if (previous !== undefined) {
        supersededCallIds.add(previous.call.toolCallId);
        latestByIdentity.delete(identity);
      }
      latestByIdentity.set(identity, { call, identity, result });
    }
  }
  return { latest: [...latestByIdentity.values()], supersededCallIds };
}

function stripSupersededSkillLoads(
  messages: readonly ModelMessage[],
  supersededCallIds: ReadonlySet<string>,
): ModelMessage[] {
  if (supersededCallIds.size === 0) return [...messages];
  const callsInTail = new Set<string>();
  const resultsInTail = new Set<string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "tool-call" && supersededCallIds.has(part.toolCallId)) {
        callsInTail.add(part.toolCallId);
      } else if (part.type === "tool-result" && supersededCallIds.has(part.toolCallId)) {
        resultsInTail.add(part.toolCallId);
      }
    }
  }
  const removable = new Set([...callsInTail].filter((id) => resultsInTail.has(id)));
  if (removable.size === 0) return [...messages];
  return messages.flatMap((message): ModelMessage[] => {
    if (!Array.isArray(message.content)) return [message];
    if (message.role !== "assistant" && message.role !== "tool") return [message];
    const kept = message.content.filter(
      (part) =>
        !(
          (part.type === "tool-call" || part.type === "tool-result") &&
          removable.has(part.toolCallId)
        ),
    );
    if (kept.length === message.content.length) return [message];
    return kept.length === 0 ? [] : [{ ...message, content: kept } as ModelMessage];
  });
}

function retainedSkillMessagesFor(
  latest: readonly ActivatedSkillRecord[],
  tail: readonly ModelMessage[],
): ModelMessage[] {
  if (latest.length === 0) return [];
  const presentCallIds = new Set<string>();
  for (const message of tail) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (readSkillLoadIdentity(part) !== undefined) {
        presentCallIds.add((part as ToolResultPart).toolCallId);
      }
    }
  }
  const missing = latest.filter((record) => !presentCallIds.has(record.call.toolCallId));
  if (missing.length === 0) return [];
  return [
    { content: missing.map((record) => record.call), role: "assistant" },
    { content: missing.map((record) => record.result), role: "tool" },
  ];
}
