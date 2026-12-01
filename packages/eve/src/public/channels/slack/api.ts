import {
  fetchSlackThreadReplies,
  postSlackEphemeral,
  postSlackMessage,
  resolveSlackBotToken as resolveSlackBotTokenPrimitive,
  uploadSlackFiles,
  type SlackApiOptions,
  type SlackApiResponse as SlackPrimitiveApiResponse,
  type SlackMessageOptions,
} from "#compiled/@chat-adapter/slack/api.js";
import { isCardElement } from "#compiled/chat/index.js";
import type { CardElement, FileUpload } from "#public/channels/slack/cards.js";

import { createLogger, logError } from "#internal/logging.js";
import { cardToBlocks, cardToFallbackText } from "#public/channels/slack/blocks.js";
import { resolveSlackInboundMrkdwn } from "#public/channels/slack/inbound-content.js";
import {
  setSlackCodeChannelStatus,
  slackThreadTsParam,
} from "#public/channels/slack/code-channel.js";
import { truncateTypingStatus } from "#public/channels/slack/limits.js";
import { slackMrkdwnToGfm } from "#public/channels/slack/mrkdwn.js";
import {
  callSlackApiTrackingResponse,
  slackApiOptions,
  type SlackTransportOptions,
} from "#public/channels/slack/transport.js";
import type { SlackSessionTarget } from "#public/channels/slack/slackChannel.js";

const log = createLogger("slack.api");

/** Slack app installation workspace available when eve resolves a bot token. */
export interface SlackBotTokenContext {
  readonly teamId?: string;
}

/**
 * Slack bot token, materialized either as a literal `xoxb-...` string or
 * as a (possibly async) function that receives the app installation workspace.
 */
export type SlackBotToken = string | ((context: SlackBotTokenContext) => string | Promise<string>);

/**
 * Builds the channel-local continuation token (`<channelId>:<threadTs>`).
 * The runtime's `send()` later namespaces it with the channel's
 * path-derived name (`<channelName>:<channelId>:<threadTs>`). `threadTs`
 * may be empty for threadless sessions; the channel auto-anchors on its
 * first post.
 */
export function slackContinuationToken({
  channelId,
  threadTs,
}: {
  readonly channelId: string;
  readonly threadTs: string;
}): string {
  return `${channelId}:${threadTs}`;
}

/**
 * Builds the channel-local continuation token of a code channel's one
 * session (`code:<channelId>`), which no thread token can collide with.
 */
export function slackCodeChannelContinuationToken(channelId: string): string {
  return `code:${channelId}`;
}

export function slackSessionTargetOf(
  slack: Pick<SlackHandle, "channelId" | "codeChannel" | "threadTs">,
): SlackSessionTarget {
  return slack.codeChannel
    ? { channelId: slack.channelId, codeChannel: true }
    : { channelId: slack.channelId, threadTs: slack.threadTs };
}

export function slackSessionToken(target: SlackSessionTarget): string {
  return target.codeChannel === true
    ? slackCodeChannelContinuationToken(target.channelId)
    : slackContinuationToken({ channelId: target.channelId, threadTs: target.threadTs });
}

/**
 * Materializes a {@link SlackBotToken} to a string, falling back to
 * `process.env.SLACK_BOT_TOKEN`. Throws when neither is set.
 */
export async function resolveSlackBotToken(
  token?: SlackBotToken,
  context: SlackBotTokenContext = {},
): Promise<string> {
  const source = token ?? process.env.SLACK_BOT_TOKEN;
  if (!source) throw new Error("SLACK_BOT_TOKEN is required.");
  if (typeof source === "function") return source(context);
  return resolveSlackBotTokenPrimitive(source);
}

/**
 * Slack Web API JSON response envelope. `ok` signals success, `error`
 * carries Slack's error code on failure, and method-specific fields pass
 * through verbatim. Callers inspect `ok` themselves.
 */
export type SlackApiResponse = SlackPrimitiveApiResponse;

/**
 * Low-level POST to a Slack Web API method, signed with the bot token
 * and form-encoded. Form is the only safe default: Slack's JSON support
 * is partial (e.g. `conversations.replies` rejects JSON). Returns the
 * raw JSON response; callers inspect `response.ok` themselves.
 *
 * `api` takes the same value {@link slackChannel} does and is checked and
 * confined here, so a call made without a channel carries the same guarantees.
 */
export async function callSlackApi(input: {
  readonly api?: SlackTransportOptions;
  readonly botToken: SlackBotToken | undefined;
  readonly context?: SlackBotTokenContext;
  readonly operation: string;
  readonly body: unknown;
}): Promise<SlackApiResponse> {
  return callSlackApiTrackingResponse(
    input.operation,
    normalizeSlackApiBody(input.body),
    slackApiOptions(input.api, () => resolveSlackBotToken(input.botToken, input.context)),
  );
}

function createSlackRequester(
  api: SlackTransportOptions | undefined,
  botToken: SlackBotToken | undefined,
  context: SlackBotTokenContext,
): (operation: string, body: unknown) => Promise<SlackApiResponse> {
  return (operation, body) => callSlackApi({ api, botToken, context, operation, body });
}

/**
 * Result of {@link SlackThread.post} / {@link SlackThread.postEphemeral}.
 * The posted message's Slack `ts` is exposed under `id` so callers can
 * target the same message with a follow-up `chat.update`.
 */
export interface SlackPostedMessage {
  /** Slack message `ts`. Empty when Slack did not return one. */
  readonly id: string;
  /** Slack's raw JSON response. */
  readonly raw: SlackApiResponse;
}

/**
 * Optional `files` field shared by every {@link SlackPostInput} variant.
 *
 * When non-empty:
 * - The channel uploads each file via Slack's modern
 *   `files.getUploadURLExternal` → POST bytes → `files.completeUploadExternal`
 *   flow.
 * - For `{ text }`: the text becomes the file post's `initial_comment`,
 *   producing a single Slack message with text and files. Slack
 *   interprets `initial_comment` as mrkdwn.
 * - For `{ markdown }` / `{ blocks }` / `{ card }`: the message lands
 *   first via `chat.postMessage`, then the files are uploaded as a
 *   follow-up message in the same thread. Slack has no native way to
 *   attach arbitrary files inside those message surfaces, and
 *   `initial_comment` cannot render Slack's full Markdown table/header
 *   support.
 */
interface SlackPostWithFiles {
  readonly files?: readonly FileUpload[];
}

/**
 * Inbound shape for {@link SlackThread.post} and
 * {@link SlackThread.postEphemeral}.
 *
 * - `{ markdown }`: Slack's native `markdown_text` field (headings,
 *   tables, lists, etc.).
 * - `{ text }`: Slack's `text` field, interpreted as Slack mrkdwn.
 * - `{ blocks, text? }`: raw Block Kit blocks with optional fallback
 *   text, for layout markdown cannot express.
 * - `{ card, fallbackText? }`: a {@link CardElement} (from the
 *   re-exported `Card`/`Actions`/`Button`/... factories), converted to
 *   Block Kit internally. `fallbackText` overrides the text extracted
 *   from card children.
 *
 * Every variant also accepts an optional `files` field.
 */
export type SlackPostInput = SlackPostWithFiles &
  (
    | { readonly markdown: string }
    | { readonly text: string }
    | { readonly blocks: readonly unknown[]; readonly text?: string }
    | { readonly card: CardElement; readonly fallbackText?: string }
  );

/**
 * Options for {@link SlackHandle.uploadFiles}. Defaults follow the bound
 * thread.
 */
export interface SlackUploadFilesOptions {
  /** Upload as snippets with this Slack syntax type (for example, `markdown`). */
  readonly snippetType?: string;
  /** Override the channel id. Defaults to the binding's `channelId`. */
  readonly channelId?: string;
  /** Override the thread ts. Defaults to the binding's `threadTs`. */
  readonly threadTs?: string;
  /**
   * Optional text shown above the files in the thread. Slack
   * interprets this as mrkdwn.
   */
  readonly initialComment?: string;
}

/**
 * Result of one {@link SlackHandle.uploadFiles} call.
 */
export interface SlackUploadFilesResult {
  /** Slack file ids in upload order. */
  readonly fileIds: readonly string[];
  /** Slack's raw `files.completeUploadExternal` response. */
  readonly raw: SlackApiResponse;
}

/**
 * One thread message returned by {@link SlackThread.refresh} /
 * {@link SlackThread.recentMessages}.
 */
export interface SlackThreadMessage {
  readonly text: string;
  readonly markdown: string;
  readonly user: string | undefined;
  readonly botId: string | undefined;
  readonly ts: string;
  readonly threadTs: string;
  /**
   * Whether this message was authored by the Slack app bound to the thread.
   * Classification requires the binding to carry the app identity (bot user
   * id or app id). Inbound event bindings do; bindings rebuilt from session
   * state or interaction payloads currently do not and mark every message
   * `false`.
   */
  readonly isMe: boolean;
  readonly raw: Record<string, unknown>;
}

/**
 * Thread-scoped Slack handle exposed at `ctx.thread`. Every method
 * targets the thread bound to the current event. For raw calls against a
 * different channel or thread, use {@link SlackHandle.request} on
 * `ctx.slack`.
 */
export interface SlackThread {
  /** Recently fetched thread messages. Populated by {@link refresh}. */
  readonly recentMessages: readonly SlackThreadMessage[];

  /**
   * Fetch the latest replies via {@link refresh} and return the unique
   * human Slack user ids participating in this thread, ordered by first
   * appearance. For a human-started thread, the first entry is the
   * starting author. Bot messages and user-less system messages are
   * excluded.
   *
   * Shares {@link refresh} semantics: it observes at most the first 50
   * messages of the thread, and refresh failures are logged and swallowed,
   * so the returned list may be empty or stale.
   */
  listParticipants(): Promise<readonly string[]>;

  /**
   * Post a reply to this thread.
   *
   * Bare-form shortcuts: `string` becomes `{ markdown }` (so `**bold**` /
   * `[label](url)` render); a {@link CardElement} from `Card(...)`
   * becomes `{ card }`. Otherwise pass a {@link SlackPostInput}
   * explicitly, any variant of which may carry `files`.
   *
   * With `files`, the channel runs Slack's three-step upload flow. The
   * `{ text }` variant attaches files with the text as the upload
   * comment; `{ markdown }`, `{ blocks }`, and `{ card }` post the
   * message first and upload files as a follow-up in the same thread.
   */
  post(message: string | CardElement | SlackPostInput): Promise<SlackPostedMessage>;

  /**
   * Post an ephemeral reply (Slack's `chat.postEphemeral`) visible only
   * to one user in this thread. Slack hides threaded ephemerals until the
   * thread has a reply, so on a fresh top-level message it posts to the
   * channel instead. Accepts the same bare forms and
   * {@link SlackPostInput} variants as {@link post}. The `files` field is
   * ignored: Slack does not support file uploads on ephemeral messages.
   */
  postEphemeral(
    userId: string,
    message: string | CardElement | SlackPostInput,
  ): Promise<SlackPostedMessage>;

  /**
   * Post a direct message to one user — their IM conversation with the
   * bot, outside this thread. Opens the conversation via Slack's
   * `conversations.open` (requires the `im:write` scope) and posts with
   * the same bare forms and {@link SlackPostInput} variants as
   * {@link post}. The `files` field is ignored.
   */
  postDirectMessage(
    userId: string,
    message: string | CardElement | SlackPostInput,
  ): Promise<SlackPostedMessage>;

  /**
   * Show a typing/status indicator in this thread via Slack's
   * `assistant.threads.setStatus`. Called with no argument, clears the
   * indicator (empty status). In a code channel, sets the session status to
   * `processing`, or `active` when cleared. Failures are logged and swallowed:
   * the indicator is a UX nicety, never a reason to fail a turn.
   */
  startTyping(status?: string): Promise<void>;

  /**
   * Fetch the latest replies in this thread into {@link recentMessages}
   * via `conversations.replies` (50-message cap). Overlapping calls share
   * one request. Failures are logged and swallowed without discarding the
   * most recently loaded messages.
   */
  refresh(): Promise<void>;

  /**
   * Returns the Slack mention syntax for a user (`<@U123>`), suitable
   * for embedding in a {@link post} payload.
   */
  mentionUser(userId: string): string;
}

/**
 * Slack identity + raw-API handle exposed at `ctx.slack`, for calls that
 * escape the bound thread: posting in a different channel, looking up
 * users, raw Web API calls, and low-level file uploads. Thread-scoped
 * operations (post, startTyping, refresh) live on {@link SlackThread}
 * (`ctx.thread`).
 */
export interface SlackHandle {
  /** Slack channel id. */
  readonly channelId: string;
  /**
   * Slack thread root ts (or the message ts when not in a thread). Empty in a
   * code channel, which is one session across its threads.
   */
  readonly threadTs: string;
  /** Whether the session serves a Slack code channel. */
  readonly codeChannel: boolean;
  /** Slack team id, when the inbound event carried one. */
  readonly teamId: string | undefined;

  /**
   * POST to a Slack Web API method. Returns Slack's raw JSON response.
   * Callers must check `response.ok` themselves.
   */
  request(operation: string, body: unknown): Promise<SlackApiResponse>;

  /**
   * Upload files via Slack's modern external-upload flow, returning the
   * resolved file ids and the raw `files.completeUploadExternal`
   * response. The bot token is resolved at call time so rotated
   * credentials are picked up. Empty `files` is a no-op returning
   * `{ fileIds: [], raw: { ok: true } }`.
   *
   * Prefer `ctx.thread.post({ ..., files })` for thread-scoped uploads.
   * This is the escape hatch for targeting a different channel/thread or
   * pre-staging files without an accompanying message.
   */
  uploadFiles(
    files: readonly FileUpload[],
    options?: SlackUploadFilesOptions,
  ): Promise<SlackUploadFilesResult>;
}

/**
 * Workspace-scoped Slack API handle exposed to generic inbound event
 * handlers. Events such as `team_join` and `reaction_added` are not always
 * bound to one message thread, so this surface deliberately exposes only
 * workspace identity and the raw Web API escape hatch.
 */
export interface SlackWorkspaceHandle {
  /** Slack team id carried by the Events API envelope, when present. */
  readonly teamId: string | undefined;

  /**
   * POST to a Slack Web API method. Returns Slack's raw JSON response.
   * Callers must check `response.ok` themselves.
   */
  request(operation: string, body: unknown): Promise<SlackApiResponse>;
}

export function buildSlackWorkspaceHandle(input: {
  readonly api?: SlackTransportOptions;
  readonly botToken: SlackBotToken | undefined;
  readonly installationTeamId?: string;
  readonly teamId: string | undefined;
}): SlackWorkspaceHandle {
  return {
    teamId: input.teamId,
    request: createSlackRequester(input.api, input.botToken, { teamId: input.installationTeamId }),
  };
}

interface SlackBinding {
  readonly thread: SlackThread;
  readonly slack: SlackHandle;
}

export const THREAD_REFRESH_LIMIT = 50;
const WINDOW_PAGE_SIZE = 200;
const WINDOW_MAX_PAGES = 5;

type ThreadWindowFetcher = (
  latest: string,
  size: number,
) => Promise<readonly SlackThreadMessage[] | undefined>;

const threadWindowFetchers = new WeakMap<SlackThread, ThreadWindowFetcher>();

export async function fetchSlackThreadWindow(
  thread: SlackThread,
  latest: string,
  size: number,
): Promise<readonly SlackThreadMessage[] | undefined> {
  return await threadWindowFetchers.get(thread)?.(latest, size);
}

export function buildSlackBinding(input: {
  readonly api?: SlackTransportOptions;
  readonly appId?: string;
  readonly botToken: SlackBotToken | undefined;
  readonly botUserId?: string;
  readonly channelId: string;
  readonly codeChannel?: boolean;
  readonly installationTeamId?: string;
  readonly onPosted?: () => void;
  readonly onThreadTsChanged?: (ts: string) => void;
  readonly replyThreadTs?: () => string | undefined;
  readonly teamId: string | undefined;
  readonly threadHasReplies?: boolean;
  readonly threadTs: string;
}): SlackBinding {
  const context = { teamId: input.installationTeamId };
  const apiOptions = slackApiOptions(input.api, () =>
    resolveSlackBotToken(input.botToken, context),
  );
  const send = createSlackRequester(input.api, input.botToken, context);
  const codeChannel = input.codeChannel === true;
  let currentThreadTs = codeChannel ? "" : input.threadTs;
  const hasSessionThread = () => codeChannel || currentThreadTs !== "";
  let threadHasReplies = input.threadHasReplies ?? hasSessionThread();
  let messages: readonly SlackThreadMessage[] = [];
  let refreshInFlight: Promise<void> | undefined;
  const postThreadTs = () => (codeChannel ? input.replyThreadTs?.() : undefined) || currentThreadTs;
  const parseMsg = (raw: Record<string, unknown>) =>
    parseThreadMessage(raw, currentThreadTs, { appId: input.appId, botUserId: input.botUserId });

  const request: SlackHandle["request"] = async (operation, body) => {
    const response = await send(operation, body);
    if (operation === "chat.postMessage" && response.ok === true) {
      const t = body as { readonly channel?: unknown; readonly thread_ts?: unknown };
      if (currentThreadTs && t.channel === input.channelId && t.thread_ts === currentThreadTs) {
        input.onPosted?.();
      }
    }
    return response;
  };

  async function uploadFiles(
    files: readonly FileUpload[],
    options?: SlackUploadFilesOptions,
  ): Promise<SlackUploadFilesResult> {
    const channelId = options?.channelId ?? input.channelId;
    const threadTs = options?.threadTs ?? postThreadTs();
    const result = await uploadSlackFiles(
      files.map((file) => ({
        data:
          file.data instanceof ArrayBuffer ||
          (typeof Blob !== "undefined" && file.data instanceof Blob)
            ? file.data
            : ArrayBuffer.isView(file.data)
              ? new Uint8Array(file.data.buffer, file.data.byteOffset, file.data.byteLength)
              : file.data,
        filename: file.filename,
        snippetType: options?.snippetType,
      })),
      {
        ...apiOptions,
        channelId: channelId || undefined,
        initialComment: options?.initialComment,
        threadTs: slackThreadTsParam(threadTs),
      },
    );
    if (channelId === input.channelId && hasSessionThread() && threadTs === postThreadTs()) {
      input.onPosted?.();
    }
    return result;
  }

  const thread: SlackThread = {
    get recentMessages() {
      return messages;
    },
    async listParticipants() {
      await thread.refresh();
      return [...new Set(messages.flatMap((m) => (m.user && !m.botId ? [m.user] : [])))];
    },
    async post(rawMessage) {
      const message = normalizePostInput(rawMessage);
      const files = message.files ?? [];
      const postBeforeFiles = "blocks" in message || "card" in message || "markdown" in message;
      if (files.length > 0 && !postBeforeFiles) {
        const result = await uploadFiles(files, {
          initialComment: "text" in message ? message.text : undefined,
        });
        if (hasSessionThread()) threadHasReplies = true;
        const id =
          Array.isArray(result.raw.files) && result.raw.files.length > 0
            ? String((result.raw.files[0] as { id?: unknown }).id ?? "")
            : "";
        return { id, raw: result.raw };
      }
      const replyTo = postThreadTs();
      const response = await postSlackMessage(
        buildPostMessageOptions(message, input.channelId, replyTo, apiOptions),
      );
      if (replyTo || codeChannel) input.onPosted?.();
      if (hasSessionThread()) threadHasReplies = true;
      if (!hasSessionThread() && response.id !== currentThreadTs) {
        currentThreadTs = response.id;
        input.onThreadTsChanged?.(response.id);
      }
      if (files.length > 0 && postBeforeFiles) {
        await uploadFiles(files).catch((error) =>
          log.warn("file upload after message post failed", { error }),
        );
      }
      return { id: response.id, raw: response.raw };
    },
    async postEphemeral(userId, rawMessage) {
      const response = await postSlackEphemeral({
        ...buildPostMessageOptions(
          normalizePostInput(rawMessage),
          input.channelId,
          threadHasReplies ? postThreadTs() : "",
          apiOptions,
        ),
        user: userId,
      });
      return { id: response.id, raw: response.raw };
    },
    async postDirectMessage(userId, rawMessage) {
      const open = await request("conversations.open", { users: userId });
      const imChannelId =
        open.ok === true ? (open.channel as { id?: unknown } | undefined)?.id : undefined;
      if (typeof imChannelId !== "string" || !imChannelId) {
        throw new Error(`Slack conversations.open failed: ${open.error ?? "unknown_error"}`);
      }
      const response = await postSlackMessage(
        buildPostMessageOptions(normalizePostInput(rawMessage), imChannelId, "", apiOptions),
      );
      return { id: response.id, raw: response.raw };
    },
    async startTyping(status) {
      if (!input.channelId) return;
      if (codeChannel) {
        await setSlackCodeChannelStatus(request, input.channelId, status ? "processing" : "active");
        return;
      }
      if (!currentThreadTs) return;
      try {
        const normalized = status === undefined ? "" : truncateTypingStatus(status);
        const body: Record<string, unknown> = {
          channel_id: input.channelId,
          status: normalized,
          thread_ts: currentThreadTs,
        };
        if (normalized) body.loading_messages = [normalized];
        const response = await request("assistant.threads.setStatus", body);
        if (response.ok !== true)
          log.warn("assistant.threads.setStatus returned not-ok", { error: response.error });
      } catch (error) {
        logError(log, "startTyping threw — swallowed", error, { channelId: input.channelId });
      }
    },
    refresh() {
      if (refreshInFlight) return refreshInFlight;
      const run = (async () => {
        if (!input.channelId || !currentThreadTs || codeChannel) {
          messages = [];
          return;
        }
        try {
          const res = await fetchSlackThreadReplies({
            ...apiOptions,
            channel: input.channelId,
            limit: THREAD_REFRESH_LIMIT,
            ts: currentThreadTs,
          });
          messages = (res.messages as Record<string, unknown>[]).map(parseMsg);
        } catch (error) {
          logError(log, "refresh threw — swallowed", error, { channelId: input.channelId });
        }
      })().finally(() => {
        if (refreshInFlight === run) refreshInFlight = undefined;
      });
      return (refreshInFlight = run);
    },
    mentionUser: (userId) => `<@${userId}>`,
  };

  threadWindowFetchers.set(thread, async (latest, size) => {
    if (!input.channelId || !currentThreadTs || codeChannel) return undefined;
    let window: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < WINDOW_MAX_PAGES; page += 1) {
      const res = await fetchSlackThreadReplies({
        ...apiOptions,
        channel: input.channelId,
        cursor,
        inclusive: true,
        latest,
        limit: WINDOW_PAGE_SIZE,
        ts: currentThreadTs,
      });
      window = [...window, ...(res.messages as Record<string, unknown>[])].slice(-size);
      cursor = res.nextCursor;
      if (!cursor) return window.map(parseMsg);
    }
    return undefined;
  });

  return {
    slack: {
      channelId: input.channelId,
      codeChannel,
      request,
      teamId: input.teamId,
      get threadTs() {
        return currentThreadTs;
      },
      uploadFiles,
    },
    thread,
  };
}

function normalizePostInput(message: string | CardElement | SlackPostInput): SlackPostInput {
  if (typeof message === "string") return { markdown: message };
  return isCardElement(message) ? { card: message } : message;
}

function buildPostMessageOptions(
  message: SlackPostInput,
  channelId: string,
  threadTs: string,
  apiOptions: SlackApiOptions,
): SlackMessageOptions {
  const base: SlackMessageOptions = {
    ...apiOptions,
    channel: channelId,
    threadTs: slackThreadTsParam(threadTs),
    unfurlLinks: false,
    unfurlMedia: false,
  };
  if ("card" in message) {
    return {
      ...base,
      blocks: cardToBlocks(message.card),
      text: message.fallbackText ?? cardToFallbackText(message.card),
    };
  }
  if ("blocks" in message) {
    return {
      ...base,
      blocks: [...message.blocks],
      ...(message.text !== undefined && { text: message.text }),
    };
  }
  if ("markdown" in message) return { ...base, markdownText: message.markdown };
  return { ...base, text: message.text };
}

function normalizeSlackApiBody(body: unknown): Record<string, unknown> {
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function parseThreadMessage(
  raw: Record<string, unknown>,
  threadRootTs: string,
  identity: { readonly appId: string | undefined; readonly botUserId: string | undefined },
): SlackThreadMessage {
  const text = resolveSlackInboundMrkdwn(typeof raw.text === "string" ? raw.text : "", raw);
  const user = typeof raw.user === "string" ? raw.user : undefined;
  const appId = typeof raw.app_id === "string" ? raw.app_id : undefined;
  return {
    botId: typeof raw.bot_id === "string" ? raw.bot_id : undefined,
    isMe:
      (identity.botUserId !== undefined && user === identity.botUserId) ||
      (identity.appId !== undefined && appId === identity.appId),
    markdown: slackMrkdwnToGfm(text),
    raw,
    text,
    threadTs: typeof raw.thread_ts === "string" ? raw.thread_ts : threadRootTs,
    ts: typeof raw.ts === "string" ? raw.ts : "",
    user,
  };
}
