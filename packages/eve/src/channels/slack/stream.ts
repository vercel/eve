import { createHash } from "node:crypto";

import type { ChannelEventContext } from "#definitions/authoring/channel.js";
import { createLogger, logError } from "#context/logging.js";
import type { BlockKitBlock } from "#channels/slack/blocks.js";
import { SLACK_MARKDOWN_TEXT_MAX_LENGTH } from "#channels/slack/limits.js";
import type { SlackCardMessage } from "#channels/slack/renderers.js";
import { slackRetryAfterMs } from "#channels/slack/transport.js";
import type { SlackChannelState, SlackEventContext } from "#channels/slack/types.js";

const log = createLogger("slack.stream");

export const STREAM_FLUSH_INTERVAL_MS = 400;
export const STREAM_MAX_LIFETIME_MS = 9 * 60_000;
export const STREAM_MAX_MARKDOWN_CHARS = 11_500;
const STREAM_MAX_UNIQUE_TASKS = 50;
const STREAM_MAX_BLOCKS_PER_CHUNK = 50;
const STREAM_TASK_TEXT_MAX_LENGTH = 12_000;
const MAX_STREAM_RETRY_AFTER_MS = 10_000;

const STOPPED_BY_USER_ERRORS: ReadonlySet<string> = new Set(["stopped_by_user"]);

const FALLBACK_STREAM_ERRORS: ReadonlySet<string> = new Set([
  "channel_type_not_supported",
  "enterprise_is_restricted",
  "feature_disabled",
  "feature_not_enabled",
  "invalid_thread_ts",
  "message_not_found",
  "message_not_in_streaming_state",
  "message_not_owned_by_app",
  "method_deprecated",
  "missing_recipient_team_id",
  "missing_recipient_user_id",
  "missing_scope",
  "msg_too_long",
  "not_allowed_token_type",
  "not_authorized",
  "unknown_method",
]);

/**
 * How task updates render inside a native Slack streaming message (`chat.startStream`'s
 * `task_display_mode`):
 * - `"plan"`: tasks group into one collapsible plan block (default).
 * - `"timeline"`: each task renders as an individual task card interleaved with streamed text.
 */
export type SlackTaskDisplayMode = "plan" | "timeline";

/**
 * Native Slack streaming options (`chat.startStream` / `chat.appendStream` / `chat.stopStream`).
 * Pass `true` for the default `"plan"` task display mode, or pass an options object to customize
 * it. Off by default.
 */
export type SlackStreamingOption =
  | boolean
  | {
      /** How task updates render inside the stream. Defaults to `"plan"`. */
      readonly taskDisplayMode?: SlackTaskDisplayMode;
    };

export interface ResolvedSlackStreaming {
  readonly enabled: boolean;
  readonly taskDisplayMode: SlackTaskDisplayMode;
}

export function resolveSlackStreaming(
  option: SlackStreamingOption | undefined,
): ResolvedSlackStreaming {
  if (option === undefined || option === false) {
    return { enabled: false, taskDisplayMode: "plan" };
  }
  if (option === true) {
    return { enabled: true, taskDisplayMode: "plan" };
  }
  return {
    enabled: true,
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
}

/** @internal */
export interface SlackActiveStreamState {
  readonly channelId: string;
  readonly displayMode: SlackTaskDisplayMode;
  readonly extraBlocksFingerprint?: string;
  readonly fellBack?: true;
  readonly finalized?: true;
  readonly hasTasks?: true;
  readonly hasText: boolean;
  readonly overflowed?: true;
  readonly planTitle?: string;
  readonly sentChars: number;
  readonly startedAtMs: number;
  readonly stoppedByUser?: true;
  readonly tasks?: Readonly<Record<string, SlackStreamedTaskSnapshot>>;
  readonly threadTs: string;
  readonly ts: string;
  readonly turnId: string;
}

interface SlackStreamRuntime {
  closed: boolean;
  currentPartId: string | undefined;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  needsSeparator: boolean;
  partSentText: string;
  pendingText: string;
  pendingTurnId: string | undefined;
  queue: Promise<void>;
  textWaitUntil: ((task: Promise<unknown>) => void) | undefined;
}

const runtimes = new WeakMap<SlackChannelState, SlackStreamRuntime>();

function runtimeFor(state: SlackChannelState): SlackStreamRuntime {
  let runtime = runtimes.get(state);
  if (runtime === undefined) {
    runtime = {
      closed: false,
      currentPartId: undefined,
      flushTimer: undefined,
      needsSeparator: false,
      partSentText: "",
      pendingText: "",
      pendingTurnId: undefined,
      queue: Promise.resolve(),
      textWaitUntil: undefined,
    };
    runtimes.set(state, runtime);
  }
  return runtime;
}

function clearRuntimeTimer(runtime: SlackStreamRuntime): void {
  if (runtime.flushTimer !== undefined) {
    clearTimeout(runtime.flushTimer);
    runtime.flushTimer = undefined;
  }
}

export function stopSlackStream(
  state: SlackChannelState,
  options?: { readonly close?: boolean },
): void {
  const runtime = runtimes.get(state);
  if (runtime === undefined) return;
  clearRuntimeTimer(runtime);
  if (options?.close === true) runtime.closed = true;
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

function isStreamLifetimeExpired(stream: SlackActiveStreamState, now: number): boolean {
  return now - stream.startedAtMs >= STREAM_MAX_LIFETIME_MS;
}

function markFallback(
  state: SlackChannelState,
  turnId: string,
  displayMode: SlackTaskDisplayMode,
  options?: { readonly overflowed?: boolean },
): void {
  const prev = state.activeStream;
  state.activeStream = {
    channelId: prev?.channelId ?? state.channelId ?? "",
    displayMode: prev?.displayMode ?? displayMode,
    fellBack: true,
    ...(prev?.hasTasks === true && { hasTasks: true }),
    hasText: prev?.hasText ?? false,
    ...(options?.overflowed === true && { overflowed: true }),
    sentChars: prev?.sentChars ?? 0,
    startedAtMs: prev?.startedAtMs ?? Date.now(),
    threadTs: prev?.threadTs ?? "",
    ts: "",
    turnId,
  };
}

function markFinalized(state: SlackChannelState, active: SlackActiveStreamState): void {
  state.activeStream = {
    ...active,
    finalized: true,
    ts: "",
  };
}

function markStoppedByUser(state: SlackChannelState, active: SlackActiveStreamState): void {
  state.activeStream = {
    ...active,
    stoppedByUser: true,
    ts: "",
  };
}

async function requestStreamApi(
  channel: SlackEventContext,
  operation: "chat.startStream" | "chat.appendStream" | "chat.stopStream",
  body: Record<string, unknown>,
): Promise<{ readonly error?: string; readonly ok: boolean; readonly ts?: string }> {
  for (const attempt of [1, 2]) {
    try {
      const response = await channel.slack.request(operation, body);
      if (response.ok === true) {
        return {
          ok: true,
          ...(typeof response.ts === "string" && response.ts.length > 0 && { ts: response.ts }),
        };
      }
      const error = typeof response.error === "string" ? response.error : "unknown_error";
      if (error === "ratelimited" && attempt === 1) {
        const delayMs = slackRetryAfterMs(response);
        if (delayMs !== undefined && delayMs <= MAX_STREAM_RETRY_AFTER_MS) {
          await sleep(delayMs);
          continue;
        }
      }
      return { error, ok: false };
    } catch (error) {
      const delayMs = slackRetryAfterMs(error);
      if (delayMs !== undefined && attempt === 1 && delayMs <= MAX_STREAM_RETRY_AFTER_MS) {
        await sleep(delayMs);
        continue;
      }
      logError(log, `${operation} threw`, error, { channelId: channel.state.channelId });
      return { error: "request_failed", ok: false };
    }
  }
  return { error: "ratelimited", ok: false };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function stopActiveStreamInternal(
  channel: SlackEventContext,
  active: SlackActiveStreamState,
  options: {
    readonly blocks?: readonly unknown[];
    readonly chunks?: readonly SlackStreamChunk[];
    readonly sessionStatus: "active" | "processing" | "suspended";
  },
): Promise<"ok" | "stopped_by_user" | "failed"> {
  if (!active.ts) return active.stoppedByUser ? "stopped_by_user" : "failed";
  const body: Record<string, unknown> = {
    channel: active.channelId,
    session_status: options.sessionStatus,
    ts: active.ts,
    ...(options.chunks !== undefined && options.chunks.length > 0 && { chunks: options.chunks }),
    ...(options.blocks !== undefined && options.blocks.length > 0 && { blocks: options.blocks }),
  };
  const result = await requestStreamApi(channel, "chat.stopStream", body);
  if (result.ok) {
    channel.state.agentSessionStatus = { atMs: Date.now(), status: options.sessionStatus };
    return "ok";
  }
  if (result.error !== undefined && STOPPED_BY_USER_ERRORS.has(result.error)) {
    markStoppedByUser(channel.state, active);
    return "stopped_by_user";
  }
  if (result.error !== "message_not_in_streaming_state") {
    log.warn("chat.stopStream returned not-ok", {
      channelId: active.channelId,
      error: result.error,
    });
  }
  return "failed";
}

async function openOrAppendChunks(
  channel: SlackEventContext,
  turnId: string,
  displayMode: SlackTaskDisplayMode,
  chunks: readonly SlackStreamChunk[],
  meta: {
    readonly extraBlocksFingerprint?: string;
    readonly hasTasks?: boolean;
    readonly planTitle?: string;
    readonly tasks?: Readonly<Record<string, SlackStreamedTaskSnapshot>>;
    readonly textChars?: number;
  },
): Promise<"ok" | "fallback" | "stopped_by_user"> {
  const active = channel.state.activeStream;
  if (active != null && active.turnId === turnId) {
    if (active.stoppedByUser === true || active.finalized === true) return "stopped_by_user";
    if (active.fellBack === true) return "fallback";
  }

  const now = Date.now();
  const addedChars = meta.textChars ?? 0;

  if (active != null && active.turnId === turnId && active.ts !== "") {
    if (
      isStreamLifetimeExpired(active, now) ||
      (addedChars > 0 && active.sentChars + addedChars > STREAM_MAX_MARKDOWN_CHARS)
    ) {
      const overflowed =
        addedChars > 0 && active.sentChars + addedChars > STREAM_MAX_MARKDOWN_CHARS;
      await stopActiveStreamInternal(channel, active, { sessionStatus: "processing" });
      markFallback(channel.state, turnId, displayMode, { overflowed });
      return "fallback";
    }
    if (chunks.length === 0) return "ok";
    const result = await requestStreamApi(channel, "chat.appendStream", {
      channel: active.channelId,
      chunks,
      ts: active.ts,
    });
    if (result.ok) {
      channel.state.activeStream = {
        ...active,
        ...(meta.extraBlocksFingerprint !== undefined && {
          extraBlocksFingerprint: meta.extraBlocksFingerprint,
        }),
        ...(meta.hasTasks === true && { hasTasks: true }),
        hasText: active.hasText || addedChars > 0,
        ...(meta.planTitle !== undefined && { planTitle: meta.planTitle }),
        sentChars: active.sentChars + addedChars,
        ...(meta.tasks !== undefined && { tasks: meta.tasks }),
      };
      return "ok";
    }
    if (result.error !== undefined && STOPPED_BY_USER_ERRORS.has(result.error)) {
      markStoppedByUser(channel.state, active);
      return "stopped_by_user";
    }
    if (result.error === "msg_too_long") {
      await stopActiveStreamInternal(channel, active, { sessionStatus: "processing" });
      markFallback(channel.state, turnId, displayMode, { overflowed: true });
      return "fallback";
    }
    if (result.error !== undefined && FALLBACK_STREAM_ERRORS.has(result.error)) {
      log.warn("chat.appendStream failed; falling back to standard messages", {
        channelId: active.channelId,
        error: result.error,
      });
      markFallback(channel.state, turnId, displayMode);
      return "fallback";
    }
    log.warn("chat.appendStream returned not-ok", {
      channelId: active.channelId,
      error: result.error,
    });
    return "ok";
  }

  if (chunks.length === 0) return "ok";
  const target = streamTarget(channel);
  if (target === undefined || addedChars > STREAM_MAX_MARKDOWN_CHARS) {
    markFallback(channel.state, turnId, displayMode, {
      overflowed: addedChars > STREAM_MAX_MARKDOWN_CHARS,
    });
    return "fallback";
  }
  if (target.threadTs !== undefined && channel.state.deletedThreadTs === target.threadTs) {
    return "ok";
  }

  const startBody: Record<string, unknown> = {
    channel: target.channelId,
    chunks,
    task_display_mode: displayMode,
    ...(target.threadTs !== undefined && { thread_ts: target.threadTs }),
    ...(target.recipientUserId !== undefined && { recipient_user_id: target.recipientUserId }),
    ...(target.recipientTeamId !== undefined && { recipient_team_id: target.recipientTeamId }),
  };
  const started = await requestStreamApi(channel, "chat.startStream", startBody);
  if (!started.ok || started.ts === undefined) {
    if (target.threadTs !== undefined && channel.state.deletedThreadTs === target.threadTs) {
      return "ok";
    }
    if (started.error !== undefined && STOPPED_BY_USER_ERRORS.has(started.error)) {
      return "stopped_by_user";
    }
    log.warn("chat.startStream failed; falling back to standard messages", {
      channelId: target.channelId,
      error: started.error,
    });
    markFallback(channel.state, turnId, displayMode);
    return "fallback";
  }

  channel.state.postedInThread = true;
  channel.state.agentSessionStatus = { atMs: now, status: "processing" };
  channel.state.activeStream = {
    channelId: target.channelId,
    displayMode,
    ...(meta.extraBlocksFingerprint !== undefined && {
      extraBlocksFingerprint: meta.extraBlocksFingerprint,
    }),
    ...(meta.hasTasks === true && { hasTasks: true }),
    hasText: addedChars > 0,
    ...(meta.planTitle !== undefined && { planTitle: meta.planTitle }),
    sentChars: addedChars,
    startedAtMs: now,
    ...(meta.tasks !== undefined && { tasks: meta.tasks }),
    threadTs: target.threadTs ?? "",
    ts: started.ts,
    turnId,
  };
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
  current: SlackActiveStreamState | undefined,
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

  if (rawTasks.length === 0 && current?.ts === undefined) {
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
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

function readTaskId(raw: Record<string, unknown>): string | undefined {
  const candidate = typeof raw.task_id === "string" ? raw.task_id : raw.id;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function readTaskStatus(value: unknown): SlackStreamTaskStatus | undefined {
  if (value === "pending" || value === "in_progress" || value === "complete" || value === "error") {
    return value;
  }
  return undefined;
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
  if (typeof record.text === "string") {
    out.push(record.text);
  } else if (record.text !== undefined) {
    collectRichText(record.text, out);
  }
  if (Array.isArray(record.elements)) {
    for (const child of record.elements) collectRichText(child, out);
  }
}

export async function writeTaskCardToStream(
  channel: SlackEventContext,
  turnId: string,
  card: SlackCardMessage,
  streaming: ResolvedSlackStreaming,
  options?: { readonly finalize?: boolean },
): Promise<"handled" | "fallback"> {
  if (!streaming.enabled) return "fallback";
  if (channel.state.taskCards?.[turnId]?.ts !== undefined) return "fallback";
  return await enqueue(channel.state, async () => {
    const current =
      channel.state.activeStream?.turnId === turnId ? channel.state.activeStream : undefined;
    if (current?.fellBack === true) return "fallback";
    if (current?.stoppedByUser === true || current?.finalized === true) return "handled";

    const projected = projectTaskCardToStream(card, current, streaming.taskDisplayMode);
    if (!projected.streamable) return "fallback";

    if (options?.finalize === true && current !== undefined && current.ts !== "") {
      const stopped = await stopActiveStreamInternal(channel, current, {
        chunks: projected.chunks,
        sessionStatus: "active",
      });
      if (stopped === "ok" || stopped === "stopped_by_user") {
        markFinalized(channel.state, current);
        resetRuntimePart(runtimeFor(channel.state));
        return "handled";
      }
      markFallback(channel.state, turnId, current.displayMode);
      return "fallback";
    }

    if (projected.chunks.length === 0) return "handled";

    const result = await openOrAppendChunks(
      channel,
      turnId,
      streaming.taskDisplayMode,
      projected.chunks,
      {
        extraBlocksFingerprint: projected.extraBlocksFingerprint,
        hasTasks: projected.hasTasks,
        planTitle: projected.planTitle,
        tasks: projected.tasks,
      },
    );
    if (result === "ok" && options?.finalize === true) {
      const opened = channel.state.activeStream;
      if (opened !== undefined && opened !== null && opened.turnId === turnId && opened.ts !== "") {
        await stopActiveStreamInternal(channel, opened, { sessionStatus: "active" });
        markFinalized(channel.state, opened);
        resetRuntimePart(runtimeFor(channel.state));
      }
    }
    return result === "fallback" ? "fallback" : "handled";
  });
}

export async function withdrawTaskCardStream(
  channel: SlackEventContext,
  turnId: string,
  options?: { readonly finished?: boolean },
): Promise<boolean> {
  const active = channel.state.activeStream;
  if (active === undefined || active === null || active.turnId !== turnId) return false;
  return await enqueue(channel.state, async () => {
    const current = channel.state.activeStream;
    if (current === undefined || current === null || current.turnId !== turnId) return false;
    clearRuntimeTimer(runtimeFor(channel.state));
    if (current.ts !== "" && current.stoppedByUser !== true && current.finalized !== true) {
      const sessionStatus = options?.finished === true ? "active" : "processing";
      await stopActiveStreamInternal(channel, current, { sessionStatus });
      if (!current.hasText) {
        try {
          const deleted = await channel.slack.request("chat.delete", {
            channel: current.channelId,
            ts: current.ts,
          });
          if (deleted.ok !== true && deleted.error !== "message_not_found") {
            log.warn("chat.delete for withdrawn stream returned not-ok", {
              channelId: current.channelId,
              error: deleted.error,
              ts: current.ts,
            });
          }
        } catch (error) {
          logError(log, "chat.delete for withdrawn stream threw", error, {
            channelId: current.channelId,
            ts: current.ts,
          });
        }
      }
    }
    channel.state.activeStream = null;
    resetRuntimePart(runtimeFor(channel.state));
    return true;
  });
}

async function flushBufferedText(
  channel: SlackEventContext,
  turnId: string,
  displayMode: SlackTaskDisplayMode,
): Promise<void> {
  await enqueue(channel.state, async () => {
    const runtime = runtimeFor(channel.state);
    if (runtime.pendingText.length === 0) return;
    if (channel.state.quietStatus === true) return;
    const rawChunk = runtime.pendingText;
    const prefix = runtime.needsSeparator ? "\n\n" : "";
    const text = `${prefix}${rawChunk}`;
    runtime.pendingText = "";
    const result = await openOrAppendChunks(
      channel,
      turnId,
      displayMode,
      [{ text, type: "markdown_text" }],
      { textChars: text.length },
    );
    if (result === "ok") {
      runtime.partSentText += rawChunk;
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
  if (!streaming.enabled || delta.length === 0) return;
  const { channel } = ctx;
  if (ctx.session.schedule !== undefined || channel.state.quietStatus === true) return;
  const active = channel.state.activeStream;
  if (
    active != null &&
    active.turnId === turnId &&
    (active.fellBack === true || active.stoppedByUser === true || active.finalized === true)
  ) {
    return;
  }
  const runtime = runtimeFor(channel.state);
  if (runtime.closed) return;
  if (runtime.currentPartId !== partId) {
    runtime.currentPartId = partId;
    runtime.partSentText = "";
    runtime.pendingText = "";
    runtime.needsSeparator = active?.turnId === turnId && active.hasText === true;
  }
  runtime.pendingText += delta;
  runtime.pendingTurnId = turnId;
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
  if (!input.streaming.enabled) return;
  const runtime = runtimes.get(channel.state);
  if (runtime === undefined || runtime.currentPartId !== input.partId) return;
  clearRuntimeTimer(runtime);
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
    const result = await openOrAppendChunks(
      channel,
      input.turnId,
      input.streaming.taskDisplayMode,
      [{ text, type: "markdown_text" }],
      { textChars: text.length },
    );
    if (result === "ok") {
      runtime.partSentText += remainder;
      runtime.needsSeparator = false;
    }
  });
}

export async function finalizeStreamReply(
  channel: SlackEventContext,
  input: {
    readonly blocks?: readonly unknown[];
    readonly finalTaskCard?: SlackCardMessage | null;
    readonly hasRemainingWork: boolean;
    readonly partId?: string;
    readonly streaming: ResolvedSlackStreaming;
    readonly text: string;
    readonly turnId: string;
  },
): Promise<boolean> {
  if (!input.streaming.enabled) return false;
  const runtime = runtimeFor(channel.state);
  clearRuntimeTimer(runtime);
  return await enqueue(channel.state, async () => {
    const active = channel.state.activeStream;
    if (active == null || active.turnId !== input.turnId) {
      runtime.pendingText = "";
      runtime.partSentText = "";
      runtime.currentPartId = undefined;
      runtime.needsSeparator = false;
      return false;
    }
    if (active.stoppedByUser === true || active.finalized === true) {
      resetRuntimePart(runtime);
      return true;
    }
    if (active.fellBack === true || active.ts === "") {
      if (active.ts !== "") {
        await stopActiveStreamInternal(channel, active, { sessionStatus: "processing" });
      }
      markFallback(channel.state, input.turnId, active.displayMode, {
        overflowed: active.overflowed,
      });
      resetRuntimePart(runtime);
      return false;
    }

    const sessionStatus = input.hasRemainingWork ? "processing" : "active";
    const taskChunks: SlackStreamChunk[] =
      !input.hasRemainingWork && input.finalTaskCard != null && active.hasTasks === true
        ? [...projectTaskCardToStream(input.finalTaskCard, active, active.displayMode).chunks]
        : [];

    if (input.blocks !== undefined) {
      if (!active.hasText && runtime.partSentText.length === 0) {
        const stopped = await stopActiveStreamInternal(channel, active, {
          blocks: input.blocks,
          chunks: taskChunks,
          sessionStatus,
        });
        markFinalized(channel.state, active);
        resetRuntimePart(runtime);
        return stopped === "ok" || stopped === "stopped_by_user";
      }
      await stopActiveStreamInternal(channel, active, {
        chunks: taskChunks,
        sessionStatus: "processing",
      });
      markFinalized(channel.state, active);
      resetRuntimePart(runtime);
      return false;
    }

    const samePart = input.partId !== undefined && runtime.currentPartId === input.partId;
    const sentForPart = samePart ? runtime.partSentText : "";
    let remainder: string;
    if (sentForPart.length > 0 && input.text.startsWith(sentForPart)) {
      remainder = input.text.slice(sentForPart.length);
    } else if (sentForPart.length === 0) {
      remainder = input.text;
    } else {
      remainder = runtime.pendingText;
    }
    const separator =
      remainder.length > 0 &&
      (runtime.needsSeparator || (sentForPart.length === 0 && active.hasText))
        ? "\n\n"
        : "";
    const finalChunkText = `${separator}${remainder}`;

    if (
      isStreamLifetimeExpired(active, Date.now()) ||
      active.sentChars + finalChunkText.length > SLACK_MARKDOWN_TEXT_MAX_LENGTH
    ) {
      await stopActiveStreamInternal(channel, active, {
        chunks: taskChunks,
        sessionStatus: "processing",
      });
      markFallback(channel.state, input.turnId, active.displayMode, { overflowed: true });
      resetRuntimePart(runtime);
      return false;
    }

    const chunks: SlackStreamChunk[] = [
      ...taskChunks,
      ...(finalChunkText.length > 0
        ? [{ text: finalChunkText, type: "markdown_text" as const }]
        : []),
    ];
    const stopped = await stopActiveStreamInternal(channel, active, { chunks, sessionStatus });
    if (stopped === "ok" || stopped === "stopped_by_user") {
      markFinalized(channel.state, active);
      resetRuntimePart(runtime);
      return true;
    }
    markFallback(channel.state, input.turnId, active.displayMode);
    resetRuntimePart(runtime);
    return false;
  });
}

export async function pauseSlackStream(channel: SlackEventContext): Promise<void> {
  const active = channel.state.activeStream;
  if (active === undefined || active === null) return;
  const runtime = runtimeFor(channel.state);
  clearRuntimeTimer(runtime);
  await enqueue(channel.state, async () => {
    const current = channel.state.activeStream;
    if (current === undefined || current === null) return;
    if (current.ts !== "" && current.stoppedByUser !== true && current.fellBack !== true) {
      const pending = runtime.pendingText;
      runtime.pendingText = "";
      const prefix = pending.length > 0 && runtime.needsSeparator ? "\n\n" : "";
      const chunks: SlackStreamChunk[] =
        pending.length > 0 &&
        current.sentChars + prefix.length + pending.length <= STREAM_MAX_MARKDOWN_CHARS
          ? [{ text: `${prefix}${pending}`, type: "markdown_text" }]
          : [];
      await stopActiveStreamInternal(channel, current, { chunks, sessionStatus: "suspended" });
    }
    channel.state.activeStream = null;
    resetRuntimePart(runtime);
  });
}

export async function finishSlackStream(
  channel: SlackEventContext,
  turnId?: string,
): Promise<void> {
  const active = channel.state.activeStream;
  if (active === undefined || active === null) return;
  if (turnId !== undefined && active.turnId !== turnId) return;
  const runtime = runtimeFor(channel.state);
  clearRuntimeTimer(runtime);
  await enqueue(channel.state, async () => {
    const current = channel.state.activeStream;
    if (current === undefined || current === null) return;
    if (turnId !== undefined && current.turnId !== turnId) return;
    if (current.ts !== "" && current.stoppedByUser !== true && current.fellBack !== true) {
      await stopActiveStreamInternal(channel, current, { sessionStatus: "active" });
    }
    channel.state.activeStream = null;
    resetRuntimePart(runtime);
  });
}

export function resetSlackStreamRuntime(state: SlackChannelState): void {
  const runtime = runtimes.get(state);
  if (runtime === undefined) return;
  clearRuntimeTimer(runtime);
  resetRuntimePart(runtime);
}

function resetRuntimePart(runtime: SlackStreamRuntime): void {
  runtime.currentPartId = undefined;
  runtime.partSentText = "";
  runtime.pendingText = "";
  runtime.pendingTurnId = undefined;
  runtime.needsSeparator = false;
}
