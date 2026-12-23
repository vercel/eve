import {
  fetchSlackThreadReplies,
  postSlackEphemeral,
  postSlackMessage,
  resolveSlackBotToken as resolveSlackBotTokenPrimitive,
  uploadSlackFiles,
  type SlackFileUpload,
  type SlackMessageOptions,
} from "@chat-adapter/slack/api";
import { isCardElement } from "chat";
import type { CardElement, FileUpload } from "#channels/slack/cards.js";

import { createLogger, logError } from "#context/logging.js";
import { isObject } from "#shared/guards.js";
import { cardToBlocks, cardToFallbackText } from "#channels/slack/blocks.js";
import { resolveSlackInboundMrkdwn } from "#channels/slack/inbound-content.js";
import { slackThreadTsParam } from "#channels/slack/code-channel.js";
import { setSlackSessionStatus, type SlackSessionStatus } from "#channels/slack/session-status.js";
import { truncateTypingStatus } from "#channels/slack/limits.js";
import { slackMrkdwnToGfm } from "#channels/slack/mrkdwn.js";
import { compareSlackTs } from "#channels/slack/thread.js";
import {
  callSlackApiTrackingResponse,
  SLACK_UPLOAD_TIMEOUT_MS,
  slackApiOptions,
  type SlackApiRequestOptions,
  type SlackApiResponse,
  type SlackTransportOptions,
} from "#channels/slack/transport.js";
import type { SlackSessionTarget } from "#channels/slack/types.js";

const log = createLogger("slack.api");
const MISSING_THREAD = Object.freeze({ ok: false, error: "message_not_found" });

/** Slack app installation identity available when eve resolves a bot token. */
export interface SlackBotTokenContext {
  /** Receiving Slack app id (`api_app_id`), when known. */
  readonly appId?: string;
  /** Slack workspace id where the app is installed, when known. */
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

export interface SlackMultiAppIdentity {
  readonly appId: string;
  readonly installationTeamId: string;
}

export function slackMultiAppPrefix(identity: SlackMultiAppIdentity): string {
  return `app:${encodeURIComponent(identity.appId)}:${encodeURIComponent(identity.installationTeamId)}:`;
}

export function ensureSlackMultiAppToken(token: string, identity: SlackMultiAppIdentity): string {
  const prefix = slackMultiAppPrefix(identity);
  return token.startsWith(prefix) ? token : `${prefix}${token}`;
}

export function hasSlackMultiAppPrefix(token: string, identity: SlackMultiAppIdentity): boolean {
  return token.startsWith(slackMultiAppPrefix(identity));
}

export function extractSlackMultiAppPrefix(token: string): string | undefined {
  if (!token.startsWith("app:")) return undefined;
  const second = token.indexOf(":", 4);
  if (second <= 4) return undefined;
  const third = token.indexOf(":", second + 1);
  if (third <= second + 1) return undefined;
  return token.slice(0, third + 1);
}

const SLACK_SPEAKER_SUFFIX_RE = /:speaker:[^:]+$/u;

export function extractSlackSpeakerSuffix(token: string): string | undefined {
  return SLACK_SPEAKER_SUFFIX_RE.exec(token)?.[0];
}

export function hasSlackSpeakerSuffix(token: string, userId: string): boolean {
  return userId.length > 0 && token.endsWith(`:speaker:${encodeURIComponent(userId)}`);
}

export function deriveSlackContinuationToken(input: {
  readonly channelId: string;
  readonly codeChannel?: boolean;
  readonly isDirectMessage?: boolean;
  readonly multiApp?: SlackMultiAppIdentity;
  readonly sessionKey?: "thread" | "speaker" | ((...args: never[]) => unknown);
  readonly threadTs: string;
  readonly userId?: string | null;
}): string {
  let token =
    input.codeChannel === true
      ? slackCodeChannelContinuationToken(input.channelId)
      : slackContinuationToken({ channelId: input.channelId, threadTs: input.threadTs });
  if (
    input.sessionKey === "speaker" &&
    input.codeChannel !== true &&
    input.isDirectMessage !== true &&
    input.userId !== undefined &&
    input.userId !== null &&
    input.userId.length > 0
  ) {
    token = `${token}:speaker:${encodeURIComponent(input.userId)}`;
  }
  if (input.multiApp !== undefined) {
    return ensureSlackMultiAppToken(token, input.multiApp);
  }
  return token;
}

export function slackMultiAppContinuationToken(input: {
  readonly appId: string;
  readonly baseToken: string;
  readonly installationTeamId: string;
}): string {
  return ensureSlackMultiAppToken(input.baseToken, {
    appId: input.appId,
    installationTeamId: input.installationTeamId,
  });
}

const SLACK_THREADLESS_SUFFIX_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|key-[0-9a-f]{32})$/iu;

export function isSlackThreadlessPlaceholderToken(
  token: string,
  channelId: string,
  prefix = "",
): boolean {
  const head = `${prefix}${channelId}:`;
  return token.startsWith(head) && SLACK_THREADLESS_SUFFIX_RE.test(token.slice(head.length));
}

export function slackSessionTargetOf(
  slack: Pick<SlackHandle, "channelId" | "codeChannel" | "threadTs">,
): SlackSessionTarget {
  return slack.codeChannel
    ? { channelId: slack.channelId, codeChannel: true }
    : { channelId: slack.channelId, threadTs: slack.threadTs };
}

export function slackSessionToken(target: SlackSessionTarget): string {
  if (target.continuationToken !== undefined && target.continuationToken.length > 0) {
    return target.continuationToken;
  }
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

export type { SlackApiResponse };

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
  readonly signal?: AbortSignal;
}): Promise<SlackApiResponse> {
  return callSlackApiTrackingResponse(
    input.operation,
    normalizeSlackApiBody(input.body),
    slackApiOptions(
      input.api,
      () => resolveSlackBotToken(input.botToken, input.context),
      input.signal !== undefined ? { signal: input.signal } : undefined,
    ),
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

/** Controls the link and media previews Slack adds to a posted message. */
export interface SlackUnfurlOptions {
  /** Allow previews of links. Defaults to false. */
  readonly unfurlLinks?: boolean;
  /** Allow previews of media links. Defaults to false. */
  readonly unfurlMedia?: boolean;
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
 * Every variant also accepts an optional `files` field. When posting a
 * message with {@link SlackThread.post}, the unfurl options override channel
 * defaults. They do not apply to file upload comments or ephemeral messages.
 */
export type SlackPostInput = SlackPostWithFiles &
  SlackUnfurlOptions &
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
   * Shares {@link refresh} semantics: it observes the thread starter and at
   * most 50 recent messages (up to 12 pages), and refresh failures are logged
   * and swallowed, so the returned list may be empty or stale.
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
   * Fetch replies in this thread into {@link recentMessages} via
   * `conversations.replies` (newest 50 messages across up to 12 pages).
   * Overlapping calls share one request. Failures are logged and swallowed
   * without discarding previously loaded messages.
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
  /** Receiving Slack app id (`api_app_id`), when known. */
  readonly appId?: string;
  /** Slack channel id. */
  readonly channelId: string;
  /**
   * Slack thread root ts (or the message ts when not in a thread). Empty in a
   * code channel, which is one session across its threads.
   */
  readonly threadTs: string;
  /** Whether the session serves a Slack code channel. */
  readonly codeChannel: boolean;
  /** Slack workspace id where the app is installed, when known. */
  readonly installationTeamId?: string;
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
  /** Receiving Slack app id (`api_app_id`), when known. */
  readonly appId?: string;
  /** Slack workspace id where the app is installed, when known. */
  readonly installationTeamId?: string;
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
  readonly appId?: string;
  readonly botToken: SlackBotToken | undefined;
  readonly installationTeamId?: string;
  readonly teamId: string | undefined;
}): SlackWorkspaceHandle {
  return {
    ...(input.appId !== undefined && { appId: input.appId }),
    installationTeamId: input.installationTeamId,
    teamId: input.teamId,
    request: createSlackRequester(input.api, input.botToken, {
      ...(input.appId !== undefined && { appId: input.appId }),
      teamId: input.installationTeamId,
    }),
  };
}

interface SlackBinding {
  readonly thread: SlackThread;
  readonly slack: SlackHandle;
}

export const THREAD_REFRESH_LIMIT = 50;
const THREAD_PAGE_SIZE = 200;
const THREAD_MAX_PAGES = 12;
const THREAD_CACHE_MAX_ENTRIES = 200;
const THREAD_CACHE_TTL_MS = 10 * 60 * 1000;

export interface SlackThreadCacheEntry {
  readonly starterUser?: string;
  readonly windowStartTs: string;
}

export interface SlackThreadCache {
  delete(key: string): void;
  get(key: string): SlackThreadCacheEntry | undefined;
  set(key: string, entry: SlackThreadCacheEntry): void;
}

export function slackThreadCacheKey(
  teamId: string | undefined,
  channelId: string,
  threadTs: string,
  appId?: string,
): string {
  return `${appId ?? ""}:${teamId ?? ""}:${channelId}:${threadTs}`;
}

export function createSlackThreadCache(options?: {
  readonly maxEntries?: number;
  readonly now?: () => number;
  readonly ttlMs?: number;
}): SlackThreadCache {
  const maxEntries = options?.maxEntries ?? THREAD_CACHE_MAX_ENTRIES;
  const ttlMs = options?.ttlMs ?? THREAD_CACHE_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<
    string,
    { readonly entry: SlackThreadCacheEntry; readonly expiresAt: number }
  >();

  return {
    delete(key) {
      entries.delete(key);
    },
    get(key) {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      if (hit.expiresAt <= now()) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, hit);
      return hit.entry;
    },
    set(key, entry) {
      const existing = entries.get(key);
      if (
        existing !== undefined &&
        existing.expiresAt > now() &&
        compareSlackTs(entry.windowStartTs, existing.entry.windowStartTs) <= 0
      ) {
        return;
      }
      entries.delete(key);
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      const starterUser = entry.starterUser ?? existing?.entry.starterUser;
      entries.set(key, {
        entry: {
          ...(starterUser !== undefined && { starterUser }),
          windowStartTs: entry.windowStartTs,
        },
        expiresAt: now() + ttlMs,
      });
    },
  };
}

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

type FileInfoFetcher = (fileId: string) => Promise<Record<string, unknown> | undefined>;

const fileInfoFetchers = new WeakMap<SlackThread, FileInfoFetcher>();

export async function fetchSlackFileInfo(
  thread: SlackThread,
  fileId: string,
): Promise<Record<string, unknown> | undefined> {
  return await fileInfoFetchers.get(thread)?.(fileId);
}

export function buildSlackBinding(input: {
  readonly api?: SlackTransportOptions;
  readonly appId?: string;
  readonly botToken: SlackBotToken | undefined;
  readonly botUserId?: string;
  readonly channelId: string;
  readonly threadTs: string;
  readonly codeChannel?: boolean;
  readonly replyThreadTs?: () => string | undefined;
  readonly threadHasReplies?: boolean;
  readonly installationTeamId?: string;
  readonly teamId: string | undefined;
  readonly onThreadTsChanged?: (ts: string) => void;
  readonly onSessionStatus?: (status: SlackSessionStatus) => void;
  readonly threadRootGone?: () => Promise<boolean>;
  readonly onPosted?: () => void;
  readonly threadCache?: SlackThreadCache;
  readonly unfurls?: SlackUnfurlOptions;
}): SlackBinding {
  const context: SlackBotTokenContext = {
    ...(input.appId !== undefined && { appId: input.appId }),
    teamId: input.installationTeamId,
  };
  const token = () => resolveSlackBotToken(input.botToken, context);
  const apiOptions = slackApiOptions(input.api, token);
  const send = createSlackRequester(input.api, input.botToken, context);
  let messages: readonly SlackThreadMessage[] = [];
  let threadStarterUser: string | undefined;
  const codeChannel = input.codeChannel === true;
  let currentThreadTs = codeChannel ? "" : input.threadTs;
  const hasSessionThread = () => codeChannel || currentThreadTs !== "";
  let threadHasReplies = input.threadHasReplies ?? hasSessionThread();
  let refreshInFlight: Promise<void> | undefined;

  function postThreadTs(): string {
    const replyThreadTs = codeChannel ? input.replyThreadTs?.() : undefined;
    return replyThreadTs || currentThreadTs;
  }

  function targetsThread(channelId: unknown, threadTs: unknown): boolean {
    return currentThreadTs !== "" && channelId === input.channelId && threadTs === currentThreadTs;
  }

  function recordThreadPost(
    operation: "chat.postMessage" | "files.completeUploadExternal",
    response: SlackApiResponse,
  ): void {
    if (!response.ok) return;
    const posted =
      operation === "files.completeUploadExternal"
        ? Array.isArray(response.files) && response.files.length > 0
        : isObject(response.message) && response.message.thread_ts === currentThreadTs;
    if (posted) input.onPosted?.();
  }

  const request: SlackHandle["request"] = async (operation, body) => {
    const upload = operation === "files.completeUploadExternal";
    if (
      (!upload && operation !== "chat.postMessage") ||
      !isObject(body) ||
      !targetsThread(upload ? body.channel_id : body.channel, body.thread_ts)
    ) {
      return send(operation, body);
    }
    if (await input.threadRootGone?.()) return MISSING_THREAD;
    const response = await send(operation, body);
    recordThreadPost(operation, response);
    return response;
  };

  function handleMessageTs(ts: string): void {
    if (hasSessionThread() || ts === currentThreadTs) return;
    currentThreadTs = ts;
    input.onThreadTsChanged?.(ts);
  }

  async function uploadFiles(
    files: readonly FileUpload[],
    options?: SlackUploadFilesOptions,
  ): Promise<SlackUploadFilesResult> {
    const channelId = options?.channelId ?? input.channelId;
    const threadTs = options?.threadTs ?? postThreadTs();
    const bound = files.length > 0 && targetsThread(channelId, threadTs);
    if (bound && (await input.threadRootGone?.())) return { fileIds: [], raw: MISSING_THREAD };
    const uploads = files.map((file) => toSlackFileUpload(file, options?.snippetType));
    const result = await uploadSlackFiles(uploads, {
      ...slackApiOptions(input.api, token, { timeoutMs: SLACK_UPLOAD_TIMEOUT_MS }),
      channelId: channelId || undefined,
      initialComment: options?.initialComment,
      threadTs: slackThreadTsParam(threadTs),
    });
    if (bound) recordThreadPost("files.completeUploadExternal", result.raw);
    return result;
  }

  async function fetchThreadPages(options: {
    readonly latest?: string;
    readonly oldest?: string;
    readonly size: number;
    readonly allowPartial?: boolean;
    readonly keepPartialOnError?: boolean;
  }): Promise<
    | {
        readonly complete: boolean;
        readonly hadError: boolean;
        readonly messages: readonly SlackThreadMessage[];
        readonly starterUser: string | undefined;
        readonly totalSeen: number;
      }
    | undefined
  > {
    if (!input.channelId || !currentThreadTs || codeChannel) {
      return undefined;
    }
    let window: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    let hadError = false;
    let starterUser: string | undefined;
    let totalSeen = 0;
    const inclusive =
      options.latest !== undefined || options.oldest !== undefined ? true : undefined;
    for (let page = 0; page < THREAD_MAX_PAGES; page += 1) {
      let response: Awaited<ReturnType<typeof fetchSlackThreadReplies>>;
      try {
        response = await fetchSlackThreadReplies({
          ...apiOptions,
          channel: input.channelId,
          cursor,
          inclusive,
          latest: options.latest,
          limit: THREAD_PAGE_SIZE,
          oldest: options.oldest,
          ts: currentThreadTs,
        });
      } catch (error) {
        if (options.allowPartial && window.length > 0 && options.keepPartialOnError === true) {
          logError(log, "refresh page threw — keeping partial window", error, {
            channelId: input.channelId,
            page,
          });
          hadError = true;
          break;
        }
        throw error;
      }
      const pageMessages = response.messages as Record<string, unknown>[];
      if (starterUser === undefined) {
        starterUser = findHumanThreadStarter(pageMessages, currentThreadTs);
      }
      const relevant =
        options.oldest === undefined
          ? pageMessages
          : pageMessages.filter(
              (raw) => typeof raw.ts === "string" && compareSlackTs(raw.ts, options.oldest!) >= 0,
            );
      totalSeen += relevant.length;
      window = [...window, ...relevant].slice(-options.size);
      cursor = response.nextCursor;
      if (cursor === undefined || cursor === "") {
        return {
          complete: true,
          hadError: false,
          messages: parseThreadWindow(window),
          starterUser,
          totalSeen,
        };
      }
    }
    if (!options.allowPartial) return undefined;
    return {
      complete: false,
      hadError,
      messages: parseThreadWindow(window),
      starterUser,
      totalSeen,
    };
  }

  function parseThreadWindow(window: readonly Record<string, unknown>[]): SlackThreadMessage[] {
    return window.map((raw) =>
      parseThreadMessage(raw, currentThreadTs, {
        appId: input.appId,
        botUserId: input.botUserId,
      }),
    );
  }

  function refreshMessages(): Promise<void> {
    if (refreshInFlight !== undefined) return refreshInFlight;

    async function fetchAndReplace(): Promise<void> {
      if (!input.channelId || !currentThreadTs || codeChannel) {
        messages = [];
        threadStarterUser = undefined;
        return;
      }
      const cacheKey = slackThreadCacheKey(
        input.installationTeamId ?? input.teamId,
        input.channelId,
        currentThreadTs,
        input.appId,
      );
      const cached = input.threadCache?.get(cacheKey);
      const cachedStartTs = cached?.windowStartTs;
      try {
        let fetched = await fetchThreadPages({
          allowPartial: true,
          keepPartialOnError: messages.length === 0 && cachedStartTs === undefined,
          oldest: cachedStartTs,
          size: THREAD_REFRESH_LIMIT,
        });
        if (fetched === undefined) return;
        if (cachedStartTs !== undefined && fetched.messages.length < THREAD_REFRESH_LIMIT) {
          input.threadCache?.delete(cacheKey);
          try {
            const backfill = await fetchThreadPages({
              allowPartial: false,
              keepPartialOnError: false,
              size: THREAD_REFRESH_LIMIT,
            });
            if (backfill !== undefined && backfill.complete && !backfill.hadError) {
              fetched = backfill;
            }
          } catch (error) {
            logError(log, "refresh backfill threw — keeping cursor window", error, {
              channelId: input.channelId,
            });
          }
        }
        messages = fetched.messages;
        const resolvedStarter = fetched.starterUser ?? cached?.starterUser;
        if (resolvedStarter !== undefined) {
          threadStarterUser = resolvedStarter;
        }
        if (
          fetched.complete &&
          !fetched.hadError &&
          input.threadCache !== undefined &&
          fetched.messages.length === THREAD_REFRESH_LIMIT &&
          (cachedStartTs !== undefined || fetched.totalSeen > THREAD_REFRESH_LIMIT)
        ) {
          const windowStartTs = fetched.messages[0]?.ts;
          if (windowStartTs !== undefined && windowStartTs.length > 0) {
            input.threadCache.set(cacheKey, {
              ...(resolvedStarter !== undefined && { starterUser: resolvedStarter }),
              windowStartTs,
            });
          }
        }
      } catch (error) {
        logError(log, "refresh threw — swallowed", error, { channelId: input.channelId });
      }
    }

    const refresh = fetchAndReplace().finally(() => {
      if (refreshInFlight === refresh) {
        refreshInFlight = undefined;
      }
    });
    refreshInFlight = refresh;
    return refresh;
  }

  async function fetchWindow(
    latest: string,
    size: number,
  ): Promise<readonly SlackThreadMessage[] | undefined> {
    const result = await fetchThreadPages({ latest, size });
    return result?.messages;
  }

  async function fetchFileInfo(fileId: string): Promise<Record<string, unknown>> {
    const response = await send("files.info", { file: fileId });
    if (response.ok !== true) {
      throw new Error(`Slack files.info failed: ${response.error ?? "unknown_error"}`);
    }
    if (!isObject(response.file)) {
      throw new Error("Slack files.info returned no file.");
    }
    return response.file;
  }

  const thread: SlackThread = {
    get recentMessages() {
      return messages;
    },
    async listParticipants() {
      await thread.refresh();
      const participants = new Set<string>();
      if (threadStarterUser !== undefined) {
        participants.add(threadStarterUser);
      }
      for (const message of messages) {
        if (message.user !== undefined && message.botId === undefined) {
          participants.add(message.user);
        }
      }
      return [...participants];
    },
    async post(rawMessage) {
      const message = normalizePostInput(rawMessage);
      const files = message.files ?? [];
      const hasStructured = "blocks" in message || "card" in message;
      const shouldPostBeforeFiles = hasStructured || "markdown" in message;

      if (files.length > 0 && !shouldPostBeforeFiles) {
        const comment = "text" in message ? message.text : undefined;
        const result = await uploadFiles(files, { initialComment: comment });
        if (result.raw.ok && hasSessionThread()) threadHasReplies = true;
        const id =
          Array.isArray(result.raw.files) && result.raw.files.length > 0
            ? String((result.raw.files[0] as { id?: unknown }).id ?? "")
            : "";
        return { id, raw: result.raw };
      }

      const replyTo = postThreadTs();
      if (currentThreadTs && (await input.threadRootGone?.()))
        return { id: "", raw: MISSING_THREAD };
      const response = await postSlackMessage(
        buildPostMessageOptions(message, input.channelId, replyTo, apiOptions, {
          unfurlLinks: message.unfurlLinks ?? input.unfurls?.unfurlLinks,
          unfurlMedia: message.unfurlMedia ?? input.unfurls?.unfurlMedia,
        }),
      );
      const id = response.id;
      if (currentThreadTs) recordThreadPost("chat.postMessage", response.raw);
      if (hasSessionThread()) threadHasReplies = true;
      handleMessageTs(id);

      if (files.length > 0 && shouldPostBeforeFiles) {
        try {
          await uploadFiles(files);
        } catch (error) {
          log.warn("file upload after message post failed", { error });
        }
      }
      return { id, raw: response.raw };
    },
    async postEphemeral(userId, rawMessage) {
      const message = normalizePostInput(rawMessage);
      const threadTs = threadHasReplies ? postThreadTs() : "";
      const response = await postSlackEphemeral({
        ...buildPostMessageOptions(message, input.channelId, threadTs, apiOptions),
        user: userId,
      });
      return { id: response.id, raw: response.raw };
    },
    async postDirectMessage(userId, rawMessage) {
      const open = await request("conversations.open", { users: userId });
      const imChannelId =
        open.ok === true ? (open.channel as { id?: unknown } | undefined)?.id : undefined;
      if (typeof imChannelId !== "string" || imChannelId.length === 0) {
        throw new Error(`Slack conversations.open failed: ${open.error ?? "unknown_error"}`);
      }
      const message = normalizePostInput(rawMessage);
      const response = await postSlackMessage(
        buildPostMessageOptions(message, imChannelId, "", apiOptions),
      );
      return { id: response.id, raw: response.raw };
    },
    async startTyping(status) {
      if (!input.channelId) return;
      if (codeChannel) {
        const nextStatus: SlackSessionStatus = status ? "processing" : "active";
        const result = await setSlackSessionStatus(
          {
            channelId: input.channelId,
            codeChannel: true,
            request,
            teamId: input.teamId,
            threadTs: "",
          },
          nextStatus,
          input.installationTeamId ?? input.teamId,
        );
        if (result === "ok") input.onSessionStatus?.(nextStatus);
        return;
      }
      if (!currentThreadTs) return;
      try {
        const normalizedStatus = status === undefined ? "" : truncateTypingStatus(status);
        const body: Record<string, unknown> = {
          channel_id: input.channelId,
          thread_ts: currentThreadTs,
          status: normalizedStatus,
        };
        if (normalizedStatus.length > 0) {
          body.loading_messages = [normalizedStatus];
        }
        const response = await request("assistant.threads.setStatus", body);
        if (response.ok !== true) {
          log.warn("assistant.threads.setStatus returned not-ok", {
            error: response.error,
          });
        }
      } catch (error) {
        logError(log, "startTyping threw — swallowed", error, { channelId: input.channelId });
      }
    },
    refresh() {
      return refreshMessages();
    },
    mentionUser(userId) {
      return `<@${userId}>`;
    },
  };

  const slack: SlackHandle = {
    ...(input.appId !== undefined && { appId: input.appId }),
    channelId: input.channelId,
    get threadTs() {
      return currentThreadTs;
    },
    codeChannel,
    installationTeamId: input.installationTeamId,
    teamId: input.teamId,
    request,
    uploadFiles,
  };

  threadWindowFetchers.set(thread, fetchWindow);
  fileInfoFetchers.set(thread, fetchFileInfo);
  return { thread, slack };
}

function normalizePostInput(message: string | CardElement | SlackPostInput): SlackPostInput {
  if (typeof message === "string") return { markdown: message };
  if (isCardElement(message)) return { card: message };
  return message;
}

function buildPostMessageOptions(
  message: SlackPostInput,
  channelId: string,
  threadTs: string,
  apiOptions: SlackApiRequestOptions,
  unfurls?: {
    readonly unfurlLinks: boolean | undefined;
    readonly unfurlMedia: boolean | undefined;
  },
): SlackMessageOptions {
  const base: SlackMessageOptions = {
    ...apiOptions,
    channel: channelId,
    threadTs: slackThreadTsParam(threadTs),
    unfurlLinks: unfurls?.unfurlLinks ?? false,
    unfurlMedia: unfurls?.unfurlMedia ?? false,
  };

  if ("card" in message) {
    base.blocks = cardToBlocks(message.card);
    base.text = message.fallbackText ?? cardToFallbackText(message.card);
    return base;
  }
  if ("blocks" in message) {
    base.blocks = [...message.blocks];
    if (message.text !== undefined) base.text = message.text;
    return base;
  }
  if ("markdown" in message) {
    base.markdownText = message.markdown;
    return base;
  }
  base.text = message.text;
  return base;
}

function findHumanThreadStarter(
  pageMessages: readonly Record<string, unknown>[],
  threadRootTs: string,
): string | undefined {
  for (const raw of pageMessages) {
    if (raw.ts !== threadRootTs) continue;
    if (typeof raw.user === "string" && raw.bot_id === undefined) {
      return raw.user;
    }
    return undefined;
  }
  return undefined;
}

function normalizeSlackApiBody(body: unknown): Record<string, unknown> {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  return {};
}

function toSlackFileUpload(file: FileUpload, snippetType?: string): SlackFileUpload {
  return {
    data: normalizeFileData(file.data),
    filename: file.filename,
    snippetType,
  };
}

function normalizeFileData(data: FileUpload["data"]): SlackFileUpload["data"] {
  if (data instanceof ArrayBuffer) return data;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data;
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return data;
}

function parseThreadMessage(
  raw: Record<string, unknown>,
  threadRootTs: string,
  identity: {
    readonly appId: string | undefined;
    readonly botUserId: string | undefined;
  },
): SlackThreadMessage {
  const topLevelText = typeof raw.text === "string" ? raw.text : "";
  const text = resolveSlackInboundMrkdwn(topLevelText, raw);
  const ts = typeof raw.ts === "string" ? raw.ts : "";
  const threadTs = typeof raw.thread_ts === "string" ? raw.thread_ts : threadRootTs;
  const user = typeof raw.user === "string" ? raw.user : undefined;
  const botId = typeof raw.bot_id === "string" ? raw.bot_id : undefined;
  const appId = typeof raw.app_id === "string" ? raw.app_id : undefined;
  const isMe =
    (identity.botUserId !== undefined && user === identity.botUserId) ||
    (identity.appId !== undefined && appId === identity.appId);
  return {
    text,
    markdown: slackMrkdwnToGfm(text),
    user,
    botId,
    ts,
    threadTs,
    isMe,
    raw,
  };
}
