import { createHash } from "node:crypto";

import type { ChannelEventContext } from "#definitions/authoring/channel.js";
import { createLogger, logError } from "#context/logging.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import { slackThreadTsParam } from "#channels/slack/code-channel.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH, truncateMessageText } from "#channels/slack/limits.js";
import type { SlackCardMessage } from "#channels/slack/renderers.js";
import { slackRetryAfterMs } from "#channels/slack/transport.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";

const log = createLogger("slack.stream");

/** How Slack native streams render task cards relative to streamed text. */
export type SlackTaskDisplayMode = "plan" | "timeline";

/**
 * Option enabling Slack native streaming (`chat.startStream`, `chat.appendStream`,
 * `chat.stopStream`) for task cards and reply text on `slackChannel()`.
 *
 * Pass `true` to enable with the default `"plan"` display mode, or pass an
 * object to customize `taskDisplayMode` (`"plan"` or `"timeline"`) and whether
 * raw reply text deltas stream speculatively (`text`). By default, `text` is
 * `true` when no custom renderer handles `content.completed` and `false`
 * otherwise so reply renderers can redact, rewrite, or replace replies before
 * Slack shows them.
 */
export type SlackStreamingOption =
  | boolean
  | {
      readonly taskDisplayMode?: SlackTaskDisplayMode;
      readonly text?: boolean;
    };

export interface ResolvedSlackStreaming {
  readonly enabled: boolean;
  readonly streamText: boolean;
  readonly taskDisplayMode: SlackTaskDisplayMode;
}

export function resolveSlackStreaming(
  option: SlackStreamingOption | undefined,
  options?: { readonly hasReplyOverride?: boolean },
): ResolvedSlackStreaming {
  if (option === undefined || option === false) {
    return { enabled: false, streamText: false, taskDisplayMode: "plan" };
  }
  const hasReplyOverride = options?.hasReplyOverride === true;
  if (option === true) {
    return { enabled: true, streamText: !hasReplyOverride, taskDisplayMode: "plan" };
  }
  return {
    enabled: true,
    streamText: option.text ?? !hasReplyOverride,
    taskDisplayMode: option.taskDisplayMode ?? "plan",
  };
}

export const STREAM_FLUSH_INTERVAL_MS = 400;
export const STREAM_MAX_LIFETIME_MS = 9 * 60 * 1000;
export const STREAM_MAX_MARKDOWN_CHARS = 11_500;
const STREAM_MAX_TASKS = 50;
const STREAM_MAX_BLOCKS_PER_CHUNK = 50;

interface SlackStreamUrlSource {
  readonly text: string;
  readonly type: "url";
  readonly url: string;
}

type SlackStreamTaskStatus = "pending" | "in_progress" | "complete" | "error";

type SlackStreamChunk =
  | { readonly text: string; readonly type: "markdown_text" }
  | { readonly title: string; readonly type: "plan_update" }
  | {
      readonly details?: string;
      readonly hide_title?: boolean;
      readonly id: string;
      readonly output?: string;
      readonly sources?: readonly SlackStreamUrlSource[];
      readonly status: SlackStreamTaskStatus;
      readonly title: string;
      readonly type: "task_update";
    }
  | { readonly blocks: readonly BlockKitBlock[]; readonly type: "blocks" };

/** @internal */
export interface SlackStreamedTaskSnapshot {
  readonly detailsSent?: true;
  readonly fingerprint: string;
  readonly status?: SlackStreamTaskStatus;
}

/** @internal */
export interface SlackOpenStreamState {
  readonly cardSince?: number;
  readonly channelId: string;
  readonly displayMode: SlackTaskDisplayMode;
  readonly extraBlocksFingerprint?: string;
  readonly hasTasks: boolean;
  readonly hasText: boolean;
  readonly kind: "open";
  readonly partId?: string;
  readonly partSentChars?: number;
  readonly partSentSha256?: string;
  readonly planTitle?: string;
  readonly sentChars: number;
  readonly startedAtMs: number;
  readonly tasks?: Readonly<Record<string, SlackStreamedTaskSnapshot>>;
  readonly ts: string;
  readonly turnId: string;
}

/** @internal */
export type SlackActiveStreamState =
  | SlackOpenStreamState
  | {
      readonly channelId?: string;
      readonly fallbackTs?: string;
      readonly kind: "fallback";
      readonly turnId: string;
    }
  | {
      readonly kind: "stopped_by_user";
      readonly turnId: string;
    };

interface SlackStreamRuntime {
  closed: boolean;
  readonly closedTurns: Set<string>;
  currentPartId: string | undefined;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  needsSeparator: boolean;
  partSentText: string;
  pendingText: string;
  queue: Promise<void>;
  waitUntil: ((task: Promise<unknown>) => void) | undefined;
}

const runtimes = new WeakMap<SlackChannelState, SlackStreamRuntime>();

function runtimeFor(state: SlackChannelState): SlackStreamRuntime {
  let runtime = runtimes.get(state);
  if (runtime === undefined) {
    runtime = {
      closed: false,
      closedTurns: new Set(),
      currentPartId: undefined,
      flushTimer: undefined,
      lifetimeTimer: undefined,
      needsSeparator: false,
      partSentText: "",
      pendingText: "",
      queue: Promise.resolve(),
      waitUntil: undefined,
    };
    runtimes.set(state, runtime);
  }
  return runtime;
}

function clearFlushTimer(runtime: SlackStreamRuntime): void {
  if (runtime.flushTimer !== undefined) {
    clearTimeout(runtime.flushTimer);
    runtime.flushTimer = undefined;
  }
}

function clearTimers(runtime: SlackStreamRuntime): void {
  clearFlushTimer(runtime);
  if (runtime.lifetimeTimer !== undefined) {
    clearTimeout(runtime.lifetimeTimer);
    runtime.lifetimeTimer = undefined;
  }
}

function resetRuntimePart(runtime: SlackStreamRuntime): void {
  runtime.currentPartId = undefined;
  runtime.needsSeparator = false;
  runtime.partSentText = "";
  runtime.pendingText = "";
}

export function stopSlackStream(state: SlackChannelState): void {
  const runtime = runtimes.get(state);
  if (runtime === undefined) return;
  runtime.closed = true;
  clearTimers(runtime);
  resetRuntimePart(runtime);
}

export function resetSlackStreamRuntime(state: SlackChannelState, turnId?: string): void {
  const runtime = runtimes.get(state);
  if (runtime !== undefined) {
    clearTimers(runtime);
    resetRuntimePart(runtime);
  }
  if (turnId !== undefined && state.activeStream != null && state.activeStream.turnId !== turnId) {
    state.activeStream = null;
  }
}

function enqueue<T>(state: SlackChannelState, work: () => Promise<T>): Promise<T> {
  const runtime = runtimeFor(state);
  const next = runtime.queue.then(work, work);
  runtime.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function openStreamFor(state: SlackChannelState, turnId: string): SlackOpenStreamState | undefined {
  const active = state.activeStream;
  return active?.kind === "open" && active.turnId === turnId ? active : undefined;
}

function streamTarget(channel: SlackEventContext):
  | {
      readonly channelId: string;
      readonly recipientTeamId?: string;
      readonly recipientUserId?: string;
      readonly threadTs?: string;
    }
  | undefined {
  const { channelId, codeChannel, spaceType, teamId, triggeringUserId } = channel.state;
  if (!channelId) return undefined;
  const rawThreadTs = (codeChannel ? channel.state.replyThreadTs : channel.state.threadTs) ?? "";
  const threadTs = slackThreadTsParam(rawThreadTs);
  if (!codeChannel && threadTs === undefined) return undefined;
  const isDirectMessage = spaceType === "direct" || channelId.startsWith("D");
  if (!isDirectMessage && (!triggeringUserId || !teamId)) return undefined;
  return {
    channelId,
    ...(threadTs !== undefined && { threadTs }),
    ...(!isDirectMessage && {
      recipientTeamId: teamId!,
      recipientUserId: triggeringUserId!,
    }),
  };
}

function recordStreamSessionStatus(
  state: SlackChannelState,
  status: "processing" | "suspended" | "cleared",
): void {
  if (state.agentSessionStatus?.status === "unsupported") return;
  state.agentSessionStatus = { atMs: Date.now(), status };
}

function fallbackState(open: SlackOpenStreamState): SlackActiveStreamState {
  const reusable = !open.hasTasks && open.hasText;
  return {
    ...(reusable && { channelId: open.channelId, fallbackTs: open.ts }),
    kind: "fallback",
    turnId: open.turnId,
  };
}

function armLifetimeTimer(
  channel: SlackEventContext,
  turnId: string,
  streamTs: string,
  delayMs: number = STREAM_MAX_LIFETIME_MS,
): void {
  const runtime = runtimeFor(channel.state);
  if (runtime.lifetimeTimer !== undefined) clearTimeout(runtime.lifetimeTimer);
  if (runtime.closed) return;
  const timer = setTimeout(
    () => {
      if (runtime.lifetimeTimer === timer) runtime.lifetimeTimer = undefined;
      if (runtime.closed) return;
      const task = enqueue(channel.state, async () => {
        const open = openStreamFor(channel.state, turnId);
        if (open === undefined || open.ts !== streamTs) return;
        await closeOpenStream(channel, open, { sessionStatus: "processing" }, () =>
          fallbackState(open),
        );
      });
      runtime.waitUntil?.(task);
    },
    Math.max(0, delayMs),
  );
  timer.unref?.();
  runtime.lifetimeTimer = timer;
}

export function ensureStreamLifetimeTimer(
  channel: SlackEventContext,
  waitUntil?: (task: Promise<unknown>) => void,
): void {
  const active = channel.state.activeStream;
  if (active?.kind !== "open") return;
  const runtime = runtimeFor(channel.state);
  if (waitUntil !== undefined) runtime.waitUntil = waitUntil;
  if (runtime.closed || runtime.lifetimeTimer !== undefined) return;
  const remainingMs = Math.max(0, STREAM_MAX_LIFETIME_MS - (Date.now() - active.startedAtMs));
  armLifetimeTimer(channel, active.turnId, active.ts, remainingMs);
}

interface StreamApiCallResult {
  readonly error?: string;
  readonly ok: boolean;
  readonly ts?: string;
}

async function requestStreamApi(
  channel: SlackEventContext,
  method: "chat.startStream" | "chat.appendStream" | "chat.stopStream",
  body: Record<string, unknown>,
): Promise<StreamApiCallResult> {
  try {
    const response = await channel.slack.request(method, body);
    if (response.ok === true) {
      return {
        ok: true,
        ...(typeof response.ts === "string" && response.ts !== "" && { ts: response.ts }),
      };
    }
    return {
      error: typeof response.error === "string" ? response.error : "unknown_error",
      ok: false,
    };
  } catch (error) {
    const rateLimited = slackRetryAfterMs(error) !== undefined;
    logError(log, `${method} threw`, error, { channelId: channel.state.channelId });
    return { error: rateLimited ? "ratelimited" : "request_failed", ok: false };
  }
}

function markStoppedByUser(state: SlackChannelState, turnId: string): void {
  state.activeStream = { kind: "stopped_by_user", turnId };
  const prev = state.taskCards?.[turnId];
  state.taskCards = {
    ...state.taskCards,
    [turnId]: { ...prev, stoppedByUser: true },
  };
}

interface StopStreamOptions {
  readonly blocks?: readonly unknown[];
  readonly chunks?: readonly SlackStreamChunk[];
  readonly sessionStatus: "active" | "processing" | "suspended";
}

async function stopOpenStream(
  channel: SlackEventContext,
  open: SlackOpenStreamState,
  options: StopStreamOptions,
): Promise<"ok" | "stopped_by_user" | "failed"> {
  const runtime = runtimes.get(channel.state);
  if (runtime?.lifetimeTimer !== undefined) {
    clearTimeout(runtime.lifetimeTimer);
    runtime.lifetimeTimer = undefined;
  }
  const unsupportedSession = channel.state.agentSessionStatus?.status === "unsupported";
  const hasPayload =
    (options.chunks !== undefined && options.chunks.length > 0) || options.blocks !== undefined;
  const baseBody: Record<string, unknown> = {
    channel: open.channelId,
    ts: open.ts,
    ...(!unsupportedSession && { session_status: options.sessionStatus }),
  };
  const body: Record<string, unknown> = {
    ...baseBody,
    ...(options.chunks !== undefined && options.chunks.length > 0 && { chunks: options.chunks }),
    ...(options.blocks !== undefined && { blocks: options.blocks }),
  };
  const result = await requestStreamApi(channel, "chat.stopStream", body);
  if (result.ok) {
    recordStreamSessionStatus(
      channel.state,
      options.sessionStatus === "active" ? "cleared" : options.sessionStatus,
    );
    return "ok";
  }
  if (result.error === "stopped_by_user") {
    markStoppedByUser(channel.state, open.turnId);
    return "stopped_by_user";
  }
  if (
    hasPayload &&
    result.error !== "message_not_in_streaming_state" &&
    result.error !== "message_not_found"
  ) {
    const bare = await requestStreamApi(channel, "chat.stopStream", baseBody);
    if (bare.error === "stopped_by_user") {
      markStoppedByUser(channel.state, open.turnId);
      return "stopped_by_user";
    }
    if (bare.ok) {
      recordStreamSessionStatus(
        channel.state,
        options.sessionStatus === "active" ? "cleared" : options.sessionStatus,
      );
    }
  }
  log.warn("chat.stopStream returned not-ok", {
    channelId: open.channelId,
    error: result.error,
    ts: open.ts,
  });
  return "failed";
}

async function closeOpenStream(
  channel: SlackEventContext,
  open: SlackOpenStreamState,
  options: StopStreamOptions,
  nextState: (stopped: "ok" | "failed") => SlackActiveStreamState | null = () => null,
): Promise<"ok" | "stopped_by_user" | "failed"> {
  const runtime = runtimeFor(channel.state);
  clearFlushTimer(runtime);
  const stopped = await stopOpenStream(channel, open, options);
  if (stopped !== "stopped_by_user") {
    channel.state.activeStream = nextState(stopped);
  }
  resetRuntimePart(runtime);
  return stopped;
}

interface AppendMeta {
  readonly cardSince?: number;
  readonly clearPart?: boolean;
  readonly extraBlocksFingerprint?: string;
  readonly hasTasks?: boolean;
  readonly partId?: string;
  readonly partSentChars?: number;
  readonly partSentSha256?: string;
  readonly planTitle?: string;
  readonly tasks?: Readonly<Record<string, SlackStreamedTaskSnapshot>>;
  readonly textChars?: number;
}

function applyAppendMeta(base: SlackOpenStreamState, meta: AppendMeta): SlackOpenStreamState {
  const addedChars = meta.textChars ?? 0;
  const { partId: _p, partSentChars: _c, partSentSha256: _s, ...withoutPart } = base;
  const carrier = meta.clearPart === true ? withoutPart : base;
  return {
    ...carrier,
    ...(meta.cardSince !== undefined && { cardSince: meta.cardSince }),
    ...(meta.extraBlocksFingerprint !== undefined && {
      extraBlocksFingerprint: meta.extraBlocksFingerprint,
    }),
    hasTasks: base.hasTasks || meta.hasTasks === true,
    hasText: base.hasText || addedChars > 0,
    ...(meta.clearPart !== true && meta.partId !== undefined && { partId: meta.partId }),
    ...(meta.clearPart !== true &&
      meta.partSentChars !== undefined && { partSentChars: meta.partSentChars }),
    ...(meta.clearPart !== true &&
      meta.partSentSha256 !== undefined && { partSentSha256: meta.partSentSha256 }),
    ...(meta.planTitle !== undefined && { planTitle: meta.planTitle }),
    sentChars: base.sentChars + addedChars,
    ...(meta.tasks !== undefined && { tasks: meta.tasks }),
  };
}

async function openOrAppendChunks(
  channel: SlackEventContext,
  turnId: string,
  displayMode: SlackTaskDisplayMode,
  chunks: readonly SlackStreamChunk[],
  meta: AppendMeta,
): Promise<"ok" | "fallback" | "stopped_by_user"> {
  const runtime = runtimeFor(channel.state);
  if (runtime.closedTurns.has(turnId)) return "stopped_by_user";
  const active = channel.state.activeStream;
  if (active != null && active.turnId === turnId) {
    if (active.kind === "stopped_by_user") return "stopped_by_user";
    if (active.kind === "fallback") return "fallback";
  }
  if (active?.kind === "open" && active.turnId !== turnId) return "fallback";

  const now = Date.now();
  const addedChars = meta.textChars ?? 0;
  const open = openStreamFor(channel.state, turnId);

  if (open !== undefined) {
    ensureStreamLifetimeTimer(channel);
    const expired = now - open.startedAtMs >= STREAM_MAX_LIFETIME_MS;
    const overflow = addedChars > 0 && open.sentChars + addedChars > STREAM_MAX_MARKDOWN_CHARS;
    if (expired || overflow) {
      const stopped = await closeOpenStream(channel, open, { sessionStatus: "processing" }, () =>
        fallbackState(open),
      );
      return stopped === "stopped_by_user" ? "stopped_by_user" : "fallback";
    }
    if (chunks.length === 0) return "ok";
    const result = await requestStreamApi(channel, "chat.appendStream", {
      channel: open.channelId,
      chunks,
      ts: open.ts,
    });
    if (result.ok) {
      channel.state.activeStream = applyAppendMeta(open, meta);
      return "ok";
    }
    if (result.error === "stopped_by_user") {
      clearTimers(runtime);
      markStoppedByUser(channel.state, turnId);
      resetRuntimePart(runtime);
      return "stopped_by_user";
    }
    if (result.error !== "message_not_in_streaming_state" && result.error !== "message_not_found") {
      const stopped = await closeOpenStream(channel, open, { sessionStatus: "processing" }, () =>
        fallbackState(open),
      );
      if (stopped === "stopped_by_user") return "stopped_by_user";
    } else {
      clearTimers(runtime);
      channel.state.activeStream = fallbackState(open);
      resetRuntimePart(runtime);
    }
    log.warn("chat.appendStream failed; falling back to standard messages", {
      channelId: open.channelId,
      error: result.error,
    });
    return "fallback";
  }

  if (chunks.length === 0) return "ok";
  const target = streamTarget(channel);
  if (target === undefined || addedChars > STREAM_MAX_MARKDOWN_CHARS) {
    channel.state.activeStream = { kind: "fallback", turnId };
    return "fallback";
  }

  const startBody: Record<string, unknown> = {
    channel: target.channelId,
    chunks,
    task_display_mode: displayMode,
    ...(target.threadTs !== undefined && { thread_ts: target.threadTs }),
    ...(target.recipientUserId !== undefined && { recipient_user_id: target.recipientUserId }),
    ...(target.recipientTeamId !== undefined && { recipient_team_id: target.recipientTeamId }),
  };
  const result = await requestStreamApi(channel, "chat.startStream", startBody);
  if (!result.ok || result.ts === undefined) {
    if (result.error === "stopped_by_user") {
      clearTimers(runtime);
      markStoppedByUser(channel.state, turnId);
      resetRuntimePart(runtime);
      return "stopped_by_user";
    }
    log.warn("chat.startStream failed; falling back to standard messages", {
      channelId: target.channelId,
      error: result.error,
    });
    channel.state.activeStream = { kind: "fallback", turnId };
    return "fallback";
  }

  channel.state.postedInThread = true;
  recordStreamSessionStatus(channel.state, "processing");
  channel.state.activeStream = applyAppendMeta(
    {
      channelId: target.channelId,
      displayMode,
      hasTasks: false,
      hasText: false,
      kind: "open",
      sentChars: 0,
      startedAtMs: now,
      ts: result.ts,
      turnId,
    },
    meta,
  );
  armLifetimeTimer(channel, turnId, result.ts);
  return "ok";
}

interface ProjectedTaskCard {
  readonly chunks: readonly SlackStreamChunk[];
  readonly extraBlocksFingerprint?: string;
  readonly hasTasks: boolean;
  readonly planTitle?: string;
  readonly streamable: boolean;
  readonly tasks?: Readonly<Record<string, SlackStreamedTaskSnapshot>>;
}

function projectTaskCardToStream(
  card: SlackCardMessage,
  current: SlackOpenStreamState | undefined,
  displayMode: SlackTaskDisplayMode,
): ProjectedTaskCard {
  const chunks: SlackStreamChunk[] = [];
  let planTitle: string | undefined;
  const rawTasks: Record<string, unknown>[] = [];
  const extraBlocks: BlockKitBlock[] = [];

  for (const block of card.blocks) {
    if (block.type === "plan" && Array.isArray(block.tasks)) {
      if (typeof block.title === "string" && block.title.length > 0) planTitle = block.title;
      for (const task of block.tasks) {
        if (task !== null && typeof task === "object") {
          rawTasks.push(task as Record<string, unknown>);
        }
      }
      continue;
    }
    if (block.type === "task_card") {
      rawTasks.push(block);
      continue;
    }
    extraBlocks.push(block);
  }

  if (rawTasks.length === 0 && current?.hasTasks !== true) {
    return { chunks: [], hasTasks: false, streamable: false };
  }

  const prevTasks = current?.tasks ?? {};
  const knownIds = new Set(Object.keys(prevTasks));
  for (const task of rawTasks) {
    const id = typeof task.task_id === "string" ? task.task_id : undefined;
    if (id !== undefined) knownIds.add(id);
  }
  if (knownIds.size > STREAM_MAX_TASKS) {
    return { chunks: [], hasTasks: true, streamable: false };
  }

  if (displayMode === "plan" && planTitle !== undefined && planTitle !== current?.planTitle) {
    chunks.push({ title: planTitle, type: "plan_update" });
  }

  const nextTasks: Record<string, SlackStreamedTaskSnapshot> = { ...prevTasks };
  for (const task of rawTasks) {
    const id = typeof task.task_id === "string" && task.task_id !== "" ? task.task_id : undefined;
    const title = typeof task.title === "string" ? task.title : "";
    const status = toStreamTaskStatus(task.status);
    if (id === undefined || status === undefined) continue;
    const detailsText = extractTaskText(task.details);
    const outputText = extractTaskText(task.output);
    const sources = readTaskSources(task.sources);
    const hideTitle = typeof task.hide_title === "boolean" && task.hide_title ? true : undefined;
    const fingerprint = sha256({
      details: detailsText,
      hideTitle,
      output: outputText,
      sources,
      status,
      title,
    });
    const prev = prevTasks[id];
    if (prev?.fingerprint === fingerprint) continue;

    const includeDetails = detailsText !== undefined && prev?.detailsSent !== true;
    const detailsSent = prev?.detailsSent === true || includeDetails;
    chunks.push({
      id,
      status,
      title,
      type: "task_update",
      ...(includeDetails && { details: detailsText }),
      ...(outputText !== undefined && { output: outputText }),
      ...(sources !== undefined && { sources }),
      ...(hideTitle === true && { hide_title: true }),
    });
    nextTasks[id] = {
      fingerprint,
      status,
      ...(detailsSent && { detailsSent: true }),
    };
  }

  let extraBlocksFingerprint = current?.extraBlocksFingerprint;
  if (extraBlocks.length > 0) {
    const limited = extraBlocks.slice(0, STREAM_MAX_BLOCKS_PER_CHUNK);
    const fp = sha256(limited);
    if (fp !== extraBlocksFingerprint) {
      chunks.push({ blocks: limited, type: "blocks" });
      extraBlocksFingerprint = fp;
    }
  }

  return {
    chunks,
    extraBlocksFingerprint,
    hasTasks: rawTasks.length > 0 || current?.hasTasks === true,
    planTitle: planTitle ?? current?.planTitle,
    streamable: true,
    tasks: nextTasks,
  };
}

function sha256(value: unknown): string {
  const input = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(input).digest("base64url");
}

function toStreamTaskStatus(value: unknown): SlackStreamTaskStatus | undefined {
  if (value === "pending" || value === "in_progress" || value === "complete" || value === "error") {
    return value;
  }
  return undefined;
}

function extractTaskText(value: unknown): string | undefined {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.type === "rich_text" && Array.isArray(record.elements)) {
    const parts: string[] = [];
    for (const section of record.elements) {
      if (section === null || typeof section !== "object") continue;
      const elements = (section as { readonly elements?: unknown }).elements;
      if (!Array.isArray(elements)) continue;
      for (const leaf of elements) {
        if (leaf === null || typeof leaf !== "object") continue;
        const text = (leaf as { readonly text?: unknown }).text;
        if (typeof text === "string") parts.push(text);
      }
    }
    const joined = parts.join("");
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

function readTaskSources(value: unknown): readonly SlackStreamUrlSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources: SlackStreamUrlSource[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (
      record.type === "url" &&
      typeof record.url === "string" &&
      record.url.length > 0 &&
      typeof record.text === "string" &&
      record.text.length > 0
    ) {
      sources.push({ text: record.text, type: "url", url: record.url });
    }
  }
  return sources.length > 0 ? sources : undefined;
}

export async function writeTaskCardToStream(
  channel: SlackEventContext,
  turnId: string,
  card: SlackCardMessage,
  streaming: ResolvedSlackStreaming,
  options: {
    readonly cardSince: number;
    readonly closeCard: boolean;
    readonly turnSettled: boolean;
    readonly waitUntil?: (task: Promise<unknown>) => void;
  },
): Promise<"handled" | "fallback"> {
  if (!streaming.enabled) return "fallback";
  return await enqueue(channel.state, async () => {
    const runtime = runtimeFor(channel.state);
    if (options.waitUntil !== undefined) runtime.waitUntil = options.waitUntil;
    if (runtime.closedTurns.has(turnId)) return "handled";
    const active = channel.state.activeStream;
    if (active?.turnId === turnId) {
      if (active.kind === "fallback") return "fallback";
      if (active.kind === "stopped_by_user") return "handled";
    }

    let open = openStreamFor(channel.state, turnId);
    if (open !== undefined) ensureStreamLifetimeTimer(channel, options.waitUntil);
    if (
      open !== undefined &&
      open.cardSince !== undefined &&
      open.cardSince !== options.cardSince
    ) {
      const stopped = await closeOpenStream(channel, open, { sessionStatus: "processing" });
      if (stopped === "stopped_by_user") return "handled";
      open = undefined;
    }

    const projected = projectTaskCardToStream(card, open, streaming.taskDisplayMode);
    if (!projected.streamable) {
      if (open !== undefined && open.hasTasks) {
        const stopped = await closeOpenStream(channel, open, { sessionStatus: "processing" }, () =>
          fallbackState(open),
        );
        if (stopped === "stopped_by_user") return "handled";
      }
      return "fallback";
    }

    if (options.closeCard && open !== undefined) {
      const sessionStatus = options.turnSettled ? "active" : "processing";
      const stopped = await closeOpenStream(
        channel,
        open,
        { chunks: projected.chunks, sessionStatus },
        (outcome) => (outcome === "ok" ? null : fallbackState(open)),
      );
      return stopped === "failed" ? "fallback" : "handled";
    }

    if (projected.chunks.length === 0) return "handled";

    const result = await openOrAppendChunks(
      channel,
      turnId,
      streaming.taskDisplayMode,
      projected.chunks,
      {
        cardSince: options.cardSince,
        extraBlocksFingerprint: projected.extraBlocksFingerprint,
        hasTasks: projected.hasTasks,
        planTitle: projected.planTitle,
        tasks: projected.tasks,
      },
    );
    if (result === "ok" && options.closeCard) {
      const opened = openStreamFor(channel.state, turnId);
      if (opened !== undefined) {
        await closeOpenStream(channel, opened, {
          sessionStatus: options.turnSettled ? "active" : "processing",
        });
      }
    }
    return result === "fallback" ? "fallback" : "handled";
  });
}

export type SlackStreamWithdrawResult =
  | { readonly kind: "kept" | "none" }
  | { readonly kind: "delete"; readonly ts: string };

export async function withdrawTaskCardStream(
  channel: SlackEventContext,
  turnId: string,
  cardSince: number,
  options?: { readonly turnSettled?: boolean },
): Promise<SlackStreamWithdrawResult> {
  return await enqueue(channel.state, async () => {
    const open = openStreamFor(channel.state, turnId);
    if (open === undefined || !open.hasTasks || open.cardSince !== cardSince) {
      return { kind: "none" };
    }
    if (open.hasText && options?.turnSettled !== true) {
      return { kind: "kept" };
    }
    const sessionStatus = options?.turnSettled === true ? "active" : "processing";
    await closeOpenStream(channel, open, { sessionStatus });
    return open.hasText ? { kind: "kept" } : { kind: "delete", ts: open.ts };
  });
}

async function appendStreamText(
  channel: SlackEventContext,
  runtime: SlackStreamRuntime,
  input: {
    readonly chunk: string;
    readonly clearPart?: boolean;
    readonly displayMode: SlackTaskDisplayMode;
    readonly partId: string | undefined;
    readonly turnId: string;
  },
): Promise<void> {
  const { chunk, clearPart, displayMode, partId, turnId } = input;
  const text = `${runtime.needsSeparator ? "\n\n" : ""}${chunk}`;
  const nextSentText = runtime.partSentText + chunk;
  const result = await openOrAppendChunks(
    channel,
    turnId,
    displayMode,
    [{ text, type: "markdown_text" }],
    {
      ...(clearPart === true && { clearPart: true }),
      ...(clearPart !== true &&
        partId !== undefined && {
          partId,
          partSentChars: nextSentText.length,
          partSentSha256: sha256(nextSentText),
        }),
      textChars: text.length,
    },
  );
  if (result === "ok") {
    if (runtime.currentPartId === partId) {
      runtime.partSentText = nextSentText;
      runtime.needsSeparator = false;
    } else if (runtime.currentPartId !== undefined) {
      runtime.needsSeparator = true;
    }
  }
}

async function flushBufferedText(
  channel: SlackEventContext,
  turnId: string,
  displayMode: SlackTaskDisplayMode,
): Promise<void> {
  await enqueue(channel.state, async () => {
    const runtime = runtimeFor(channel.state);
    if (runtime.pendingText.length === 0 || runtime.closedTurns.has(turnId)) return;
    if (channel.state.quietStatus === true) return;
    const chunk = runtime.pendingText;
    const partId = runtime.currentPartId;
    runtime.pendingText = "";
    await appendStreamText(channel, runtime, { chunk, displayMode, partId, turnId });
  });
}

export function bufferStreamTextDelta(
  ctx: ChannelEventContext<SlackEventContext>,
  input: {
    readonly delta: string;
    readonly partId: string;
    readonly streaming: ResolvedSlackStreaming;
    readonly turnId: string;
  },
): void {
  const { delta, partId, streaming, turnId } = input;
  if (!streaming.enabled || !streaming.streamText || delta.length === 0) return;
  const { channel } = ctx;
  if (ctx.session.schedule !== undefined || channel.state.quietStatus === true) return;
  const active = channel.state.activeStream;
  if (active != null && active.turnId === turnId && active.kind !== "open") return;
  if (active?.kind === "open" && active.turnId !== turnId) return;
  const runtime = runtimeFor(channel.state);
  if (runtime.closed || runtime.closedTurns.has(turnId)) return;
  if (active?.kind === "open" && active.turnId === turnId) {
    ensureStreamLifetimeTimer(channel, ctx.waitUntil);
    if (
      active.partId === partId &&
      (active.partSentChars ?? 0) > 0 &&
      runtime.partSentText.length === 0
    ) {
      return;
    }
  }
  if (runtime.currentPartId !== partId) {
    runtime.currentPartId = partId;
    runtime.partSentText = "";
    runtime.pendingText = "";
    runtime.needsSeparator = active?.kind === "open" && active.turnId === turnId && active.hasText;
  }
  runtime.pendingText += delta;
  runtime.waitUntil = ctx.waitUntil;
  if (runtime.flushTimer !== undefined) return;
  const timer = setTimeout(() => {
    if (runtime.flushTimer === timer) runtime.flushTimer = undefined;
    if (runtime.closed || runtime.pendingText.length === 0) return;
    const task = flushBufferedText(channel, turnId, streaming.taskDisplayMode);
    runtime.waitUntil?.(task);
  }, STREAM_FLUSH_INTERVAL_MS);
  timer.unref?.();
  runtime.flushTimer = timer;
}

export async function flushStreamNarrationPart(
  channel: SlackEventContext,
  input: {
    readonly partId: string;
    readonly streaming: ResolvedSlackStreaming;
    readonly text: string;
    readonly turnId: string;
  },
): Promise<void> {
  if (!input.streaming.enabled || !input.streaming.streamText) return;
  const runtime = runtimeFor(channel.state);
  if (runtime.currentPartId !== input.partId) return;
  clearFlushTimer(runtime);
  await enqueue(channel.state, async () => {
    if (runtime.currentPartId !== input.partId) return;
    if (runtime.partSentText.length === 0) {
      runtime.pendingText = "";
      runtime.needsSeparator = false;
      return;
    }
    const remainder = input.text.startsWith(runtime.partSentText)
      ? input.text.slice(runtime.partSentText.length)
      : runtime.pendingText;
    runtime.pendingText = "";
    if (remainder.length > 0) {
      await appendStreamText(channel, runtime, {
        chunk: remainder,
        clearPart: true,
        displayMode: input.streaming.taskDisplayMode,
        partId: input.partId,
        turnId: input.turnId,
      });
    } else {
      const open = openStreamFor(channel.state, input.turnId);
      if (open !== undefined && open.partId === input.partId) {
        channel.state.activeStream = applyAppendMeta(open, { clearPart: true });
      }
    }
    if (runtime.currentPartId === input.partId) {
      runtime.currentPartId = undefined;
      runtime.partSentText = "";
      runtime.needsSeparator = true;
    }
  });
}

async function replaceStoppedStreamText(
  channel: SlackEventContext,
  channelId: string,
  ts: string,
  text: string,
): Promise<boolean> {
  if (text.length > SLACK_MARKDOWN_TEXT_MAX_LENGTH) return false;
  try {
    const response = await channel.slack.request("chat.update", {
      blocks: [{ text, type: "markdown" }],
      channel: channelId,
      text: truncateMessageText(text),
      ts,
    });
    return response.ok === true;
  } catch (error) {
    logError(log, "chat.update fallback after stream error threw", error, { channelId, ts });
    return false;
  }
}

function acknowledgedPrefixLength(
  open: SlackOpenStreamState,
  runtime: SlackStreamRuntime,
  input: { readonly partId?: string; readonly text: string },
): { readonly matched: boolean; readonly sentChars: number } {
  if (
    runtime.partSentText.length > 0 &&
    (input.partId === undefined || runtime.currentPartId === input.partId)
  ) {
    return input.text.startsWith(runtime.partSentText)
      ? { matched: true, sentChars: runtime.partSentText.length }
      : { matched: false, sentChars: runtime.partSentText.length };
  }
  const canUsePersisted =
    open.partSentChars !== undefined &&
    open.partSentChars > 0 &&
    open.partSentSha256 !== undefined &&
    (input.partId !== undefined
      ? open.partId === input.partId
      : runtime.currentPartId === undefined || runtime.currentPartId === open.partId);
  if (canUsePersisted) {
    const matched =
      input.text.length >= open.partSentChars &&
      sha256(input.text.slice(0, open.partSentChars)) === open.partSentSha256;
    return { matched, sentChars: open.partSentChars };
  }
  return { matched: true, sentChars: 0 };
}

function markStreamedCardFinalized(
  state: SlackChannelState,
  turnId: string,
  since: number | undefined,
): void {
  if (since === undefined) return;
  const prev = state.taskCards?.[turnId];
  state.taskCards = {
    ...state.taskCards,
    [turnId]: {
      ...prev,
      finalizedInStream: true,
      since,
      streamed: true,
    },
  };
}

export async function finalizeStreamReply(
  channel: SlackEventContext,
  input: {
    readonly blocks?: readonly unknown[];
    readonly finalTaskCard?: SlackCardMessage | null;
    readonly partId?: string;
    readonly text: string;
    readonly turnId?: string;
  },
): Promise<boolean> {
  const runtime = runtimeFor(channel.state);
  clearFlushTimer(runtime);
  runtime.pendingText = "";
  return await enqueue(channel.state, async () => {
    const active = channel.state.activeStream;
    if (active == null || (input.turnId !== undefined && active.turnId !== input.turnId)) {
      resetRuntimePart(runtime);
      return false;
    }
    if (active.kind === "stopped_by_user") {
      resetRuntimePart(runtime);
      return true;
    }
    if (active.kind === "fallback") {
      const { channelId, fallbackTs, turnId } = active;
      channel.state.activeStream = { kind: "fallback", turnId };
      resetRuntimePart(runtime);
      return (
        fallbackTs !== undefined &&
        channelId !== undefined &&
        input.blocks === undefined &&
        (await replaceStoppedStreamText(channel, channelId, fallbackTs, input.text))
      );
    }

    const closedCardSince = active.hasTasks ? active.cardSince : undefined;
    const taskEntries = Object.values(active.tasks ?? {});
    const shouldFinalizeCard =
      active.hasTasks &&
      (input.finalTaskCard != null ||
        (taskEntries.length > 0 &&
          taskEntries.every((task) => task.status === "complete" || task.status === "error")));
    const taskChunks: SlackStreamChunk[] =
      input.finalTaskCard != null && active.hasTasks
        ? [...projectTaskCardToStream(input.finalTaskCard, active, active.displayMode).chunks]
        : [];

    const stopAndFinalize = async (
      stopOptions: StopStreamOptions,
    ): Promise<"ok" | "stopped_by_user" | "failed"> => {
      const stopped = await closeOpenStream(channel, active, stopOptions);
      if (stopped === "ok" && shouldFinalizeCard) {
        markStreamedCardFinalized(channel.state, active.turnId, closedCardSince);
      }
      return stopped;
    };

    if (input.blocks !== undefined) {
      if (!active.hasText) {
        const stopped = await stopAndFinalize({
          blocks: input.blocks,
          chunks: taskChunks,
          sessionStatus: "processing",
        });
        return stopped !== "failed";
      }
      const stopped = await stopAndFinalize({ chunks: taskChunks, sessionStatus: "processing" });
      return stopped === "stopped_by_user";
    }

    const prefix = acknowledgedPrefixLength(active, runtime, input);
    if (!prefix.matched) {
      const stopped = await stopAndFinalize({ chunks: taskChunks, sessionStatus: "processing" });
      if (stopped === "stopped_by_user") return true;
      if (!active.hasTasks) {
        return await replaceStoppedStreamText(channel, active.channelId, active.ts, input.text);
      }
      return false;
    }

    const remainder = input.text.slice(prefix.sentChars);
    const separator =
      remainder.length > 0 && prefix.sentChars === 0 && active.hasText ? "\n\n" : "";
    const finalChunkText = `${separator}${remainder}`;

    const expired = Date.now() - active.startedAtMs >= STREAM_MAX_LIFETIME_MS;
    const tooLong = active.sentChars + finalChunkText.length > SLACK_MARKDOWN_TEXT_MAX_LENGTH;
    if (expired || tooLong) {
      const stopped = await stopAndFinalize({ chunks: taskChunks, sessionStatus: "processing" });
      return stopped === "stopped_by_user";
    }

    const chunks: SlackStreamChunk[] = [
      ...taskChunks,
      ...(finalChunkText.length > 0
        ? [{ text: finalChunkText, type: "markdown_text" as const }]
        : []),
    ];
    const stopped = await stopAndFinalize({ chunks, sessionStatus: "processing" });
    return stopped !== "failed";
  });
}

export async function pauseSlackStream(
  channel: SlackEventContext,
  input: {
    readonly blockedCard?: SlackCardMessage | null;
    readonly turnId?: string;
  } = {},
): Promise<boolean> {
  const runtime = runtimeFor(channel.state);
  clearFlushTimer(runtime);
  runtime.pendingText = "";
  return await enqueue(channel.state, async () => {
    const active = channel.state.activeStream;
    const targetTurnId = input.turnId ?? active?.turnId;
    if (
      active?.kind === "stopped_by_user" &&
      (input.turnId === undefined || active.turnId === input.turnId)
    ) {
      resetRuntimePart(runtime);
      return false;
    }
    if (active?.kind === "open" && (input.turnId === undefined || active.turnId === input.turnId)) {
      const chunks =
        input.blockedCard != null && active.hasTasks
          ? [...projectTaskCardToStream(input.blockedCard, active, active.displayMode).chunks]
          : [];
      const stopped = await closeOpenStream(
        channel,
        active,
        { chunks, sessionStatus: "suspended" },
        () => ({ kind: "fallback", turnId: active.turnId }),
      );
      return stopped === "ok" && active.hasTasks;
    }
    if (targetTurnId !== undefined) {
      channel.state.activeStream = { kind: "fallback", turnId: targetTurnId };
    }
    resetRuntimePart(runtime);
    return false;
  });
}

export async function finishSlackStream(channel: SlackEventContext, turnId: string): Promise<void> {
  const runtime = runtimeFor(channel.state);
  const currentActive = channel.state.activeStream;
  if (currentActive == null || currentActive.turnId === turnId) {
    clearTimers(runtime);
    runtime.pendingText = "";
  }
  runtime.closedTurns.add(turnId);
  if (runtime.closedTurns.size > 40) {
    const oldest = runtime.closedTurns.values().next().value;
    if (oldest !== undefined) runtime.closedTurns.delete(oldest);
  }
  await enqueue(channel.state, async () => {
    const open = openStreamFor(channel.state, turnId);
    if (open !== undefined) {
      await closeOpenStream(channel, open, { sessionStatus: "active" });
      return;
    }
    if (channel.state.activeStream?.turnId === turnId) {
      channel.state.activeStream = null;
      resetRuntimePart(runtime);
    }
  });
}
