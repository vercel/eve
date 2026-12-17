import { createHash } from "node:crypto";

import type { ChannelEventContext } from "#definitions/authoring/channel.js";
import { createLogger, logError } from "#context/logging.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH, truncateMessageText } from "#channels/slack/limits.js";
import type { SlackCardMessage } from "#channels/slack/renderers.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";

const log = createLogger("slack.stream");

export const STREAM_FLUSH_INTERVAL_MS = 400;
export const STREAM_MAX_LIFETIME_MS = 9 * 60_000;
export const STREAM_MAX_MARKDOWN_CHARS = 11_500;
const STREAM_MAX_UNIQUE_TASKS = 50;
const STREAM_MAX_BLOCKS_PER_CHUNK = 50;
const STREAM_TASK_TEXT_MAX_LENGTH = 12_000;

/**
 * How task updates render inside a native Slack streaming message (`chat.startStream`'s
 * `task_display_mode`):
 * - `"plan"`: tasks group into one collapsible plan block (default).
 * - `"timeline"`: each task renders as an individual task card interleaved with streamed text.
 */
export type SlackTaskDisplayMode = "plan" | "timeline";

/**
 * Native Slack streaming options (`chat.startStream` / `chat.appendStream` / `chat.stopStream`).
 * Pass `true` for defaults (`taskDisplayMode: "plan"`), or an options object to customize it.
 *
 * Speculative reply-text streaming defaults to `true` when no custom renderer handles
 * `content.completed`, and `false` otherwise so reply renderers can redact, transform, or replace
 * output without leaking raw tokens first. Set `text: true` to stream raw deltas alongside a
 * `content.completed` renderer, or `text: false` for task-progress-only streaming.
 */
export type SlackStreamingOption =
  | boolean
  | {
      /** How task updates render inside the stream. Defaults to `"plan"`. */
      readonly taskDisplayMode?: SlackTaskDisplayMode;
      /**
       * Whether to stream raw `content.delta` text tokens before `content.completed`.
       * Defaults to `true` unless a renderer overrides `content.completed`.
       */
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
  const defaultStreamText = options?.hasReplyOverride !== true;
  if (option === undefined || option === false) {
    return { enabled: false, streamText: false, taskDisplayMode: "plan" };
  }
  if (option === true) {
    return { enabled: true, streamText: defaultStreamText, taskDisplayMode: "plan" };
  }
  return {
    enabled: true,
    streamText: option.text ?? defaultStreamText,
    taskDisplayMode: option.taskDisplayMode ?? "plan",
  };
}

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
  readonly threadTs: string;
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
      readonly reason: "error" | "limit" | "paused" | "unsupported";
      readonly turnId: string;
    }
  | {
      readonly kind: "stopped_by_user";
      readonly turnId: string;
    };

interface SlackStreamRuntime {
  closed: boolean;
  closedTurns: Set<string>;
  currentPartId: string | undefined;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
  needsSeparator: boolean;
  partSentText: string;
  pendingText: string;
  queue: Promise<void>;
  textWaitUntil: ((task: Promise<unknown>) => void) | undefined;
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
      textWaitUntil: undefined,
    };
    runtimes.set(state, runtime);
  }
  return runtime;
}

function clearTimers(runtime: SlackStreamRuntime): void {
  if (runtime.flushTimer !== undefined) {
    clearTimeout(runtime.flushTimer);
    runtime.flushTimer = undefined;
  }
  if (runtime.lifetimeTimer !== undefined) {
    clearTimeout(runtime.lifetimeTimer);
    runtime.lifetimeTimer = undefined;
  }
}

function clearFlushTimer(runtime: SlackStreamRuntime): void {
  if (runtime.flushTimer !== undefined) {
    clearTimeout(runtime.flushTimer);
    runtime.flushTimer = undefined;
  }
}

function resetRuntimePart(runtime: SlackStreamRuntime): void {
  runtime.currentPartId = undefined;
  runtime.partSentText = "";
  runtime.pendingText = "";
  runtime.needsSeparator = false;
}

export function stopSlackStream(state: SlackChannelState): void {
  const runtime = runtimes.get(state);
  if (runtime === undefined) return;
  clearTimers(runtime);
  runtime.closed = true;
}

export function resetSlackStreamRuntime(state: SlackChannelState): void {
  const runtime = runtimes.get(state);
  if (runtime === undefined) return;
  clearTimers(runtime);
  resetRuntimePart(runtime);
}

function enqueue<T>(state: SlackChannelState, fn: () => Promise<T>): Promise<T> {
  const runtime = runtimeFor(state);
  const next = runtime.queue.then(fn, fn);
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
      readonly threadTs: string | undefined;
    }
  | undefined {
  const { channelId, codeChannel, installationTeamId, spaceType, teamId, triggeringUserId } =
    channel.state;
  if (!channelId) return undefined;
  const rawThreadTs = codeChannel ? channel.state.replyThreadTs : channel.state.threadTs;
  const threadTs = rawThreadTs ? rawThreadTs : undefined;
  if (!codeChannel && threadTs === undefined) return undefined;
  const recipientUserId = triggeringUserId || undefined;
  const recipientTeamId = teamId || installationTeamId || undefined;
  const isDm = spaceType === "direct" || channelId.startsWith("D");
  if (!isDm && (recipientUserId === undefined || recipientTeamId === undefined)) {
    return undefined;
  }
  return {
    channelId,
    threadTs,
    ...(recipientUserId !== undefined &&
      recipientTeamId !== undefined && { recipientTeamId, recipientUserId }),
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
        clearFlushTimer(runtime);
        runtime.pendingText = "";
        const stopped = await stopOpenStream(channel, open, { sessionStatus: "processing" });
        if (stopped !== "stopped_by_user") {
          channel.state.activeStream = fallbackState(open, "limit");
        }
      });
      runtime.textWaitUntil?.(task);
    },
    Math.max(0, delayMs),
  );
  timer.unref?.();
  runtime.lifetimeTimer = timer;
}

export function ensureStreamLifetimeTimer(channel: SlackEventContext): void {
  const active = channel.state.activeStream;
  if (active?.kind !== "open") return;
  const runtime = runtimeFor(channel.state);
  if (runtime.closed || runtime.lifetimeTimer !== undefined) return;
  const remainingMs = Math.max(0, STREAM_MAX_LIFETIME_MS - (Date.now() - active.startedAtMs));
  armLifetimeTimer(channel, active.turnId, active.ts, remainingMs);
}

function fallbackState(
  open: SlackOpenStreamState | undefined,
  reason: "error" | "limit" | "paused" | "unsupported",
  turnId: string = open?.turnId ?? "",
): SlackActiveStreamState {
  const replaceableTs = open !== undefined && !open.hasTasks && open.hasText ? open.ts : undefined;
  return {
    ...(open !== undefined && { channelId: open.channelId }),
    ...(replaceableTs !== undefined && { fallbackTs: replaceableTs }),
    kind: "fallback",
    reason,
    turnId,
  };
}

async function requestStreamApi(
  channel: SlackEventContext,
  operation: "chat.startStream" | "chat.appendStream" | "chat.stopStream",
  body: Record<string, unknown>,
): Promise<{ readonly error?: string; readonly ok: boolean; readonly ts?: string }> {
  try {
    const response = await channel.slack.request(operation, body);
    if (response.ok === true) {
      return {
        ok: true,
        ...(typeof response.ts === "string" && response.ts.length > 0 && { ts: response.ts }),
      };
    }
    return {
      error: typeof response.error === "string" ? response.error : "unknown_error",
      ok: false,
    };
  } catch (error) {
    logError(log, `${operation} threw`, error, { channelId: channel.state.channelId });
    return { error: "request_failed", ok: false };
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

async function stopOpenStream(
  channel: SlackEventContext,
  open: SlackOpenStreamState,
  options: {
    readonly blocks?: readonly unknown[];
    readonly chunks?: readonly SlackStreamChunk[];
    readonly sessionStatus: "active" | "processing" | "suspended";
  },
): Promise<"ok" | "stopped_by_user" | "failed"> {
  const runtime = runtimeFor(channel.state);
  if (runtime.lifetimeTimer !== undefined) {
    clearTimeout(runtime.lifetimeTimer);
    runtime.lifetimeTimer = undefined;
  }
  const body: Record<string, unknown> = {
    channel: open.channelId,
    session_status: options.sessionStatus,
    ts: open.ts,
    ...(options.chunks !== undefined && options.chunks.length > 0 && { chunks: options.chunks }),
    ...(options.blocks !== undefined && options.blocks.length > 0 && { blocks: options.blocks }),
  };
  const result = await requestStreamApi(channel, "chat.stopStream", body);
  if (result.ok) {
    channel.state.agentSessionStatus = {
      atMs: Date.now(),
      status: options.sessionStatus === "active" ? "cleared" : options.sessionStatus,
    };
    return "ok";
  }
  if (result.error === "stopped_by_user") {
    markStoppedByUser(channel.state, open.turnId);
    return "stopped_by_user";
  }
  if (result.error !== "message_not_in_streaming_state") {
    log.warn("chat.stopStream returned not-ok", {
      channelId: open.channelId,
      error: result.error,
    });
  }
  return "failed";
}

interface AppendMeta {
  readonly cardSince?: number;
  readonly extraBlocksFingerprint?: string;
  readonly hasTasks?: boolean;
  readonly partId?: string;
  readonly partSentChars?: number;
  readonly partSentSha256?: string;
  readonly planTitle?: string;
  readonly tasks?: Readonly<Record<string, SlackStreamedTaskSnapshot>>;
  readonly textChars?: number;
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
      const stopped = await stopOpenStream(channel, open, { sessionStatus: "processing" });
      if (stopped === "stopped_by_user") return "stopped_by_user";
      channel.state.activeStream = fallbackState(open, "limit");
      return "fallback";
    }
    if (chunks.length === 0) return "ok";
    const result = await requestStreamApi(channel, "chat.appendStream", {
      channel: open.channelId,
      chunks,
      ts: open.ts,
    });
    if (result.ok) {
      channel.state.activeStream = {
        ...open,
        ...(meta.cardSince !== undefined && { cardSince: meta.cardSince }),
        ...(meta.extraBlocksFingerprint !== undefined && {
          extraBlocksFingerprint: meta.extraBlocksFingerprint,
        }),
        hasTasks: open.hasTasks || meta.hasTasks === true,
        hasText: open.hasText || addedChars > 0,
        ...(meta.partId !== undefined && { partId: meta.partId }),
        ...(meta.partSentChars !== undefined && { partSentChars: meta.partSentChars }),
        ...(meta.partSentSha256 !== undefined && { partSentSha256: meta.partSentSha256 }),
        ...(meta.planTitle !== undefined && { planTitle: meta.planTitle }),
        sentChars: open.sentChars + addedChars,
        ...(meta.tasks !== undefined && { tasks: meta.tasks }),
      };
      return "ok";
    }
    if (result.error === "stopped_by_user") {
      markStoppedByUser(channel.state, turnId);
      return "stopped_by_user";
    }
    if (result.error !== "message_not_in_streaming_state" && result.error !== "message_not_found") {
      const stopped = await stopOpenStream(channel, open, { sessionStatus: "processing" });
      if (stopped === "stopped_by_user") return "stopped_by_user";
    }
    log.warn("chat.appendStream failed; falling back to standard messages", {
      channelId: open.channelId,
      error: result.error,
    });
    channel.state.activeStream = fallbackState(
      open,
      result.error === "msg_too_long" ? "limit" : "error",
    );
    return "fallback";
  }

  if (chunks.length === 0) return "ok";
  const target = streamTarget(channel);
  if (target === undefined || addedChars > STREAM_MAX_MARKDOWN_CHARS) {
    channel.state.activeStream = {
      kind: "fallback",
      reason: addedChars > STREAM_MAX_MARKDOWN_CHARS ? "limit" : "unsupported",
      turnId,
    };
    return "fallback";
  }
  if (target.threadTs !== undefined && channel.state.deletedThreadTs === target.threadTs) {
    return "ok";
  }

  const started = await requestStreamApi(channel, "chat.startStream", {
    channel: target.channelId,
    chunks,
    task_display_mode: displayMode,
    ...(target.threadTs !== undefined && { thread_ts: target.threadTs }),
    ...(target.recipientUserId !== undefined && { recipient_user_id: target.recipientUserId }),
    ...(target.recipientTeamId !== undefined && { recipient_team_id: target.recipientTeamId }),
  });
  if (!started.ok || started.ts === undefined) {
    if (target.threadTs !== undefined && channel.state.deletedThreadTs === target.threadTs) {
      return "ok";
    }
    if (started.error === "stopped_by_user") {
      channel.state.activeStream = { kind: "stopped_by_user", turnId };
      return "stopped_by_user";
    }
    log.warn("chat.startStream failed; falling back to standard messages", {
      channelId: target.channelId,
      error: started.error,
    });
    channel.state.activeStream = { kind: "fallback", reason: "unsupported", turnId };
    return "fallback";
  }

  channel.state.postedInThread = true;
  channel.state.agentSessionStatus = { atMs: now, status: "processing" };
  channel.state.activeStream = {
    ...(meta.cardSince !== undefined && { cardSince: meta.cardSince }),
    channelId: target.channelId,
    displayMode,
    ...(meta.extraBlocksFingerprint !== undefined && {
      extraBlocksFingerprint: meta.extraBlocksFingerprint,
    }),
    hasTasks: meta.hasTasks === true,
    hasText: addedChars > 0,
    kind: "open",
    ...(meta.partId !== undefined && { partId: meta.partId }),
    ...(meta.partSentChars !== undefined && { partSentChars: meta.partSentChars }),
    ...(meta.partSentSha256 !== undefined && { partSentSha256: meta.partSentSha256 }),
    ...(meta.planTitle !== undefined && { planTitle: meta.planTitle }),
    sentChars: addedChars,
    startedAtMs: now,
    ...(meta.tasks !== undefined && { tasks: meta.tasks }),
    threadTs: target.threadTs ?? "",
    ts: started.ts,
    turnId,
  };
  armLifetimeTimer(channel, turnId, started.ts);
  return "ok";
}

interface ProjectedTaskStream {
  readonly chunks: readonly SlackStreamChunk[];
  readonly extraBlocksFingerprint?: string;
  readonly hasTasks: boolean;
  readonly planTitle?: string;
  readonly streamable: boolean;
  readonly tasks: Readonly<Record<string, SlackStreamedTaskSnapshot>>;
}

function projectTaskCardToStream(
  card: SlackCardMessage,
  current: SlackOpenStreamState | undefined,
  displayMode: SlackTaskDisplayMode,
): ProjectedTaskStream {
  const existingTasks = current?.tasks ?? {};
  const nextTasks: Record<string, SlackStreamedTaskSnapshot> = { ...existingTasks };
  const chunks: SlackStreamChunk[] = [];
  const rawTasks: Record<string, unknown>[] = [];
  const extraBlocks: BlockKitBlock[] = [];
  let planTitle: string | undefined;

  for (const block of card.blocks) {
    if (block.type === "plan") {
      if (typeof block.title === "string" && block.title.length > 0) planTitle = block.title;
      if (Array.isArray(block.tasks)) {
        for (const item of block.tasks) {
          if (item !== null && typeof item === "object") {
            rawTasks.push(item as Record<string, unknown>);
          }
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

  if (rawTasks.length === 0 && current === undefined) {
    return { chunks: [], hasTasks: false, streamable: false, tasks: existingTasks };
  }

  if (displayMode === "plan" && planTitle !== undefined && planTitle !== current?.planTitle) {
    chunks.push({ title: planTitle, type: "plan_update" });
  }

  for (const raw of rawTasks) {
    const id = readTaskId(raw);
    const title = typeof raw.title === "string" ? raw.title : undefined;
    const status = readTaskStatus(raw.status);
    if (id === undefined || title === undefined || status === undefined) continue;
    const prev = nextTasks[id];
    if (prev === undefined && Object.keys(nextTasks).length >= STREAM_MAX_UNIQUE_TASKS) continue;

    const detailsText = extractTaskText(raw.details);
    const outputText = extractTaskText(raw.output);
    const sources = readTaskSources(raw.sources);
    const hideTitle = raw.hide_title === true ? true : undefined;
    const includeDetails =
      detailsText !== undefined && detailsText.length > 0 && prev?.detailsSent !== true;
    const detailsSent = prev?.detailsSent === true || includeDetails;
    const fingerprint = sha256({
      detailsSent,
      hideTitle,
      output: outputText,
      sources,
      status,
      title,
    });
    if (prev !== undefined && prev.fingerprint === fingerprint) continue;

    chunks.push({
      id,
      status,
      title,
      type: "task_update",
      ...(includeDetails && { details: detailsText }),
      ...(outputText !== undefined && outputText.length > 0 && { output: outputText }),
      ...(sources !== undefined && sources.length > 0 && { sources }),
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

function readTaskId(raw: Record<string, unknown>): string | undefined {
  const candidate = typeof raw.task_id === "string" ? raw.task_id : raw.id;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function readTaskStatus(value: unknown): SlackStreamTaskStatus | undefined {
  return value === "pending" || value === "in_progress" || value === "complete" || value === "error"
    ? value
    : undefined;
}

function readTaskSources(value: unknown): readonly SlackStreamUrlSource[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sources: SlackStreamUrlSource[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (
      record.type === "url" &&
      typeof record.url === "string" &&
      typeof record.text === "string"
    ) {
      sources.push({ text: record.text, type: "url", url: record.url });
    }
    if (sources.length >= 50) break;
  }
  return sources.length > 0 ? sources : undefined;
}

function extractTaskText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed.slice(0, STREAM_TASK_TEXT_MAX_LENGTH);
  }
  if (value === null || typeof value !== "object") return undefined;
  const parts: string[] = [];
  collectRichText(value, parts);
  const joined = parts.join("").trim();
  return joined.length === 0 ? undefined : joined.slice(0, STREAM_TASK_TEXT_MAX_LENGTH);
}

function collectRichText(node: unknown, out: string[]): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectRichText(item, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.text === "string") out.push(record.text);
  else if (record.text !== undefined) collectRichText(record.text, out);
  if (Array.isArray(record.elements)) {
    for (const child of record.elements) collectRichText(child, out);
  }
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
  },
): Promise<"handled" | "fallback"> {
  if (!streaming.enabled) return "fallback";
  if (channel.state.taskCards?.[turnId]?.ts !== undefined) return "fallback";
  return await enqueue(channel.state, async () => {
    const active = channel.state.activeStream;
    if (active?.turnId === turnId) {
      if (active.kind === "fallback") return "fallback";
      if (active.kind === "stopped_by_user") return "handled";
    }

    let open = openStreamFor(channel.state, turnId);
    if (open !== undefined) ensureStreamLifetimeTimer(channel);
    if (
      open !== undefined &&
      open.cardSince !== undefined &&
      open.cardSince !== options.cardSince
    ) {
      const stopped = await stopOpenStream(channel, open, { sessionStatus: "processing" });
      if (stopped === "stopped_by_user") return "handled";
      channel.state.activeStream = null;
      resetRuntimePart(runtimeFor(channel.state));
      open = undefined;
    }

    const projected = projectTaskCardToStream(card, open, streaming.taskDisplayMode);
    if (!projected.streamable) return "fallback";

    if (options.closeCard && open !== undefined) {
      const sessionStatus = options.turnSettled ? "active" : "processing";
      const stopped = await stopOpenStream(channel, open, {
        chunks: projected.chunks,
        sessionStatus,
      });
      if (stopped === "ok") {
        channel.state.activeStream = null;
        resetRuntimePart(runtimeFor(channel.state));
        return "handled";
      }
      if (stopped === "stopped_by_user") return "handled";
      channel.state.activeStream = fallbackState(open, "error");
      return "fallback";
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
        const stopped = await stopOpenStream(channel, opened, {
          sessionStatus: options.turnSettled ? "active" : "processing",
        });
        if (stopped !== "stopped_by_user") {
          channel.state.activeStream = null;
          resetRuntimePart(runtimeFor(channel.state));
        }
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
    const runtime = runtimeFor(channel.state);
    clearTimers(runtime);
    const sessionStatus = options?.turnSettled === true ? "active" : "processing";
    const stopped = await stopOpenStream(channel, open, { sessionStatus });
    if (stopped !== "stopped_by_user") {
      channel.state.activeStream = null;
    }
    resetRuntimePart(runtime);
    return open.hasText ? { kind: "kept" } : { kind: "delete", ts: open.ts };
  });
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
    const partId = runtime.currentPartId;
    const rawChunk = runtime.pendingText;
    const prefix = runtime.needsSeparator ? "\n\n" : "";
    const text = `${prefix}${rawChunk}`;
    runtime.pendingText = "";
    const nextSentText = runtime.partSentText + rawChunk;
    const result = await openOrAppendChunks(
      channel,
      turnId,
      displayMode,
      [{ text, type: "markdown_text" }],
      {
        ...(partId !== undefined && {
          partId,
          partSentChars: nextSentText.length,
          partSentSha256: sha256(nextSentText),
        }),
        textChars: text.length,
      },
    );
    if (result === "ok") {
      runtime.partSentText = nextSentText;
      runtime.needsSeparator = false;
    }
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
    ensureStreamLifetimeTimer(channel);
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
  runtime.textWaitUntil = ctx.waitUntil;
  if (runtime.flushTimer !== undefined) return;
  const timer = setTimeout(() => {
    if (runtime.flushTimer === timer) runtime.flushTimer = undefined;
    if (runtime.closed || runtime.pendingText.length === 0) return;
    const task = flushBufferedText(channel, turnId, streaming.taskDisplayMode);
    runtime.textWaitUntil?.(task);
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
    if (remainder.length === 0) return;
    const prefix = runtime.needsSeparator ? "\n\n" : "";
    const text = `${prefix}${remainder}`;
    const nextSentText = runtime.partSentText + remainder;
    const result = await openOrAppendChunks(
      channel,
      input.turnId,
      input.streaming.taskDisplayMode,
      [{ text, type: "markdown_text" }],
      {
        partId: input.partId,
        partSentChars: nextSentText.length,
        partSentSha256: sha256(nextSentText),
        textChars: text.length,
      },
    );
    if (result === "ok") {
      runtime.partSentText = nextSentText;
      runtime.needsSeparator = false;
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
    const updated = await channel.slack.request("chat.update", {
      blocks: [{ text, type: "markdown" }],
      channel: channelId,
      text: truncateMessageText(text),
      ts,
    });
    return updated.ok === true;
  } catch {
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
  if (
    open.partSentChars !== undefined &&
    open.partSentChars > 0 &&
    open.partSentSha256 !== undefined &&
    (input.partId === undefined || open.partId === input.partId)
  ) {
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
      const { channelId, fallbackTs, reason, turnId } = active;
      channel.state.activeStream = { kind: "fallback", reason, turnId };
      resetRuntimePart(runtime);
      if (
        fallbackTs !== undefined &&
        channelId !== undefined &&
        input.blocks === undefined &&
        (await replaceStoppedStreamText(channel, channelId, fallbackTs, input.text))
      ) {
        return true;
      }
      return false;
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

    const closeOpen = async (
      stopOptions: Parameters<typeof stopOpenStream>[2],
    ): Promise<"ok" | "stopped_by_user" | "failed"> => {
      const stopped = await stopOpenStream(channel, active, stopOptions);
      if (stopped !== "stopped_by_user") channel.state.activeStream = null;
      if (stopped === "ok" && shouldFinalizeCard) {
        markStreamedCardFinalized(channel.state, active.turnId, closedCardSince);
      }
      resetRuntimePart(runtime);
      return stopped;
    };

    if (input.blocks !== undefined) {
      if (!active.hasText) {
        const stopped = await closeOpen({
          blocks: input.blocks,
          chunks: taskChunks,
          sessionStatus: "processing",
        });
        return stopped === "ok" || stopped === "stopped_by_user";
      }
      const stopped = await closeOpen({ chunks: taskChunks, sessionStatus: "processing" });
      return stopped === "stopped_by_user";
    }

    const prefix = acknowledgedPrefixLength(active, runtime, input);
    if (!prefix.matched) {
      const stopped = await closeOpen({ chunks: taskChunks, sessionStatus: "processing" });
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
      const stopped = await closeOpen({ chunks: taskChunks, sessionStatus: "processing" });
      return stopped === "stopped_by_user";
    }

    const chunks: SlackStreamChunk[] = [
      ...taskChunks,
      ...(finalChunkText.length > 0
        ? [{ text: finalChunkText, type: "markdown_text" as const }]
        : []),
    ];
    const stopped = await closeOpen({ chunks, sessionStatus: "processing" });
    return stopped === "ok" || stopped === "stopped_by_user";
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
    let pausedTaskStream = false;
    if (active?.kind === "open" && (input.turnId === undefined || active.turnId === input.turnId)) {
      const chunks =
        input.blockedCard != null && active.hasTasks
          ? [...projectTaskCardToStream(input.blockedCard, active, active.displayMode).chunks]
          : [];
      const stopped = await stopOpenStream(channel, active, {
        chunks,
        sessionStatus: "suspended",
      });
      if (stopped === "stopped_by_user") {
        resetRuntimePart(runtime);
        return false;
      }
      pausedTaskStream = stopped === "ok" && active.hasTasks;
    }
    if (targetTurnId !== undefined) {
      channel.state.activeStream = { kind: "fallback", reason: "paused", turnId: targetTurnId };
    }
    resetRuntimePart(runtime);
    return pausedTaskStream;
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
      await stopOpenStream(channel, open, { sessionStatus: "active" });
    }
    if (channel.state.activeStream?.turnId === turnId) {
      channel.state.activeStream = null;
      resetRuntimePart(runtime);
    }
  });
}
