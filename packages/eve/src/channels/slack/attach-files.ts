import { posix } from "node:path";

import { isChannel } from "#channel/instrumentation.js";
import { getLiveChannelState } from "#channel/live-channel-state.js";
import { callSlackApi, type SlackApiResponse } from "#channels/slack/api.js";
import { markTypingCleared } from "#channels/slack/thread-status.js";
import {
  SLACK_UPLOAD_TIMEOUT_MS,
  waitWithSignal,
  type SlackTransportOptions,
} from "#channels/slack/transport.js";
import type {
  SlackChannel,
  SlackChannelCredentials,
  SlackChannelState,
  SlackInstrumentationMetadata,
} from "#channels/slack/types.js";
import type { DynamicContext, DynamicSentinel } from "#dynamic/definition.js";
import {
  isCanonicalSandboxPath,
  resolveCanonicalWorkspaceFileFastPath,
  runInternalCommand,
} from "#sandbox/runtime/internal-shell.js";
import { isObject } from "#shared/guards.js";
import type { SandboxEnvironment, SandboxSession } from "#shared/sandbox-session.js";
import { shellQuote } from "#shared/shell-quote.js";
import { defineTool, type ToolContext } from "#tools/definition.js";
import { defineDynamic, type DynamicToolResult } from "#tools/dynamic.js";
import { defineJsonSchema } from "#tools/schema.js";

const DEFAULT_MAX_UPLOAD_FILES = 5;
const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAXIMUM_FILENAME_LENGTH = 120;
const UNSAFE_FILENAME_CHARACTERS = /[/\\\p{Cc}\p{Cf}]/u;
const UNSAFE_PATH_CHARACTERS = /\p{Cc}/u;
const IMAGE_FILENAME = /\.(?:png|jpe?g|gif|webp)$/iu;
const DELIVERY_CHECK_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000] as const;
const MAXIMUM_DELIVERY_CHECK_PAGES = 5;

const TRUSTED_SLACK_UPLOAD_HOSTS = new Set([
  "files.slack.com",
  "slack-files.com",
  "files.slack-gov.com",
  "slack-files-gov.com",
]);

const PERMANENT_DELIVERY_CHECK_ERRORS = new Set([
  "missing_scope",
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "account_inactive",
  "channel_not_found",
  "not_in_channel",
  "thread_not_found",
  "is_archived",
  "invalid_arguments",
  "ratelimited",
]);

const UNCERTAIN_COMPLETION_ERRORS = new Set([
  "internal_error",
  "service_unavailable",
  "request_timeout",
  "fatal_error",
]);

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MiB`;
  }
  if (bytes >= 1024) {
    return `${Math.round((bytes / 1024) * 10) / 10} KiB`;
  }
  return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
}

function createDefaultToolDescription(maxFiles: number, maxBytes: number): string {
  return `Attach one to ${maxFiles} files from this conversation's sandbox workspace to this Slack conversation, where your reply goes. Any file type works: CSV, JSON, text, images, PDFs, archives. Write the file inside the sandbox workspace first, then pass its path; a file you only describe never reaches the conversation. Files in one call post together as one message, in order, totaling at most ${formatByteLimit(maxBytes)}. Give each file a clear name with the right extension so Slack can preview it, and alt_text only for images (PNG, JPEG, GIF, or WebP). Everyone in the conversation can open what you attach. Keep your written reply brief without repeating the file's contents. If success is false, report what went wrong and do not claim the files were attached.`;
}

interface SlackChannelAttachRuntime {
  readonly api: SlackTransportOptions | undefined;
  readonly credentials: SlackChannelCredentials | undefined;
}

function resolveUploadLimit(value: number | undefined, ceiling: number, name: string): number {
  if (value === undefined) return ceiling;
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
    throw new RangeError(`${name} must be an integer between 1 and ${ceiling}.`);
  }
  return value;
}

const channelAttachRuntimes = new WeakMap<SlackChannel, SlackChannelAttachRuntime>();

export function registerSlackChannelAttachRuntime(
  channel: SlackChannel,
  runtime: SlackChannelAttachRuntime,
): void {
  channelAttachRuntimes.set(channel, runtime);
}

/** One sandbox workspace file requested for upload to a Slack conversation. */
export interface SlackAttachFileInput {
  /** Path of the file inside the conversation's sandbox workspace, such as `/workspace/report.csv`. */
  readonly path: string;
  /** Optional display filename shown in Slack. Defaults to the path's basename, preserving extension. */
  readonly filename?: string;
  /** Optional screen-reader description, allowed only for PNG, JPEG, GIF, or WebP images. */
  readonly altText?: string;
}

/** Options for {@link attachSlackFiles}. */
export interface SlackAttachFilesOptions {
  /** Sandbox environment to resolve through `ctx.getSandbox(sandbox)`. Omit to use the default sandbox. */
  readonly sandbox?: SandboxEnvironment<object | undefined, SandboxSession>;
  /** Maximum files accepted in one call (1 to 5). Defaults to `5`. */
  readonly maxFiles?: number;
  /** Maximum cumulative bytes accepted in one call (1 to 25 MiB). Defaults to 25 MiB. */
  readonly maxBytes?: number;
  /** Optional guard run after reading sandbox files and immediately before uploading to Slack. */
  readonly beforeUpload?: () => void | Promise<void>;
}

/** Outcome returned by {@link attachSlackFiles} and the tool built by {@link slackAttachFilesTool}. */
export type SlackAttachFilesResult =
  | { readonly success: true; readonly attached: readonly string[] }
  | { readonly success: false; readonly error: string };

/** Options for {@link slackAttachFilesTool}. */
export interface SlackAttachFilesToolOptions {
  /** Sandbox environment passed to `ctx.getSandbox(sandbox)`. Omit to use the default sandbox. */
  readonly sandbox?: SandboxEnvironment<object | undefined, SandboxSession>;
  /** Custom tool description shown to the model. */
  readonly description?: string;
  /** Optional per-turn gate evaluated alongside Slack channel and destination verification. */
  readonly enabled?: (ctx: DynamicContext) => boolean | Promise<boolean>;
  /** Optional guard invoked before reading sandbox files and again right before uploading to Slack. */
  readonly beforeAttach?: (ctx: ToolContext) => void | Promise<void>;
  /** Maximum files accepted in one tool call (1 to 5). Defaults to `5`. */
  readonly maxFiles?: number;
  /** Maximum cumulative bytes accepted in one tool call (1 to 25 MiB). Defaults to 25 MiB. */
  readonly maxBytes?: number;
}

interface AttachFilesToolInput {
  readonly files: readonly {
    readonly path: string;
    readonly filename?: string;
    readonly alt_text?: string;
  }[];
}

interface SlackFileDestination {
  readonly appId?: string;
  readonly channelId: string;
  readonly codeChannel: boolean;
  readonly postedInThread: boolean;
  readonly threadTs?: string;
  readonly teamId?: string;
}

interface LiveSlackState {
  readonly persist: () => void;
  readonly state: SlackChannelState;
}

interface ValidatedFileRequest {
  readonly path: string;
  readonly filename: string;
  readonly altText?: string;
}

interface PreparedFileUpload {
  readonly filename: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly altText?: string;
}

type WorkspaceFileRead =
  | { readonly status: "read"; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly status: "outside_workspace" }
  | { readonly status: "not_regular_file" }
  | { readonly status: "missing" }
  | { readonly status: "empty" }
  | { readonly status: "too_large" };

type DeliveryCheck =
  | { readonly status: "delivered" }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly error?: string };

function isPlainFilename(name: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed.length >= 1 &&
    trimmed.length <= MAXIMUM_FILENAME_LENGTH &&
    trimmed !== "." &&
    trimmed !== ".." &&
    !UNSAFE_FILENAME_CHARACTERS.test(trimmed)
  );
}

function fileExtension(name: string): string {
  const base = posix.basename(name);
  const dot = base.lastIndexOf(".");
  return dot <= 0 || dot === base.length - 1 ? "" : base.slice(dot + 1).toLowerCase();
}

function isImageFilename(name: string): boolean {
  return IMAGE_FILENAME.test(name);
}

function resolveUploadFilename(filePath: string, filename: string | undefined): string | null {
  const raw = (filename ?? posix.basename(filePath)).trim();
  if (!isPlainFilename(raw)) return null;
  const sourceExtension = fileExtension(filePath);
  if (sourceExtension && !fileExtension(raw)) {
    const suffix = `.${sourceExtension}`;
    const maxStemLength = MAXIMUM_FILENAME_LENGTH - suffix.length;
    if (maxStemLength < 1) return raw;
    const candidate = `${raw.slice(0, maxStemLength).trimEnd()}${suffix}`;
    return isPlainFilename(candidate) ? candidate : raw;
  }
  return raw;
}

function resolveSlackDestination(
  metadata: SlackInstrumentationMetadata | undefined,
): SlackFileDestination | null {
  if (!metadata || typeof metadata.channelId !== "string" || metadata.channelId === "") {
    return null;
  }
  const appId =
    typeof metadata.appId === "string" && metadata.appId !== "" ? metadata.appId : undefined;
  const teamId =
    typeof metadata.installationTeamId === "string" && metadata.installationTeamId !== ""
      ? metadata.installationTeamId
      : typeof metadata.teamId === "string" && metadata.teamId !== ""
        ? metadata.teamId
        : undefined;
  if (metadata.codeChannel === true) {
    const replyThreadTs =
      typeof metadata.replyThreadTs === "string" && metadata.replyThreadTs !== ""
        ? metadata.replyThreadTs
        : undefined;
    return {
      ...(appId !== undefined && { appId }),
      channelId: metadata.channelId,
      codeChannel: true,
      postedInThread: false,
      ...(replyThreadTs !== undefined && { threadTs: replyThreadTs }),
      ...(teamId !== undefined && { teamId }),
    };
  }
  if (typeof metadata.threadTs !== "string" || metadata.threadTs === "") {
    return null;
  }
  return {
    ...(appId !== undefined && { appId }),
    channelId: metadata.channelId,
    codeChannel: false,
    postedInThread: metadata.postedInThread === true,
    threadTs: metadata.threadTs,
    ...(teamId !== undefined && { teamId }),
  };
}

function isStrictlyInsideRoot(resolved: string, root: string): boolean {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return resolved.startsWith(prefix) && resolved.length > prefix.length;
}

function isLosslessCanonicalPath(path: string): boolean {
  return (
    path !== "/" && !path.includes("\uFFFD") && path.isWellFormed() && isCanonicalSandboxPath(path)
  );
}

function validateCanonicalWorkspacePaths(
  canonicalRoot: string | undefined,
  canonicalTarget: string | undefined,
):
  | { readonly status: "ok"; readonly canonicalPath: string }
  | { readonly status: "outside_workspace" } {
  if (
    !canonicalRoot ||
    !canonicalTarget ||
    !isLosslessCanonicalPath(canonicalRoot) ||
    !isLosslessCanonicalPath(canonicalTarget) ||
    !isStrictlyInsideRoot(canonicalTarget, canonicalRoot)
  ) {
    return { status: "outside_workspace" };
  }
  return { status: "ok", canonicalPath: canonicalTarget };
}

async function verifyCanonicalWorkspaceFile(
  sandbox: Pick<SandboxSession, "resolvePath" | "run">,
  resolvedPath: string,
  signal: AbortSignal,
): Promise<
  | { readonly status: "ok"; readonly canonicalPath: string }
  | { readonly status: "outside_workspace" | "not_regular_file" | "missing" }
> {
  const root = posix.normalize(sandbox.resolvePath("."));
  if (!isLosslessCanonicalPath(root)) {
    return { status: "outside_workspace" };
  }
  const fast = await resolveCanonicalWorkspaceFileFastPath(sandbox, {
    path: resolvedPath,
    root,
    signal,
  });
  if (fast !== undefined) {
    if (fast.status !== "ok") return { status: fast.status };
    return validateCanonicalWorkspacePaths(fast.canonicalRoot, fast.canonicalTarget);
  }
  const command = [
    `if ! IFS= read -r -d '' _eve_root < <(realpath -e -z -- ${shellQuote(root)} 2>/dev/null) || [ -z "$_eve_root" ]; then exit 10; fi`,
    `if ! IFS= read -r -d '' _eve_target < <(realpath -e -z -- ${shellQuote(resolvedPath)} 2>/dev/null) || [ -z "$_eve_target" ]; then exit 11; fi`,
    'if [ ! -d "$_eve_root" ] || [ "$_eve_root" = "/" ]; then exit 10; fi',
    'if [ ! -f "$_eve_target" ] || [ -L "$_eve_target" ]; then exit 12; fi',
    'printf \'%s\\0%s\\0\' "$_eve_root" "$_eve_target"',
  ].join("\n");

  const result = await runInternalCommand(sandbox, { command, readOnly: true, signal });
  if (result.exitCode === 11) return { status: "missing" };
  if (result.exitCode === 12) return { status: "not_regular_file" };
  if (result.exitCode !== 0) return { status: "outside_workspace" };

  const parts = result.stdout.split("\0");
  if (parts.length !== 3 || parts[2] !== "") {
    return { status: "outside_workspace" };
  }
  return validateCanonicalWorkspacePaths(parts[0], parts[1]);
}

async function readWorkspaceFile(
  sandbox: Pick<SandboxSession, "readFile" | "resolvePath" | "run">,
  filePath: string,
  limit: number,
  signal: AbortSignal,
): Promise<WorkspaceFileRead> {
  const root = posix.normalize(sandbox.resolvePath("."));
  const resolved = posix.normalize(sandbox.resolvePath(filePath));
  if (
    !isLosslessCanonicalPath(root) ||
    !isLosslessCanonicalPath(resolved) ||
    !isStrictlyInsideRoot(resolved, root)
  ) {
    return { status: "outside_workspace" };
  }

  const canonical = await verifyCanonicalWorkspaceFile(sandbox, resolved, signal);
  if (canonical.status !== "ok") return { status: canonical.status };

  const stream = await sandbox.readFile({ path: canonical.canonicalPath, signal });
  if (!stream) return { status: "missing" };

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return { status: "too_large" };
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }

  if (size === 0) return { status: "empty" };

  const bytes = new Uint8Array(new ArrayBuffer(size));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: "read", bytes };
}

function allowedCustomOrigins(api: SlackTransportOptions | undefined): Set<string> {
  const origins = new Set<string>();
  for (const candidate of [api?.apiBaseUrl, api?.fileBaseUrl]) {
    if (candidate === undefined) continue;
    const parsed = URL.parse(candidate);
    if (parsed !== null) origins.add(parsed.origin);
  }
  return origins;
}

function isTrustedUploadUrl(uploadUrl: string, customOrigins: ReadonlySet<string>): boolean {
  const parsed = URL.parse(uploadUrl);
  if (parsed === null || parsed.username !== "" || parsed.password !== "") return false;
  if (customOrigins.has(parsed.origin)) return true;
  return (
    parsed.protocol === "https:" &&
    parsed.port === "" &&
    TRUSTED_SLACK_UPLOAD_HOSTS.has(parsed.hostname.toLowerCase())
  );
}

async function postUploadBytes(
  uploadUrl: string,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
  api: SlackTransportOptions | undefined,
  customOrigins: ReadonlySet<string>,
): Promise<boolean> {
  const parsed = URL.parse(uploadUrl);
  const useCustomFetch =
    api?.fetch !== undefined &&
    (customOrigins.size === 0 || (parsed !== null && customOrigins.has(parsed.origin)));
  const send = useCustomFetch ? api.fetch : globalThis.fetch;
  const response = await send(uploadUrl, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(SLACK_UPLOAD_TIMEOUT_MS)]),
  });
  try {
    return response.ok;
  } finally {
    await response.body?.cancel();
  }
}

function validateFileRequests(
  files: readonly SlackAttachFileInput[],
  maxFiles: number,
):
  | { readonly ok: true; readonly items: readonly ValidatedFileRequest[] }
  | { readonly ok: false; readonly failure: SlackAttachFilesResult } {
  if (files.length === 0 || files.length > maxFiles) {
    return {
      ok: false,
      failure: {
        success: false,
        error: `The files were not attached: pass between 1 and ${maxFiles} files per call.`,
      },
    };
  }
  const items: ValidatedFileRequest[] = [];
  for (const item of files) {
    const trimmedPath = item.path.trim();
    if (!trimmedPath || trimmedPath.length > 1024 || UNSAFE_PATH_CHARACTERS.test(trimmedPath)) {
      return {
        ok: false,
        failure: {
          success: false,
          error: `The files were not attached: ${item.path} is not a valid sandbox file path.`,
        },
      };
    }
    const filename = resolveUploadFilename(trimmedPath, item.filename);
    if (filename === null) {
      return {
        ok: false,
        failure: {
          success: false,
          error: `The files were not attached: ${trimmedPath} does not have a usable filename. Pass a plain filename.`,
        },
      };
    }
    const altText = item.altText?.trim();
    if (
      altText !== undefined &&
      altText !== "" &&
      (!isImageFilename(filename) || !isImageFilename(trimmedPath))
    ) {
      return {
        ok: false,
        failure: {
          success: false,
          error: `The files were not attached: alt_text is only for images, and ${filename} is not one. Call again without alt_text for it.`,
        },
      };
    }
    items.push({
      path: trimmedPath,
      filename,
      ...(altText !== undefined && altText !== "" && { altText }),
    });
  }
  return { ok: true, items };
}

function formatReadError(
  status: Exclude<WorkspaceFileRead["status"], "read">,
  filePath: string,
  maxBytes: number,
): SlackAttachFilesResult {
  switch (status) {
    case "outside_workspace":
      return {
        success: false,
        error: `The files were not attached: ${filePath} is outside the sandbox workspace. Write files inside the workspace before attaching them.`,
      };
    case "not_regular_file":
      return {
        success: false,
        error: `The files were not attached: ${filePath} is not a regular file.`,
      };
    case "missing":
      return {
        success: false,
        error: `The files were not attached: ${filePath} was not found in the sandbox.`,
      };
    case "empty":
      return {
        success: false,
        error: `The files were not attached: ${filePath} is empty.`,
      };
    case "too_large":
      return {
        success: false,
        error: `The files were not attached: they exceed the ${formatByteLimit(maxBytes)} limit per call. Compress or split them first.`,
      };
  }
}

function formatSlackRefusal(code: string | undefined): SlackAttachFilesResult {
  if (code === "missing_scope") {
    return {
      success: false,
      error: "The files were not attached: the Slack app is missing the files:write permission.",
    };
  }
  if (code === "message_not_found") {
    return {
      success: false,
      error: "The files were not attached: the Slack thread root was deleted (message_not_found).",
    };
  }
  return {
    success: false,
    error: `The files were not attached: Slack refused them (${code ?? "unknown error"}).`,
  };
}

function resolveLiveSlackState(
  channel: object,
  destination: SlackFileDestination,
): LiveSlackState | undefined {
  const live = getLiveChannelState(channel);
  if (live === undefined) return undefined;
  const candidate = live.getState() as SlackChannelState | undefined;
  if (!isObject(candidate)) return undefined;
  if (candidate.channelId !== destination.channelId) return undefined;
  if (
    !destination.codeChannel &&
    destination.threadTs !== undefined &&
    candidate.threadTs !== destination.threadTs
  ) {
    return undefined;
  }
  return {
    persist: live.persist,
    state: candidate,
  };
}

function markSlackThreadPosted(
  live: LiveSlackState | undefined,
  destination: SlackFileDestination,
): void {
  if (live === undefined || destination.codeChannel || destination.threadTs === undefined) {
    return;
  }
  live.state.postedInThread = true;
  markTypingCleared(live.state);
  live.persist();
}

async function isThreadRootGone(
  request: (operation: string, body: Record<string, string | number>) => Promise<SlackApiResponse>,
  destination: SlackFileDestination,
  signal: AbortSignal,
  live: LiveSlackState | undefined,
): Promise<boolean> {
  if (
    destination.codeChannel ||
    destination.postedInThread ||
    live?.state.postedInThread === true ||
    destination.threadTs === undefined
  ) {
    return false;
  }
  if (live?.state.deletedThreadTs === destination.threadTs) {
    return true;
  }
  try {
    const response = await request("chat.getPermalink", {
      channel: destination.channelId,
      message_ts: destination.threadTs,
    });
    signal.throwIfAborted();
    if (response.ok !== true && response.error === "message_not_found") {
      if (live !== undefined) {
        live.state.deletedThreadTs = destination.threadTs;
        live.persist();
      }
      return true;
    }
    return false;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

function extractPostedFileIds(response: SlackApiResponse): readonly string[] | null {
  if (response.ok !== true || !Array.isArray(response.messages)) return null;
  const ids: string[] = [];
  for (const message of response.messages) {
    if (!isObject(message) || !Array.isArray(message.files)) continue;
    for (const file of message.files) {
      if (isObject(file) && typeof file.id === "string" && file.id.trim() !== "") {
        ids.push(file.id.trim());
      }
    }
  }
  return ids;
}

function nextCursorOf(response: SlackApiResponse): string | undefined {
  if (!isObject(response.response_metadata)) return undefined;
  const cursor = response.response_metadata.next_cursor;
  if (typeof cursor !== "string") return undefined;
  const trimmed = cursor.trim();
  return trimmed === "" ? undefined : trimmed;
}

async function checkConversationDelivery(
  request: (operation: string, body: Record<string, string | number>) => Promise<SlackApiResponse>,
  destination: SlackFileDestination,
  fileIds: readonly string[],
  oldest: string,
  signal: AbortSignal,
): Promise<DeliveryCheck> {
  const postedIds = new Set<string>();
  let cursor: string | undefined;
  const operation =
    destination.threadTs === undefined ? "conversations.history" : "conversations.replies";

  for (let page = 0; page < MAXIMUM_DELIVERY_CHECK_PAGES; page += 1) {
    signal.throwIfAborted();
    let response: SlackApiResponse;
    try {
      response = await request(operation, {
        channel: destination.channelId,
        oldest,
        limit: 200,
        ...(destination.threadTs !== undefined && { ts: destination.threadTs }),
        ...(cursor !== undefined && { cursor }),
      });
    } catch {
      signal.throwIfAborted();
      return { status: "unreadable" };
    }
    signal.throwIfAborted();

    const pageIds = extractPostedFileIds(response);
    if (pageIds === null) {
      return {
        status: "unreadable",
        ...(typeof response.error === "string" && { error: response.error }),
      };
    }

    for (const id of pageIds) postedIds.add(id);
    if (fileIds.every((id) => postedIds.has(id))) {
      return { status: "delivered" };
    }

    cursor = nextCursorOf(response);
    if (cursor === undefined) break;
  }

  return { status: "missing" };
}

async function waitForConversationDelivery(
  request: (operation: string, body: Record<string, string | number>) => Promise<SlackApiResponse>,
  destination: SlackFileDestination,
  fileIds: readonly string[],
  oldest: string,
  signal: AbortSignal,
): Promise<boolean> {
  for (const delayMs of DELIVERY_CHECK_DELAYS_MS) {
    if (delayMs > 0) await waitWithSignal(delayMs, signal);
    signal.throwIfAborted();
    const delivery = await checkConversationDelivery(request, destination, fileIds, oldest, signal);
    signal.throwIfAborted();
    if (delivery.status === "delivered") return true;
    if (
      delivery.status === "unreadable" &&
      delivery.error !== undefined &&
      PERMANENT_DELIVERY_CHECK_ERRORS.has(delivery.error)
    ) {
      return false;
    }
  }
  return false;
}

/**
 * Uploads one to five workspace files from the session's sandbox to the Slack
 * conversation serving the current turn. Resolves channel, thread, bot token,
 * and transport overrides directly from `ctx.channel` and `slack`, verifies
 * canonical workspace containment and cumulative byte limits before calling
 * Slack, posts bytes without the bot token to Slack's presigned upload host,
 * and polls the conversation to confirm delivery before reporting success.
 */
export async function attachSlackFiles(
  ctx: Pick<ToolContext, "abortSignal" | "channel" | "getSandbox">,
  slack: SlackChannel,
  files: readonly SlackAttachFileInput[],
  options: SlackAttachFilesOptions = {},
): Promise<SlackAttachFilesResult> {
  const maxFiles = resolveUploadLimit(options.maxFiles, DEFAULT_MAX_UPLOAD_FILES, "maxFiles");
  const maxBytes = resolveUploadLimit(options.maxBytes, DEFAULT_MAX_UPLOAD_BYTES, "maxBytes");

  if (!isChannel(ctx.channel, slack)) {
    return {
      success: false,
      error: "The files were not attached: this conversation is not served by the Slack channel.",
    };
  }
  const destination = resolveSlackDestination(ctx.channel.metadata);
  if (destination === null) {
    return {
      success: false,
      error: "The files were not attached: this conversation has no Slack thread destination.",
    };
  }

  const runtime = channelAttachRuntimes.get(slack);

  const validated = validateFileRequests(files, maxFiles);
  if (!validated.ok) return validated.failure;

  let uploads: PreparedFileUpload[];
  try {
    const sandbox =
      options.sandbox !== undefined
        ? await ctx.getSandbox(options.sandbox)
        : await ctx.getSandbox();
    uploads = [];
    let remainingBytes = maxBytes;

    for (const item of validated.items) {
      const read = await readWorkspaceFile(sandbox, item.path, remainingBytes, ctx.abortSignal);
      if (read.status !== "read") {
        return formatReadError(read.status, item.path, maxBytes);
      }
      remainingBytes -= read.bytes.byteLength;
      uploads.push({
        filename: item.filename,
        bytes: read.bytes,
        ...(item.altText !== undefined && { altText: item.altText }),
      });
    }
  } catch {
    ctx.abortSignal.throwIfAborted();
    return {
      success: false,
      error: "The files were not attached: could not read the files from the sandbox.",
    };
  }

  if (options.beforeUpload !== undefined) {
    await options.beforeUpload();
  }

  const tokenContext =
    destination.appId !== undefined || destination.teamId !== undefined
      ? {
          ...(destination.appId !== undefined && { appId: destination.appId }),
          ...(destination.teamId !== undefined && { teamId: destination.teamId }),
        }
      : undefined;
  const request = (operation: string, body: Record<string, string | number>) =>
    callSlackApi({
      ...(runtime?.api !== undefined && { api: runtime.api }),
      botToken: runtime?.credentials?.botToken,
      ...(tokenContext !== undefined && { context: tokenContext }),
      operation,
      body,
      signal: ctx.abortSignal,
    });

  const live = resolveLiveSlackState(ctx.channel, destination);
  const customOrigins = allowedCustomOrigins(runtime?.api);
  const oldest = (Date.now() / 1000 - 60).toFixed(6);
  const uploaded: { id: string; title: string }[] = [];
  let completionSent = false;

  try {
    ctx.abortSignal.throwIfAborted();
    if (await isThreadRootGone(request, destination, ctx.abortSignal, live)) {
      return formatSlackRefusal("message_not_found");
    }

    for (const file of uploads) {
      ctx.abortSignal.throwIfAborted();
      const grant = await request("files.getUploadURLExternal", {
        filename: file.filename,
        length: file.bytes.byteLength,
        ...(file.altText !== undefined && { alt_txt: file.altText }),
      });
      const uploadUrl = typeof grant.upload_url === "string" ? grant.upload_url : "";
      const fileId = typeof grant.file_id === "string" ? grant.file_id.trim() : "";
      if (grant.ok !== true || !uploadUrl || !fileId) {
        return formatSlackRefusal(typeof grant.error === "string" ? grant.error : undefined);
      }
      if (!isTrustedUploadUrl(uploadUrl, customOrigins)) {
        return {
          success: false,
          error:
            "The files were not attached: Slack returned an upload address that is not trusted.",
        };
      }
      const accepted = await postUploadBytes(
        uploadUrl,
        file.bytes,
        ctx.abortSignal,
        runtime?.api,
        customOrigins,
      );
      if (!accepted) {
        return {
          success: false,
          error: `The files were not attached: Slack did not accept ${file.filename}.`,
        };
      }
      uploaded.push({ id: fileId, title: file.filename });
    }

    ctx.abortSignal.throwIfAborted();
    if (await isThreadRootGone(request, destination, ctx.abortSignal, live)) {
      return formatSlackRefusal("message_not_found");
    }

    completionSent = true;
    let uncertainError: string | undefined;
    let completionThrew = false;
    try {
      const completed = await request("files.completeUploadExternal", {
        files: JSON.stringify(uploaded),
        channel_id: destination.channelId,
        ...(destination.threadTs !== undefined && { thread_ts: destination.threadTs }),
      });
      if (completed.ok !== true) {
        const code = typeof completed.error === "string" ? completed.error : undefined;
        if (code !== undefined && !UNCERTAIN_COMPLETION_ERRORS.has(code)) {
          return formatSlackRefusal(code);
        }
        uncertainError = code ?? "unknown_error";
      }
    } catch {
      ctx.abortSignal.throwIfAborted();
      completionThrew = true;
    }

    const delivered = await waitForConversationDelivery(
      request,
      destination,
      uploaded.map((file) => file.id),
      oldest,
      ctx.abortSignal,
    );
    if (delivered) {
      markSlackThreadPosted(live, destination);
      return { success: true, attached: uploaded.map((file) => file.title) };
    }
    if (completionThrew) {
      return {
        success: false,
        error:
          "Could not confirm whether Slack attached the files after sending them. Ask the person whether they can see them before attaching again.",
      };
    }
    return {
      success: false,
      error:
        uncertainError === undefined
          ? "Slack took the files, but could not confirm they appeared in the conversation. Ask the person whether they can see them before attaching again."
          : `Slack returned ${uncertainError} while completing the upload, and could not confirm whether the files appeared in the conversation. Ask the person whether they can see them before attaching again.`,
    };
  } catch {
    ctx.abortSignal.throwIfAborted();
    return {
      success: false,
      error: completionSent
        ? "Could not confirm whether Slack attached the files after sending them. Ask the person whether they can see them before attaching again."
        : "The files were not attached: Slack could not be reached.",
    };
  }
}

function createAttachFilesInputSchema(maxFiles: number) {
  return defineJsonSchema<AttachFilesToolInput>({
    type: "object",
    properties: {
      files: {
        type: "array",
        minItems: 1,
        maxItems: maxFiles,
        description: "The files to attach, in the order they should appear.",
        items: {
          type: "object",
          properties: {
            path: {
              type: "string",
              minLength: 1,
              maxLength: 1024,
              description:
                "Path of the file in this conversation's sandbox workspace, such as /workspace/report.csv.",
            },
            filename: {
              type: "string",
              minLength: 1,
              maxLength: MAXIMUM_FILENAME_LENGTH,
              description:
                "Name to show in Slack, with its extension. Defaults to the file's own name.",
            },
            alt_text: {
              type: "string",
              minLength: 1,
              maxLength: 1000,
              description:
                "Only for an image (PNG, JPEG, GIF, or WebP): a concise description for screen readers. Leave it out for every other file.",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
    required: ["files"],
    additionalProperties: false,
  });
}

const ATTACH_FILES_OUTPUT_SCHEMA = defineJsonSchema<SlackAttachFilesResult>({
  oneOf: [
    {
      type: "object",
      properties: {
        success: { type: "boolean", const: true },
        attached: {
          type: "array",
          items: { type: "string" },
          description: "The file names shown in Slack, in posted order.",
        },
      },
      required: ["success", "attached"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        success: { type: "boolean", const: false },
        error: { type: "string" },
      },
      required: ["success", "error"],
      additionalProperties: false,
    },
  ],
});

/**
 * Builds a dynamic Slack file-attachment tool bound to `slack`. Export it from
 * `agent/tools/attach_files.ts` so the model can attach sandbox workspace files
 * to the active Slack thread or code channel:
 *
 * ```ts
 * import { slackAttachFilesTool } from "eve/channels/slack";
 * import slack from "../channels/slack";
 *
 * export default slackAttachFilesTool(slack);
 * ```
 *
 * Offered only on turns served by `slack` with a resolved destination (and
 * passing `options.enabled` when supplied), never in subagents.
 */
export function slackAttachFilesTool(
  slack: SlackChannel,
  options: SlackAttachFilesToolOptions = {},
): DynamicSentinel<DynamicToolResult> {
  const maxFiles = resolveUploadLimit(options.maxFiles, DEFAULT_MAX_UPLOAD_FILES, "maxFiles");
  const maxBytes = resolveUploadLimit(options.maxBytes, DEFAULT_MAX_UPLOAD_BYTES, "maxBytes");
  const inputSchema = createAttachFilesInputSchema(maxFiles);

  return defineDynamic(async (ctx) => {
    if (!isChannel(ctx.channel, slack)) return null;
    if (resolveSlackDestination(ctx.channel.metadata) === null) return null;
    if (options.enabled !== undefined && !(await options.enabled(ctx))) return null;

    return defineTool({
      availableInSubagents: false,
      label: {
        start: () => "Attaching files",
        complete: (_input, output) => {
          if (output.success) return "Attached files";
          return output.error.toLowerCase().includes("could not confirm")
            ? "Could not confirm attachment"
            : "Could not attach files";
        },
      },
      description: options.description ?? createDefaultToolDescription(maxFiles, maxBytes),
      inputSchema,
      outputSchema: ATTACH_FILES_OUTPUT_SCHEMA,
      execute: async (input, toolCtx): Promise<SlackAttachFilesResult> => {
        if (options.beforeAttach !== undefined) {
          await options.beforeAttach(toolCtx);
        }
        return attachSlackFiles(
          toolCtx,
          slack,
          input.files.map((item) => ({
            path: item.path,
            ...(item.filename !== undefined && { filename: item.filename }),
            ...(item.alt_text !== undefined && { altText: item.alt_text }),
          })),
          {
            ...(options.sandbox !== undefined && { sandbox: options.sandbox }),
            maxFiles,
            maxBytes,
            ...(options.beforeAttach !== undefined && {
              beforeUpload: () => options.beforeAttach!(toolCtx),
            }),
          },
        );
      },
    });
  });
}
