import { randomBytes } from "node:crypto";

import type { BlockKitBlock } from "#channels/slack/blocks.js";
import { ANSWER_ACTION_PREFIX, HITL_FREEFORM_ACTION_PREFIX } from "#channels/slack/hitl.js";
import type { SlackSessionStatus } from "#channels/slack/session-status.js";
import {
  SIGN_IN_CANCEL_ACTION_ID,
  SIGN_IN_CONNECT_ACTION_ID,
} from "#channels/slack/sign-in-cancel.js";
import type { SlackApiResponse, SlackFetch } from "#channels/slack/transport.js";
import type { SlackChannelCredentials } from "#channels/slack/types.js";
import { extractMessageActions, matchesActionQuery } from "#channels/slack/testing/actions.js";
import {
  bearerTokenMatches,
  buildBlockActionsBody,
  buildCustomEventEnvelope,
  buildMessageEventEnvelope,
  buildShortcutBody,
  buildSignedSlackRequest,
  buildSlashCommandBody,
  buildStopEventEnvelope,
  buildViewClosedBody,
  buildViewSubmissionBody,
  compareSlackTs,
  decodeFileBytes,
  decodeSlackRequestPayload,
  parseSlackTs,
} from "#channels/slack/testing/wire.js";
import type {
  SlackActionRequestOptions,
  SlackCustomEventRequestOptions,
  SlackFindActionsOptions,
  SlackMessageRequestOptions,
  SlackRecordedApiCall,
  SlackShortcutRequestOptions,
  SlackSignRequestOptions,
  SlackSimulatedAction,
  SlackSimulatedChannel,
  SlackSimulatedChannelInput,
  SlackSimulatedChannelKind,
  SlackSimulatedFile,
  SlackSimulatedFileInput,
  SlackSimulatedMessage,
  SlackSimulatedMessageInput,
  SlackSimulatedReaction,
  SlackSimulatedUser,
  SlackSimulatedUserInput,
  SlackSimulatedView,
  SlackSimulator,
  SlackSimulatorChannelOptions,
  SlackSimulatorMethodHandler,
  SlackSimulatorOptions,
  SlackSimulatorSeed,
  SlackSlashCommandRequestOptions,
  SlackStopRequestOptions,
  SlackViewClosedRequestOptions,
  SlackViewSubmissionRequestOptions,
  SlackWaitForCallOptions,
} from "#channels/slack/testing/types.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";

const DEFAULT_BOT_USER_ID = "U0EVEBOT01";
const DEFAULT_BOT_ID = "B0EVEBOT01";
const DEFAULT_BOT_NAME = "eve-simulator";
const DEFAULT_USER_ID = "U0SIMUSER1";
const DEFAULT_CHANNEL_ID = "C0SIMCHAN1";
const DEFAULT_DM_CHANNEL_ID = "D0SIMDM001";
const DEFAULT_CODE_CHANNEL_ID = "C0SIMCODE1";
const DEFAULT_ORIGIN = "http://slack.sim.invalid";
const DEFAULT_WEBHOOK_URL = "https://agent.example.com/eve/v1/slack";
const ACTION_TOKEN_TTL_MS = 30 * 60_000;
const ACTION_TOKEN_MAX_USES = 5;
const MAX_PENDING_UPLOADS = 128;

const VALID_SESSION_STATUSES: ReadonlySet<string> = new Set(["active", "processing", "suspended"]);

interface StoredFileEntry {
  readonly altText?: string;
  readonly bytes: Uint8Array;
  readonly channelId?: string;
  readonly id: string;
  readonly mediaType: string;
  readonly name: string;
  readonly threadTs?: string;
  readonly title: string;
}

interface PendingUploadEntry {
  readonly altText?: string;
  bytes: Uint8Array;
  readonly declaredLength?: number;
  readonly filename: string;
  readonly id: string;
  inFlight: boolean;
  readonly token: string;
  uploaded: boolean;
}

interface ActionCapability {
  readonly channelId: string;
  readonly expiresAtMs: number;
  readonly messageTs: string;
  remainingUses: number;
  readonly threadTs?: string;
  readonly userId: string;
}

interface MutableMessageEntry {
  attachments?: readonly Record<string, unknown>[];
  blocks?: readonly BlockKitBlock[];
  readonly botId?: string;
  readonly channelId: string;
  readonly ephemeralUserId?: string;
  files?: readonly string[];
  markdownText?: string;
  readonly reactions: SlackSimulatedReaction[];
  text: string;
  readonly threadTs?: string;
  readonly ts: string;
  readonly userId?: string;
  readonly username?: string;
}

interface CallWaiter {
  readonly onCall: (call: SlackRecordedApiCall) => void;
  readonly onReset: () => void;
}

export interface SlackSimulatorRuntime {
  readonly authorizeBotToken: (authorization: string | undefined) => boolean;
  readonly buildActionRequestWithOrigin: (
    options: SlackActionRequestOptions,
    origin: string,
  ) => Request;
  readonly buildMessageRequestWithOrigin: (
    options: SlackMessageRequestOptions,
    origin: string,
  ) => {
    readonly channelId: string;
    readonly request: Request;
    readonly threadTs?: string;
    readonly ts: string;
  };
  readonly buildSlashCommandRequestWithOrigin: (
    options: SlackSlashCommandRequestOptions,
    origin: string,
  ) => Request;
  readonly completeUploadBytes: (
    token: string,
    bytes: Uint8Array,
  ) => { readonly error?: string; readonly ok: boolean; readonly status: number };
  readonly handleRequest: (request: Request) => Promise<Response>;
  readonly hasActionToken: (token: string) => boolean;
  readonly releaseUploadReservation: (token: string) => void;
  readonly reserveUploadToken: (token: string) => boolean;
  readonly snapshotState: (origin: string) => Record<string, unknown>;
}

const runtimeBySimulator = new WeakMap<SlackSimulator, SlackSimulatorRuntime>();

export function getSlackSimulatorRuntime(simulator: SlackSimulator): SlackSimulatorRuntime {
  const runtime = runtimeBySimulator.get(simulator);
  if (runtime === undefined) {
    throw new TypeError("Expected a SlackSimulator created by createSlackSimulator().");
  }
  return runtime;
}

function assertBareOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new TypeError(`Slack simulator origin must be a valid bare URL origin. Received: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`Slack simulator origin must use http: or https:. Received: ${raw}`);
  }
  if (
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new TypeError(
      `Slack simulator origin must be a bare origin without path, query, hash, or credentials. Received: ${raw}`,
    );
  }
  return parsed.origin;
}

function readJsonArray(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readBlocks(value: unknown): readonly BlockKitBlock[] | undefined {
  const array = readJsonArray(value);
  return array?.filter((entry): entry is BlockKitBlock => isObject(entry));
}

function readJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (isObject(value)) return value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(value);
      return isObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readMessageText(body: Record<string, unknown>): string {
  return readNonEmptyString(body.markdown_text) ?? readNonEmptyString(body.text) ?? "";
}

function readPositiveInt(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function readStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => readNonEmptyString(entry))
      .filter((entry): entry is string => entry !== undefined);
  }
  const raw = readNonEmptyString(value);
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function normalizeBody(body: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...body };
  const text = readMessageText(body);
  if (text.length > 0 && readNonEmptyString(body.text) === undefined) {
    normalized.text = text;
  }
  const blocks = readBlocks(body.blocks);
  if (blocks !== undefined) {
    normalized.blocks = blocks;
  }
  return normalized;
}

function inferChannelKind(input: SlackSimulatedChannelInput): SlackSimulatedChannelKind {
  if (input.kind !== undefined) return input.kind;
  if (input.id.startsWith("D")) return "im";
  if (input.id.startsWith("G")) return "private";
  return "public";
}

function isInteractivePromptOrPlan(message: SlackSimulatedMessage): boolean {
  if (message.blocks !== undefined) {
    for (const block of message.blocks) {
      if (block.type === "plan" || block.type === "task_card") return true;
    }
  }
  const actions = extractMessageActions(message);
  return actions.some(
    (action) =>
      action.actionId.startsWith(ANSWER_ACTION_PREFIX) ||
      action.actionId.startsWith(HITL_FREEFORM_ACTION_PREFIX) ||
      action.actionId === SIGN_IN_CANCEL_ACTION_ID ||
      action.actionId === SIGN_IN_CONNECT_ACTION_ID,
  );
}

function compareTsRange(
  ts: string,
  oldest: string | undefined,
  latest: string | undefined,
  inclusive: boolean,
): boolean {
  if (oldest !== undefined) {
    const cmp = compareSlackTs(ts, oldest);
    if (inclusive ? cmp < 0 : cmp <= 0) return false;
  }
  if (latest !== undefined) {
    const cmp = compareSlackTs(ts, latest);
    if (inclusive ? cmp > 0 : cmp >= 0) return false;
  }
  return true;
}

function paginate<T>(
  items: readonly T[],
  limit: number,
  cursor: string | undefined,
): { readonly slice: T[]; readonly nextCursor: string; readonly hasMore: boolean } {
  const offset = cursor !== undefined ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0;
  const slice = items.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const hasMore = nextOffset < items.length;
  return {
    hasMore,
    nextCursor: hasMore ? String(nextOffset) : "",
    slice,
  };
}

const MEDIA_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  csv: "text/csv",
  gif: "image/gif",
  html: "text/html",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  json: "application/json",
  md: "text/markdown",
  pdf: "application/pdf",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain",
  webp: "image/webp",
  xml: "application/xml",
  zip: "application/zip",
};

function inferMediaType(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return "application/octet-stream";
  const ext = filename.slice(dot + 1).toLowerCase();
  return Object.hasOwn(MEDIA_TYPE_BY_EXTENSION, ext)
    ? MEDIA_TYPE_BY_EXTENSION[ext]!
    : "application/octet-stream";
}

function buildFileUrl(origin: string, id: string, name: string): string {
  return `${origin}/files/${id}/${encodeURIComponent(name)}`;
}

/**
 * Creates a stateful in-memory Slack workspace simulator compatible with `slackChannel()`.
 *
 * Wire it into an in-process `slackChannel({ ...simulator.channelOptions() })`, build signed
 * inbound Slack webhooks (`messageRequest`, `actionRequest`, `viewSubmissionRequest`,
 * `slashCommandRequest`, `shortcutRequest`, `stopRequest`, `eventRequest`), extract rendered
 * Block Kit actions via `findActions()`, or expose it over loopback HTTP with
 * `startSlackSimulatorServer(simulator)`.
 */
export function createSlackSimulator(options: SlackSimulatorOptions = {}): SlackSimulator {
  const teamId = options.teamId ?? `T0SIM${randomBytes(4).toString("hex").toUpperCase()}`;
  const appId = options.appId ?? `A0SIM${randomBytes(4).toString("hex").toUpperCase()}`;
  const botUserId = options.botUserId ?? DEFAULT_BOT_USER_ID;
  const botId = options.botId ?? DEFAULT_BOT_ID;
  const botName = options.botName ?? DEFAULT_BOT_NAME;
  const botToken = options.botToken ?? `xoxb-eve-sim-${randomBytes(12).toString("hex")}`;
  const signingSecret = options.signingSecret ?? randomBytes(24).toString("hex");
  const defaultOrigin = assertBareOrigin(options.origin ?? DEFAULT_ORIGIN);
  const webhookUrl = options.webhookUrl ?? DEFAULT_WEBHOOK_URL;
  const strict = options.strict ?? false;
  const getNow = options.now ?? Date.now;
  const methodOverrides: Readonly<Record<string, SlackSimulatorMethodHandler>> =
    options.methods ?? {};

  const calls: SlackRecordedApiCall[] = [];
  const callWaiters = new Set<CallWaiter>();
  const users = new Map<string, SlackSimulatedUser>();
  const channels = new Map<string, SlackSimulatedChannel>();
  const messagesByChannel = new Map<string, MutableMessageEntry[]>();
  const filesById = new Map<string, StoredFileEntry>();
  const pendingUploadsByToken = new Map<string, PendingUploadEntry>();
  const pendingUploadsById = new Map<string, PendingUploadEntry>();
  const threadStatuses = new Map<string, string>();
  const sessionStatuses = new Map<string, SlackSessionStatus>();
  const viewsById = new Map<string, SlackSimulatedView>();
  const actionCapabilities = new Map<string, ActionCapability>();

  let nextCallIndex = 0;
  let resetGeneration = 0;
  let lastTsSeconds = 0;
  let lastTsMicros = 0;
  let codeChannelSeq = 2;
  let dmChannelSeq = 2;
  let fileSeq = 1;
  let viewSeq = 1;

  function allocateFileId(): string {
    for (;;) {
      const candidate = `F0SIMFILE${fileSeq++}`;
      if (!filesById.has(candidate) && !pendingUploadsById.has(candidate)) return candidate;
    }
  }

  function allocateViewId(): string {
    for (;;) {
      const candidate = `V0SIMVIEW${viewSeq++}`;
      if (!viewsById.has(candidate)) return candidate;
    }
  }

  function allocateCodeChannelId(): { readonly id: string; readonly seq: number } {
    for (;;) {
      const seq = codeChannelSeq++;
      const id = `C0SIMCODE${seq}`;
      if (!channels.has(id)) return { id, seq };
    }
  }

  function allocateDmChannelId(): string {
    for (;;) {
      const id = `D0SIMDM${String(dmChannelSeq++).padStart(3, "0")}`;
      if (!channels.has(id)) return id;
    }
  }

  function observeTs(ts: string): void {
    const parsed = parseSlackTs(ts);
    if (parsed === undefined) return;
    if (
      parsed.seconds > lastTsSeconds ||
      (parsed.seconds === lastTsSeconds && parsed.micros > lastTsMicros)
    ) {
      lastTsSeconds = parsed.seconds;
      lastTsMicros = parsed.micros;
    }
  }

  function nextTs(): string {
    const nowSeconds = Math.floor(getNow() / 1_000);
    if (nowSeconds > lastTsSeconds) {
      lastTsSeconds = nowSeconds;
      lastTsMicros = 1;
    } else {
      lastTsMicros += 1;
      if (lastTsMicros >= 1_000_000) {
        lastTsSeconds += 1;
        lastTsMicros = 1;
      }
    }
    return `${lastTsSeconds}.${String(lastTsMicros).padStart(6, "0")}`;
  }

  function statusKey(channelId: string, threadTs: string | undefined): string {
    return `${channelId}:${threadTs ?? ""}`;
  }

  function materializeFile(entry: StoredFileEntry, origin: string): SlackSimulatedFile {
    return {
      ...(entry.altText !== undefined && { altText: entry.altText }),
      ...(entry.channelId !== undefined && { channelId: entry.channelId }),
      id: entry.id,
      mediaType: entry.mediaType,
      name: entry.name,
      size: entry.bytes.byteLength,
      ...(entry.threadTs !== undefined && { threadTs: entry.threadTs }),
      title: entry.title,
      urlPrivate: buildFileUrl(origin, entry.id, entry.name),
    };
  }

  function toWireFile(entry: StoredFileEntry, origin: string): Record<string, unknown> {
    const urlPrivate = buildFileUrl(origin, entry.id, entry.name);
    return {
      ...(entry.altText !== undefined && { alt_txt: entry.altText }),
      id: entry.id,
      mimetype: entry.mediaType,
      name: entry.name,
      size: entry.bytes.byteLength,
      title: entry.title,
      url_private: urlPrivate,
      url_private_download: urlPrivate,
    };
  }

  function buildDefaultUser(id: string): SlackSimulatedUser {
    const isBot = id === botUserId;
    const slug = isBot ? botName : id.toLowerCase();
    return {
      deleted: false,
      displayName: isBot ? botName : `User ${id}`,
      email: `${slug}@example.test`,
      id,
      isBot,
      isRestricted: false,
      isUltraRestricted: false,
      name: slug,
      realName: isBot ? botName : `User ${id}`,
      teamId,
    };
  }

  function upsertUser(input: SlackSimulatedUserInput): SlackSimulatedUser {
    const existing = users.get(input.id) ?? buildDefaultUser(input.id);
    const merged: SlackSimulatedUser = {
      deleted: input.deleted ?? existing.deleted,
      displayName: input.displayName ?? input.realName ?? existing.displayName,
      email: input.email ?? existing.email,
      id: input.id,
      isBot: input.isBot ?? existing.isBot,
      isRestricted: input.isRestricted ?? existing.isRestricted,
      isUltraRestricted: input.isUltraRestricted ?? existing.isUltraRestricted,
      name: input.name ?? existing.name,
      realName: input.realName ?? existing.realName,
      teamId: input.teamId ?? existing.teamId,
    };
    users.set(merged.id, merged);
    return merged;
  }

  function resolveUser(id: string): SlackSimulatedUser | undefined {
    const existing = users.get(id);
    if (existing !== undefined) return existing;
    if (strict) return undefined;
    return upsertUser({ id });
  }

  function buildDefaultChannel(id: string): SlackSimulatedChannel {
    const kind = inferChannelKind({ id });
    const isPrivate = kind !== "public";
    const defaultName =
      kind === "im"
        ? `dm-${id.toLowerCase()}`
        : kind === "mpim"
          ? `mpim-${id.toLowerCase()}`
          : isPrivate
            ? "sim-private"
            : "sim-channel";
    return {
      codeChannel: false,
      ...(kind === "im" && { dmUserId: DEFAULT_USER_ID }),
      id,
      isArchived: false,
      isExtShared: false,
      isPendingExtShared: false,
      isPrivate,
      isShared: false,
      kind,
      name: defaultName,
      teamId,
    };
  }

  function upsertChannel(input: SlackSimulatedChannelInput): SlackSimulatedChannel {
    const existing = channels.get(input.id) ?? buildDefaultChannel(input.id);
    const kind = input.kind ?? existing.kind;
    const isPrivate = kind !== "public";
    const merged: SlackSimulatedChannel = {
      codeChannel: input.codeChannel ?? existing.codeChannel,
      ...((input.dmUserId ?? existing.dmUserId) !== undefined && {
        dmUserId: input.dmUserId ?? existing.dmUserId,
      }),
      id: input.id,
      isArchived: input.isArchived ?? existing.isArchived,
      isExtShared: input.isExtShared ?? existing.isExtShared,
      isPendingExtShared: input.isPendingExtShared ?? existing.isPendingExtShared,
      isPrivate,
      isShared: input.isShared ?? existing.isShared,
      kind,
      name: input.name ?? existing.name,
      teamId: input.teamId ?? existing.teamId,
    };
    channels.set(merged.id, merged);
    return merged;
  }

  function resolveChannel(id: string): SlackSimulatedChannel | undefined {
    const existing = channels.get(id);
    if (existing !== undefined) return existing;
    if (strict) return undefined;
    return upsertChannel({ id });
  }

  function findDmByUser(dmUserId: string): SlackSimulatedChannel | undefined {
    return [...channels.values()].find(
      (channel) => channel.kind === "im" && channel.dmUserId === dmUserId,
    );
  }

  function openOrCreateDm(
    dmUserId: string,
  ): { readonly alreadyOpen: boolean; readonly channel: SlackSimulatedChannel } | undefined {
    if (resolveUser(dmUserId) === undefined) return undefined;
    const existing = findDmByUser(dmUserId);
    if (existing !== undefined) return { alreadyOpen: true, channel: existing };
    const created = upsertChannel({
      dmUserId,
      id: allocateDmChannelId(),
      kind: "im",
    });
    return { alreadyOpen: false, channel: created };
  }

  function toWireUser(user: SlackSimulatedUser): Record<string, unknown> {
    return {
      deleted: user.deleted,
      id: user.id,
      is_app_user: false,
      is_bot: user.isBot,
      is_restricted: user.isRestricted,
      is_stranger: false,
      is_ultra_restricted: user.isUltraRestricted,
      name: user.name,
      profile: {
        display_name: user.displayName,
        email: user.email,
        real_name: user.realName,
      },
      real_name: user.realName,
      team_id: user.teamId,
    };
  }

  function toWireChannel(channel: SlackSimulatedChannel): Record<string, unknown> {
    const wire: Record<string, unknown> = {
      context_team_id: channel.teamId,
      id: channel.id,
      is_archived: channel.isArchived,
      is_channel: channel.kind === "public",
      is_ext_shared: channel.isExtShared,
      is_group: channel.kind === "private",
      is_im: channel.kind === "im",
      is_mpim: channel.kind === "mpim",
      is_pending_ext_shared: channel.isPendingExtShared,
      is_private: channel.isPrivate,
      is_shared: channel.isShared,
      name: channel.name,
    };
    if (channel.kind === "im" && channel.dmUserId !== undefined) {
      wire.user = channel.dmUserId;
    }
    if (channel.codeChannel) {
      wire.properties = { record_channel: { record_type: "agent_channel" } };
    }
    return wire;
  }

  function snapshotMessage(entry: MutableMessageEntry, origin: string): SlackSimulatedMessage {
    const files =
      entry.files === undefined
        ? undefined
        : entry.files
            .map((id) => filesById.get(id))
            .filter((item): item is StoredFileEntry => item !== undefined)
            .map((item) => materializeFile(item, origin));
    return {
      ...(entry.attachments !== undefined && { attachments: entry.attachments }),
      ...(entry.blocks !== undefined && { blocks: entry.blocks }),
      ...(entry.botId !== undefined && { botId: entry.botId }),
      channelId: entry.channelId,
      ...(entry.ephemeralUserId !== undefined && { ephemeralUserId: entry.ephemeralUserId }),
      ...(files !== undefined && { files }),
      ...(entry.markdownText !== undefined && { markdownText: entry.markdownText }),
      reactions: entry.reactions.map((reaction) => ({ ...reaction })),
      text: entry.text,
      ...(entry.threadTs !== undefined && { threadTs: entry.threadTs }),
      ts: entry.ts,
      ...(entry.userId !== undefined && { userId: entry.userId }),
      ...(entry.username !== undefined && { username: entry.username }),
    };
  }

  function aggregateReactions(
    reactions: readonly SlackSimulatedReaction[],
  ): Record<string, unknown>[] {
    const byName = new Map<string, string[]>();
    for (const reaction of reactions) {
      const list = byName.get(reaction.name) ?? [];
      list.push(reaction.userId);
      byName.set(reaction.name, list);
    }
    return [...byName.entries()].map(([name, userIds]) => ({
      count: userIds.length,
      name,
      users: userIds,
    }));
  }

  function toWireMessage(
    entry: MutableMessageEntry,
    origin: string,
    replyCount?: number,
  ): Record<string, unknown> {
    const wire: Record<string, unknown> = {
      text: entry.text,
      ts: entry.ts,
      type: "message",
    };
    if (entry.threadTs !== undefined) wire.thread_ts = entry.threadTs;
    if (entry.userId !== undefined) wire.user = entry.userId;
    if (entry.botId !== undefined) {
      wire.bot_id = entry.botId;
      const profileName = entry.username ?? (entry.botId === botId ? botName : undefined);
      wire.bot_profile = {
        id: entry.botId,
        ...(profileName !== undefined && { name: profileName }),
      };
    }
    if (entry.username !== undefined) wire.username = entry.username;
    if (entry.blocks !== undefined) wire.blocks = entry.blocks;
    if (entry.attachments !== undefined) wire.attachments = entry.attachments;
    if (entry.files !== undefined) {
      wire.files = entry.files
        .map((id) => filesById.get(id))
        .filter((item): item is StoredFileEntry => item !== undefined)
        .map((item) => toWireFile(item, origin));
    }
    if (entry.reactions.length > 0) wire.reactions = aggregateReactions(entry.reactions);
    if (replyCount !== undefined && replyCount > 0) {
      wire.reply_count = replyCount;
      wire.thread_ts = entry.threadTs ?? entry.ts;
    }
    return wire;
  }

  function storeFileEntry(input: SlackSimulatedFileInput): StoredFileEntry {
    const id = input.id ?? allocateFileId();
    const bytes = decodeFileBytes(input);
    const entry: StoredFileEntry = {
      ...(input.altText !== undefined && { altText: input.altText }),
      bytes,
      ...(input.channelId !== undefined && { channelId: input.channelId }),
      id,
      mediaType: input.mediaType ?? inferMediaType(input.name),
      name: input.name,
      ...(input.threadTs !== undefined && { threadTs: input.threadTs }),
      title: input.title ?? input.name,
    };
    filesById.set(id, entry);
    return entry;
  }

  function seedFile(input: SlackSimulatedFileInput): SlackSimulatedFile {
    return materializeFile(storeFileEntry(input), defaultOrigin);
  }

  function storeMessage(entry: MutableMessageEntry): MutableMessageEntry {
    observeTs(entry.ts);
    const list = messagesByChannel.get(entry.channelId) ?? [];
    const existingIndex = list.findIndex((item) => item.ts === entry.ts);
    if (existingIndex >= 0) {
      list[existingIndex] = entry;
    } else {
      list.push(entry);
    }
    messagesByChannel.set(entry.channelId, list);
    return entry;
  }

  function seedMessage(input: SlackSimulatedMessageInput): SlackSimulatedMessage {
    if (!channels.has(input.channelId)) {
      upsertChannel({ id: input.channelId });
    }
    const ts = input.ts ?? nextTs();
    const fileIds =
      input.files !== undefined
        ? input.files.map(
            (file) =>
              storeFileEntry({
                ...file,
                channelId: file.channelId ?? input.channelId,
                ...(input.threadTs !== undefined && { threadTs: file.threadTs ?? input.threadTs }),
              }).id,
          )
        : undefined;
    const stored = storeMessage({
      ...(input.attachments !== undefined && { attachments: input.attachments }),
      ...(input.blocks !== undefined && { blocks: input.blocks }),
      ...(input.botId !== undefined && { botId: input.botId }),
      channelId: input.channelId,
      ...(input.ephemeralUserId !== undefined && { ephemeralUserId: input.ephemeralUserId }),
      ...(fileIds !== undefined && { files: fileIds }),
      ...(input.markdownText !== undefined && { markdownText: input.markdownText }),
      reactions: [],
      text: input.text ?? input.markdownText ?? "",
      ...(input.threadTs !== undefined && { threadTs: input.threadTs }),
      ts,
      ...(input.userId !== undefined && { userId: input.userId }),
      ...(input.username !== undefined && { username: input.username }),
    });
    return snapshotMessage(stored, defaultOrigin);
  }

  function seed(payload: SlackSimulatorSeed): void {
    for (const user of payload.users ?? []) upsertUser(user);
    for (const channel of payload.channels ?? []) upsertChannel(channel);
    for (const file of payload.files ?? []) storeFileEntry(file);
    for (const message of payload.messages ?? []) seedMessage(message);
  }

  function seedInitialState(): void {
    upsertUser({ id: botUserId, isBot: true, name: botName, realName: botName });
    upsertUser({ id: DEFAULT_USER_ID, name: "sim-user", realName: "Sim User" });
    upsertChannel({ id: DEFAULT_CHANNEL_ID, kind: "public", name: "general" });
    upsertChannel({
      dmUserId: DEFAULT_USER_ID,
      id: DEFAULT_DM_CHANNEL_ID,
      kind: "im",
      name: "dm-sim-user",
    });
    upsertChannel({
      codeChannel: true,
      id: DEFAULT_CODE_CHANNEL_ID,
      kind: "public",
      name: "sim-code",
    });
    seed({
      channels: options.channels,
      files: options.files,
      messages: options.messages,
      users: options.users,
    });
  }

  seedInitialState();

  function findMessageEntry(channelId: string, ts: string): MutableMessageEntry | undefined {
    return (messagesByChannel.get(channelId) ?? []).find((entry) => entry.ts === ts);
  }

  function isBotAuthored(entry: MutableMessageEntry): boolean {
    return entry.userId === botUserId || entry.botId === botId;
  }

  function handleConversationsOpen(body: Record<string, unknown>): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    if (channelId !== undefined) {
      const existing = resolveChannel(channelId);
      if (existing === undefined) return { error: "channel_not_found", ok: false };
      return { already_open: true, channel: toWireChannel(existing), ok: true };
    }
    const targetUsers = readStringList(body.users);
    if (targetUsers.length === 0) return { error: "users_list_not_supplied", ok: false };
    if (targetUsers.length > 1) return { error: "not_supported_mpim_open", ok: false };
    const [dmUserId] = targetUsers;
    if (dmUserId === undefined) return { error: "user_not_found", ok: false };
    const opened = openOrCreateDm(dmUserId);
    if (opened === undefined) return { error: "user_not_found", ok: false };
    return {
      ...(opened.alreadyOpen && { already_open: true }),
      channel: toWireChannel(opened.channel),
      ok: true,
    };
  }

  function handleConversationsInvite(body: Record<string, unknown>): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    const channel = channelId !== undefined ? resolveChannel(channelId) : undefined;
    if (channel === undefined) return { error: "channel_not_found", ok: false };
    const invitees = readStringList(body.users);
    if (invitees.length === 0) return { error: "no_user", ok: false };
    for (const userId of invitees) {
      if (resolveUser(userId) === undefined) return { error: "user_not_found", ok: false };
    }
    return { channel: toWireChannel(channel), ok: true };
  }

  function handleConversationsHistory(
    body: Record<string, unknown>,
    origin: string,
  ): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    const oldest = readNonEmptyString(body.oldest);
    const latest = readNonEmptyString(body.latest);
    const inclusive = body.inclusive === true || body.inclusive === "true";
    const limit = readPositiveInt(body.limit, 100);
    const cursor = readNonEmptyString(body.cursor);

    const all = messagesByChannel.get(channelId) ?? [];
    const replyCounts = new Map<string, number>();
    for (const entry of all) {
      if (
        entry.ephemeralUserId === undefined &&
        entry.threadTs !== undefined &&
        entry.threadTs !== entry.ts
      ) {
        replyCounts.set(entry.threadTs, (replyCounts.get(entry.threadTs) ?? 0) + 1);
      }
    }
    const topLevel = all
      .filter(
        (entry) =>
          entry.ephemeralUserId === undefined &&
          (entry.threadTs === undefined || entry.threadTs === entry.ts) &&
          compareTsRange(entry.ts, oldest, latest, inclusive),
      )
      .sort((left, right) => compareSlackTs(right.ts, left.ts));

    const page = paginate(topLevel, limit, cursor);
    return {
      has_more: page.hasMore,
      messages: page.slice.map((entry) => toWireMessage(entry, origin, replyCounts.get(entry.ts))),
      ok: true,
      response_metadata: { next_cursor: page.nextCursor },
    };
  }

  function handleConversationsReplies(
    body: Record<string, unknown>,
    origin: string,
  ): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    const rootTs = readNonEmptyString(body.ts);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    if (rootTs === undefined) return { error: "thread_not_found", ok: false };

    const oldest = readNonEmptyString(body.oldest);
    const latest = readNonEmptyString(body.latest);
    const inclusive = body.inclusive === true || body.inclusive === "true";
    const limit = readPositiveInt(body.limit, 200);
    const cursor = readNonEmptyString(body.cursor);

    const allInThread = (messagesByChannel.get(channelId) ?? []).filter(
      (entry) =>
        entry.ephemeralUserId === undefined && (entry.ts === rootTs || entry.threadTs === rootTs),
    );
    if (allInThread.length === 0) return { error: "thread_not_found", ok: false };

    const matched = allInThread
      .filter((entry) => compareTsRange(entry.ts, oldest, latest, inclusive))
      .sort((left, right) => compareSlackTs(left.ts, right.ts));

    const page = paginate(matched, limit, cursor);
    return {
      has_more: page.hasMore,
      messages: page.slice.map((entry) => toWireMessage(entry, origin)),
      ok: true,
      response_metadata: { next_cursor: page.nextCursor },
    };
  }

  function handleChatPostMessage(body: Record<string, unknown>, origin: string): SlackApiResponse {
    const target = readNonEmptyString(body.channel);
    if (target === undefined) return { error: "channel_not_found", ok: false };
    let resolvedChannel: SlackSimulatedChannel | undefined;
    if (target.startsWith("U")) {
      resolvedChannel = openOrCreateDm(target)?.channel;
      if (resolvedChannel === undefined) return { error: "user_not_found", ok: false };
    } else {
      resolvedChannel = resolveChannel(target);
      if (resolvedChannel === undefined) return { error: "channel_not_found", ok: false };
    }

    const channelId = resolvedChannel.id;
    const ts = nextTs();
    const threadTs = readNonEmptyString(body.thread_ts);
    const blocks = readBlocks(body.blocks);
    const markdownText = readNonEmptyString(body.markdown_text);
    const entry = storeMessage({
      ...(blocks !== undefined && { blocks }),
      botId,
      channelId,
      ...(markdownText !== undefined && { markdownText }),
      reactions: [],
      text: readMessageText(body),
      ...(threadTs !== undefined && { threadTs }),
      ts,
      userId: botUserId,
    });
    threadStatuses.delete(statusKey(channelId, threadTs ?? ts));
    return { channel: channelId, message: toWireMessage(entry, origin), ok: true, ts };
  }

  function updateStoredMessage(
    channelId: string,
    ts: string,
    body: Record<string, unknown>,
    origin: string,
    allowEphemeral: boolean,
  ): SlackApiResponse {
    if (resolveChannel(channelId) === undefined) return { error: "channel_not_found", ok: false };
    const existing = findMessageEntry(channelId, ts);
    if (existing === undefined) return { error: "message_not_found", ok: false };
    if (!allowEphemeral && existing.ephemeralUserId !== undefined) {
      return { error: "message_not_found", ok: false };
    }
    if (!allowEphemeral && !isBotAuthored(existing)) {
      return { error: "cant_update_message", ok: false };
    }
    const hasText = body.text !== undefined || body.markdown_text !== undefined;
    const hasBlocks = body.blocks !== undefined;
    if (hasText || hasBlocks) {
      existing.text = readMessageText(body);
    }
    if (body.markdown_text !== undefined) {
      existing.markdownText = readNonEmptyString(body.markdown_text);
    } else if (body.text !== undefined) {
      existing.markdownText = undefined;
    }
    if (hasBlocks) {
      existing.blocks = readBlocks(body.blocks);
    } else if (hasText) {
      existing.blocks = undefined;
    }
    return {
      channel: channelId,
      message: toWireMessage(existing, origin),
      ok: true,
      text: existing.text,
      ts,
    };
  }

  function deleteStoredMessage(
    channelId: string,
    ts: string,
    allowEphemeral: boolean,
  ): SlackApiResponse {
    if (resolveChannel(channelId) === undefined) return { error: "channel_not_found", ok: false };
    const list = messagesByChannel.get(channelId);
    const index = list !== undefined ? list.findIndex((item) => item.ts === ts) : -1;
    const existing = list !== undefined && index >= 0 ? list[index] : undefined;
    if (list === undefined || existing === undefined) {
      return { error: "message_not_found", ok: false };
    }
    if (!allowEphemeral && existing.ephemeralUserId !== undefined) {
      return { error: "message_not_found", ok: false };
    }
    if (!allowEphemeral && !isBotAuthored(existing)) {
      return { error: "cant_delete_message", ok: false };
    }
    list.splice(index, 1);
    return { channel: channelId, ok: true, ts };
  }

  function handleChatPostEphemeral(body: Record<string, unknown>): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    const userId = readNonEmptyString(body.user);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    if (userId === undefined || resolveUser(userId) === undefined) {
      return { error: "user_not_found", ok: false };
    }
    const ts = nextTs();
    const threadTs = readNonEmptyString(body.thread_ts);
    const blocks = readBlocks(body.blocks);
    const markdownText = readNonEmptyString(body.markdown_text);
    storeMessage({
      ...(blocks !== undefined && { blocks }),
      botId,
      channelId,
      ephemeralUserId: userId,
      ...(markdownText !== undefined && { markdownText }),
      reactions: [],
      text: readMessageText(body),
      ...(threadTs !== undefined && { threadTs }),
      ts,
      userId: botUserId,
    });
    return { channel: channelId, message_ts: ts, ok: true };
  }

  function handleReaction(body: Record<string, unknown>, mode: "add" | "remove"): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    const ts = readNonEmptyString(body.timestamp);
    const name = readNonEmptyString(body.name);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    if (name === undefined) return { error: "invalid_name", ok: false };
    const message = ts !== undefined ? findMessageEntry(channelId, ts) : undefined;
    if (message === undefined || message.ephemeralUserId !== undefined) {
      return { error: "message_not_found", ok: false };
    }

    const existingIndex = message.reactions.findIndex(
      (entry) => entry.name === name && entry.userId === botUserId,
    );
    if (mode === "add") {
      if (existingIndex >= 0) return { error: "already_reacted", ok: false };
      message.reactions.push({ name, userId: botUserId });
      return { ok: true };
    }
    if (existingIndex < 0) return { error: "no_reaction", ok: false };
    message.reactions.splice(existingIndex, 1);
    return { ok: true };
  }

  function handleCompleteUploadExternal(
    body: Record<string, unknown>,
    origin: string,
  ): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel_id);
    const threadTs = readNonEmptyString(body.thread_ts);
    const rawFiles = readJsonArray(body.files);
    if (rawFiles === undefined || rawFiles.length === 0) {
      return { error: "invalid_arguments", ok: false };
    }
    if (channelId !== undefined && resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    if (channelId !== undefined && threadTs !== undefined) {
      const root = findMessageEntry(channelId, threadTs);
      if (strict && (root === undefined || root.ephemeralUserId !== undefined)) {
        return { error: "thread_not_found", ok: false };
      }
    }

    const seenIds = new Set<string>();
    const validated: Array<{ readonly pending: PendingUploadEntry; readonly title: string }> = [];
    for (const entry of rawFiles) {
      if (!isObject(entry)) return { error: "invalid_arguments", ok: false };
      const id = readNonEmptyString(entry.id);
      if (id === undefined || seenIds.has(id)) return { error: "invalid_arguments", ok: false };
      seenIds.add(id);
      const pending = pendingUploadsById.get(id);
      if (pending === undefined || !pending.uploaded) {
        return { error: "file_not_found", ok: false };
      }
      if (
        pending.declaredLength !== undefined &&
        pending.bytes.byteLength !== pending.declaredLength
      ) {
        return { error: "invalid_arguments", ok: false };
      }
      validated.push({ pending, title: readNonEmptyString(entry.title) ?? pending.filename });
    }

    const completed: StoredFileEntry[] = [];
    for (const { pending, title } of validated) {
      const stored = storeFileEntry({
        ...(pending.altText !== undefined && { altText: pending.altText }),
        bytes: pending.bytes,
        ...(channelId !== undefined && { channelId }),
        id: pending.id,
        name: pending.filename,
        ...(threadTs !== undefined && { threadTs }),
        title,
      });
      completed.push(stored);
      pendingUploadsById.delete(pending.id);
      pendingUploadsByToken.delete(pending.token);
    }

    if (channelId !== undefined) {
      const ts = nextTs();
      storeMessage({
        botId,
        channelId,
        files: completed.map((item) => item.id),
        reactions: [],
        text: readNonEmptyString(body.initial_comment) ?? "",
        ...(threadTs !== undefined && { threadTs }),
        ts,
        userId: botUserId,
      });
      threadStatuses.delete(statusKey(channelId, threadTs ?? ts));
    }

    return { files: completed.map((item) => toWireFile(item, origin)), ok: true };
  }

  function handleViewMutation(
    body: Record<string, unknown>,
    method: "views.open" | "views.update" | "views.push" | "views.publish",
  ): SlackApiResponse {
    const view = readJsonObject(body.view);
    if (view === undefined) return { error: "invalid_arguments", ok: false };
    const id = readNonEmptyString(body.view_id) ?? allocateViewId();
    const storedView: Record<string, unknown> = { ...view, id };
    const record: SlackSimulatedView = {
      id,
      kind: method === "views.publish" ? "home" : "modal",
      ...(readNonEmptyString(body.trigger_id) !== undefined && {
        triggerId: readNonEmptyString(body.trigger_id),
      }),
      ...(readNonEmptyString(body.user_id) !== undefined && {
        userId: readNonEmptyString(body.user_id),
      }),
      view: storedView,
    };
    viewsById.set(id, record);
    return { ok: true, view: storedView };
  }

  const handlers = new Map<
    string,
    (body: Record<string, unknown>, origin: string) => SlackApiResponse
  >([
    [
      "auth.test",
      (_body, origin) => ({
        bot_id: botId,
        is_enterprise_install: false,
        ok: true,
        team: "eve-simulator",
        team_id: teamId,
        url: `${origin}/`,
        user: botName,
        user_id: botUserId,
      }),
    ],
    [
      "users.info",
      (body) => {
        const userId = readNonEmptyString(body.user);
        const user = userId !== undefined ? resolveUser(userId) : undefined;
        if (user === undefined) return { error: "user_not_found", ok: false };
        return { ok: true, user: toWireUser(user) };
      },
    ],
    [
      "conversations.info",
      (body) => {
        const channelId = readNonEmptyString(body.channel);
        const channel = channelId !== undefined ? resolveChannel(channelId) : undefined;
        if (channel === undefined) return { error: "channel_not_found", ok: false };
        return { channel: toWireChannel(channel), ok: true };
      },
    ],
    [
      "conversations.list",
      (body) => {
        const types = new Set(readStringList(body.types));
        const limit = readPositiveInt(body.limit, 100);
        const cursor = readNonEmptyString(body.cursor);
        const filtered = [...channels.values()].filter((channel) => {
          if (types.size === 0) return true;
          if (channel.kind === "im") return types.has("im");
          if (channel.kind === "mpim") return types.has("mpim");
          if (channel.kind === "private") return types.has("private_channel");
          return types.has("public_channel");
        });
        const page = paginate(filtered, limit, cursor);
        return {
          channels: page.slice.map(toWireChannel),
          ok: true,
          response_metadata: { next_cursor: page.nextCursor },
        };
      },
    ],
    ["conversations.open", (body) => handleConversationsOpen(body)],
    ["conversations.invite", (body) => handleConversationsInvite(body)],
    ["conversations.history", handleConversationsHistory],
    ["conversations.replies", handleConversationsReplies],
    ["chat.postMessage", handleChatPostMessage],
    [
      "chat.update",
      (body, origin) => {
        const channelId = readNonEmptyString(body.channel);
        const ts = readNonEmptyString(body.ts);
        if (channelId === undefined) return { error: "channel_not_found", ok: false };
        if (ts === undefined) return { error: "message_not_found", ok: false };
        return updateStoredMessage(channelId, ts, body, origin, false);
      },
    ],
    [
      "chat.delete",
      (body) => {
        const channelId = readNonEmptyString(body.channel);
        const ts = readNonEmptyString(body.ts);
        if (channelId === undefined) return { error: "channel_not_found", ok: false };
        if (ts === undefined) return { error: "message_not_found", ok: false };
        return deleteStoredMessage(channelId, ts, false);
      },
    ],
    ["chat.postEphemeral", (body) => handleChatPostEphemeral(body)],
    [
      "chat.getPermalink",
      (body, origin) => {
        const channelId = readNonEmptyString(body.channel);
        const messageTs = readNonEmptyString(body.message_ts);
        if (channelId === undefined || resolveChannel(channelId) === undefined) {
          return { error: "channel_not_found", ok: false };
        }
        const entry = messageTs !== undefined ? findMessageEntry(channelId, messageTs) : undefined;
        if (entry === undefined || entry.ephemeralUserId !== undefined || messageTs === undefined) {
          return { error: "message_not_found", ok: false };
        }
        return {
          channel: channelId,
          ok: true,
          permalink: `${origin}/archives/${channelId}/p${messageTs.replace(".", "")}`,
        };
      },
    ],
    ["reactions.add", (body) => handleReaction(body, "add")],
    ["reactions.remove", (body) => handleReaction(body, "remove")],
    [
      "assistant.threads.setStatus",
      (body) => {
        const channelId = readNonEmptyString(body.channel_id);
        const threadTs = readNonEmptyString(body.thread_ts);
        if (channelId === undefined || resolveChannel(channelId) === undefined) {
          return { error: "channel_not_found", ok: false };
        }
        if (threadTs === undefined) return { error: "invalid_arguments", ok: false };
        const status = typeof body.status === "string" ? body.status.trim() : "";
        const key = statusKey(channelId, threadTs);
        if (status.length === 0) {
          threadStatuses.delete(key);
        } else {
          threadStatuses.set(key, status);
        }
        return { ok: true };
      },
    ],
    [
      "agents.sessions.setStatus",
      (body) => {
        const channelId = readNonEmptyString(body.channel_id) ?? readNonEmptyString(body.channel);
        const threadTs = readNonEmptyString(body.thread_ts);
        const status = readNonEmptyString(body.status);
        if (channelId === undefined || resolveChannel(channelId) === undefined) {
          return { error: "channel_not_found", ok: false };
        }
        if (status === undefined || !VALID_SESSION_STATUSES.has(status)) {
          return { error: "invalid_arguments", ok: false };
        }
        sessionStatuses.set(statusKey(channelId, threadTs), status as SlackSessionStatus);
        return { ok: true };
      },
    ],
    [
      "agents.conversations.create",
      (body) => {
        const { id: channelId, seq } = allocateCodeChannelId();
        const name = readNonEmptyString(body.name) ?? `sim-code-${seq}`;
        const isPrivate = body.is_private === true || body.is_private === "true";
        upsertChannel({
          codeChannel: true,
          id: channelId,
          kind: isPrivate ? "private" : "public",
          name,
        });
        return { channel_id: channelId, ok: true };
      },
    ],
    [
      "agents.conversations.archive",
      (body) => {
        const channelId = readNonEmptyString(body.channel_id) ?? readNonEmptyString(body.channel);
        const existing = channelId !== undefined ? resolveChannel(channelId) : undefined;
        if (existing === undefined) return { error: "channel_not_found", ok: false };
        upsertChannel({ ...existing, isArchived: true });
        return { ok: true };
      },
    ],
    [
      "files.getUploadURLExternal",
      (body, origin) => {
        const filename = readNonEmptyString(body.filename);
        if (filename === undefined) return { error: "invalid_arguments", ok: false };
        const rawLength = body.length;
        const parsedLength =
          rawLength === undefined
            ? undefined
            : typeof rawLength === "number"
              ? rawLength
              : Number(rawLength);
        if (
          parsedLength !== undefined &&
          (!Number.isSafeInteger(parsedLength) || parsedLength <= 0)
        ) {
          return { error: "invalid_arguments", ok: false };
        }
        if (pendingUploadsById.size >= MAX_PENDING_UPLOADS) {
          const oldest = pendingUploadsById.values().next().value;
          if (oldest !== undefined) {
            pendingUploadsById.delete(oldest.id);
            pendingUploadsByToken.delete(oldest.token);
          }
        }
        const id = allocateFileId();
        const token = randomBytes(24).toString("hex");
        const altText = readNonEmptyString(body.alt_txt);
        const pending: PendingUploadEntry = {
          ...(altText !== undefined && { altText }),
          bytes: new Uint8Array(0),
          ...(parsedLength !== undefined && { declaredLength: parsedLength }),
          filename,
          id,
          inFlight: false,
          token,
          uploaded: false,
        };
        pendingUploadsByToken.set(token, pending);
        pendingUploadsById.set(id, pending);
        return {
          file_id: id,
          ok: true,
          upload_url: `${origin}/uploads/${token}`,
        };
      },
    ],
    ["files.completeUploadExternal", handleCompleteUploadExternal],
    [
      "files.info",
      (body, origin) => {
        const fileId = readNonEmptyString(body.file);
        const entry = fileId !== undefined ? filesById.get(fileId) : undefined;
        if (entry === undefined) return { error: "file_not_found", ok: false };
        return { file: toWireFile(entry, origin), ok: true };
      },
    ],
    ["views.open", (body) => handleViewMutation(body, "views.open")],
    ["views.update", (body) => handleViewMutation(body, "views.update")],
    ["views.push", (body) => handleViewMutation(body, "views.push")],
    ["views.publish", (body) => handleViewMutation(body, "views.publish")],
  ]);

  function runBuiltinHandler(
    method: string,
    body: Record<string, unknown>,
    origin: string,
  ): SlackApiResponse {
    const handler = handlers.get(method);
    return handler !== undefined ? handler(body, origin) : { error: "unknown_method", ok: false };
  }

  function recordCall(
    method: string,
    body: Record<string, unknown>,
    response: SlackApiResponse,
  ): SlackApiResponse {
    const entry: SlackRecordedApiCall = {
      body,
      index: nextCallIndex++,
      method,
      receivedAt: new Date(getNow()).toISOString(),
      response,
    };
    calls.push(entry);
    for (const waiter of Array.from(callWaiters)) waiter.onCall(entry);
    return response;
  }

  async function invokeForOrigin(
    method: string,
    rawBody: Record<string, unknown>,
    origin: string,
  ): Promise<Response> {
    const generation = resetGeneration;
    const normalized = normalizeBody(rawBody);
    const override = Object.hasOwn(methodOverrides, method) ? methodOverrides[method] : undefined;
    if (override !== undefined) {
      const outcome = await override({
        body: normalized,
        method,
        next: () => {
          if (generation !== resetGeneration) {
            return { error: "simulator_reset", ok: false };
          }
          return runBuiltinHandler(method, normalized, origin);
        },
      });
      if (generation !== resetGeneration) {
        return outcome instanceof Response ? outcome : Response.json(outcome);
      }
      if (outcome instanceof Response) {
        const cloned = outcome.clone();
        const parsed = await cloned.json().catch(() => ({ ok: outcome.ok }));
        if (generation !== resetGeneration) return outcome;
        recordCall(
          method,
          normalized,
          isObject(parsed) && typeof parsed.ok === "boolean"
            ? (parsed as SlackApiResponse)
            : { ok: outcome.ok },
        );
        return outcome;
      }
      return Response.json(recordCall(method, normalized, outcome));
    }
    return Response.json(
      recordCall(method, normalized, runBuiltinHandler(method, normalized, origin)),
    );
  }

  async function invoke(
    method: string,
    body: Record<string, unknown> = {},
  ): Promise<SlackApiResponse> {
    const response = await invokeForOrigin(method, body, defaultOrigin);
    const parsed: unknown = await response.json().catch(() => ({ ok: response.ok }));
    return isObject(parsed) && typeof parsed.ok === "boolean"
      ? (parsed as SlackApiResponse)
      : { ok: response.ok };
  }

  function reserveUploadToken(token: string): boolean {
    const pending = pendingUploadsByToken.get(token);
    if (pending === undefined || pending.inFlight || pending.uploaded) return false;
    pending.inFlight = true;
    return true;
  }

  function releaseUploadReservation(token: string): void {
    const pending = pendingUploadsByToken.get(token);
    if (pending !== undefined && !pending.uploaded) {
      pending.inFlight = false;
    }
  }

  function completeUploadBytes(
    token: string,
    bytes: Uint8Array,
  ): { readonly error?: string; readonly ok: boolean; readonly status: number } {
    const pending = pendingUploadsByToken.get(token);
    if (pending === undefined || pending.uploaded) {
      return { error: "file_not_found", ok: false, status: 404 };
    }
    if (pending.declaredLength !== undefined && bytes.byteLength !== pending.declaredLength) {
      pending.inFlight = false;
      return { error: "invalid_length", ok: false, status: 400 };
    }
    pendingUploadsByToken.delete(token);
    pending.bytes = new Uint8Array(bytes);
    pending.uploaded = true;
    pending.inFlight = false;
    return { ok: true, status: 200 };
  }

  function hasActionToken(token: string): boolean {
    const capability = actionCapabilities.get(token);
    if (capability === undefined) return false;
    if (Date.now() > capability.expiresAtMs || capability.remainingUses <= 0) {
      actionCapabilities.delete(token);
      return false;
    }
    return true;
  }

  function handleActionCallback(
    token: string,
    body: Record<string, unknown>,
    origin: string,
  ): { readonly error?: string; readonly ok: boolean; readonly status: number } {
    const capability = actionCapabilities.get(token);
    if (
      capability === undefined ||
      Date.now() > capability.expiresAtMs ||
      capability.remainingUses <= 0
    ) {
      actionCapabilities.delete(token);
      return { error: "expired_url", ok: false, status: 401 };
    }
    capability.remainingUses -= 1;
    if (capability.remainingUses <= 0) {
      actionCapabilities.delete(token);
    }

    const normalized = normalizeBody(body);
    let result: SlackApiResponse;
    if (normalized.delete_original === true) {
      result = deleteStoredMessage(capability.channelId, capability.messageTs, true);
    } else if (normalized.replace_original === true) {
      result = updateStoredMessage(
        capability.channelId,
        capability.messageTs,
        normalized,
        origin,
        true,
      );
    } else if (normalized.response_type === "in_channel") {
      result = handleChatPostMessage(
        {
          ...normalized,
          channel: capability.channelId,
          ...(capability.threadTs !== undefined && { thread_ts: capability.threadTs }),
        },
        origin,
      );
    } else {
      result = handleChatPostEphemeral({
        ...normalized,
        channel: capability.channelId,
        ...(capability.threadTs !== undefined && { thread_ts: capability.threadTs }),
        user: capability.userId,
      });
    }

    recordCall(
      "response_url",
      { ...normalized, channel: capability.channelId, message_ts: capability.messageTs },
      result,
    );
    if (result.ok !== true) {
      return { error: result.error ?? "action_failed", ok: false, status: 404 };
    }
    return { ok: true, status: 200 };
  }

  async function handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const authHeader = request.headers.get("authorization") ?? undefined;

    if (url.pathname.startsWith("/api/")) {
      if (request.method !== "POST") {
        return Response.json({ error: "method_not_allowed", ok: false }, { status: 405 });
      }
      if (!bearerTokenMatches(authHeader, botToken)) {
        return Response.json({ error: "invalid_auth", ok: false }, { status: 200 });
      }
      const method = url.pathname.slice("/api/".length);
      const rawBody = await request.text();
      const body = decodeSlackRequestPayload(request.headers.get("content-type"), rawBody);
      return invokeForOrigin(method, body, url.origin);
    }
    if (url.pathname.startsWith("/uploads/")) {
      if (request.method !== "POST") {
        return Response.json({ error: "method_not_allowed", ok: false }, { status: 405 });
      }
      const token = url.pathname.slice("/uploads/".length);
      if (!reserveUploadToken(token)) {
        return Response.json({ error: "file_not_found", ok: false }, { status: 404 });
      }
      try {
        const bytes = new Uint8Array(await request.arrayBuffer());
        const outcome = completeUploadBytes(token, bytes);
        return outcome.ok
          ? new Response("ok", { status: 200 })
          : Response.json({ error: outcome.error, ok: false }, { status: outcome.status });
      } catch (error) {
        releaseUploadReservation(token);
        throw error;
      }
    }
    if (url.pathname.startsWith("/files/")) {
      if (request.method !== "GET") {
        return Response.json({ error: "method_not_allowed", ok: false }, { status: 405 });
      }
      if (!bearerTokenMatches(authHeader, botToken)) {
        return new Response("unauthorized", { status: 401 });
      }
      const fileId = url.pathname.slice("/files/".length).split("/")[0];
      const entry = fileId !== undefined ? filesById.get(fileId) : undefined;
      if (entry === undefined) {
        return new Response("not found", { status: 404 });
      }
      return new Response(Buffer.from(entry.bytes), {
        headers: { "content-type": entry.mediaType },
        status: 200,
      });
    }
    if (url.pathname.startsWith("/actions/")) {
      if (request.method !== "POST") {
        return Response.json({ error: "method_not_allowed", ok: false }, { status: 405 });
      }
      const token = url.pathname.slice("/actions/".length);
      if (!hasActionToken(token)) {
        return Response.json({ error: "expired_url", ok: false }, { status: 401 });
      }
      const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
      if (!contentType.includes("application/json")) {
        return Response.json({ error: "invalid_content_type", ok: false }, { status: 400 });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await request.text());
      } catch {
        return Response.json({ error: "invalid_json", ok: false }, { status: 400 });
      }
      if (!isObject(parsed)) {
        return Response.json({ error: "invalid_json", ok: false }, { status: 400 });
      }
      const result = handleActionCallback(token, parsed, url.origin);
      return result.ok
        ? new Response("ok", { status: 200 })
        : Response.json({ error: result.error, ok: false }, { status: result.status });
    }
    return new Response("not found", { status: 404 });
  }

  const simulatorFetch: SlackFetch = (input, init) => {
    const request =
      input instanceof Request && init === undefined ? input : new Request(input, init);
    return handleRequest(request);
  };

  function mintResponseUrl(
    input: {
      readonly channelId: string;
      readonly messageTs: string;
      readonly threadTs?: string;
      readonly userId: string;
    },
    origin: string,
  ): string {
    const token = randomBytes(24).toString("hex");
    actionCapabilities.set(token, {
      channelId: input.channelId,
      expiresAtMs: Date.now() + ACTION_TOKEN_TTL_MS,
      messageTs: input.messageTs,
      remainingUses: ACTION_TOKEN_MAX_USES,
      ...(input.threadTs !== undefined && { threadTs: input.threadTs }),
      userId: input.userId,
    });
    return `${origin}/actions/${token}`;
  }

  function identity() {
    return { appId, botUserId, teamId };
  }

  function signRequest(requestOptions: SlackSignRequestOptions): Request {
    return buildSignedSlackRequest(signingSecret, requestOptions, webhookUrl);
  }

  function requireOrSeedUser(userId: string, allowSeed: boolean): SlackSimulatedUser {
    const existing = users.get(userId);
    if (existing !== undefined) return existing;
    if (strict) {
      throw new Error(`Strict mode: Slack user "${userId}" is not seeded in the simulator.`);
    }
    return allowSeed ? upsertUser({ id: userId }) : buildDefaultUser(userId);
  }

  function buildMessageRequestWithOrigin(
    requestOptions: SlackMessageRequestOptions,
    origin: string,
  ): {
    readonly channelId: string;
    readonly request: Request;
    readonly threadTs?: string;
    readonly ts: string;
  } {
    const userId = requestOptions.userId ?? DEFAULT_USER_ID;
    const explicitCodeChannel = requestOptions.codeChannel === true;
    const explicitDm = requestOptions.dm === true && !explicitCodeChannel;
    const shouldSeed = requestOptions.seed !== false;

    requireOrSeedUser(userId, shouldSeed);
    let channelId: string;
    if (requestOptions.channelId !== undefined) {
      channelId = requestOptions.channelId;
    } else if (explicitDm) {
      const dmChannel = openOrCreateDm(userId)?.channel;
      if (dmChannel === undefined) {
        throw new Error(
          `Strict mode: Slack DM for user "${userId}" is not seeded in the simulator.`,
        );
      }
      channelId = dmChannel.id;
    } else {
      channelId = explicitCodeChannel ? DEFAULT_CODE_CHANNEL_ID : DEFAULT_CHANNEL_ID;
    }

    const existingChannel = channels.get(channelId);
    if (strict && existingChannel === undefined) {
      throw new Error(`Strict mode: Slack channel "${channelId}" is not seeded in the simulator.`);
    }

    const channelKind: SlackSimulatedChannelKind =
      existingChannel?.kind ?? (explicitDm ? "im" : inferChannelKind({ id: channelId }));
    const isCodeChannel = explicitCodeChannel || existingChannel?.codeChannel === true;
    const mention =
      requestOptions.mention ??
      (channelKind !== "im" && !isCodeChannel && requestOptions.editedTs === undefined);
    const text =
      mention && !requestOptions.text.includes(`<@${botUserId}>`)
        ? `<@${botUserId}> ${requestOptions.text}`
        : requestOptions.text;
    const ts = requestOptions.ts ?? nextTs();

    if (shouldSeed && !strict) {
      upsertChannel({
        ...(isCodeChannel && { codeChannel: true }),
        ...(channelKind === "im" && { dmUserId: userId }),
        id: channelId,
        kind: channelKind,
      });
    }

    const seededFiles =
      requestOptions.files !== undefined
        ? requestOptions.files.map((file) =>
            storeFileEntry({
              ...file,
              channelId,
              ...(requestOptions.threadTs !== undefined && { threadTs: requestOptions.threadTs }),
            }),
          )
        : undefined;

    let effectiveThreadTs = requestOptions.threadTs;
    let previousText = requestOptions.previousText;
    if (requestOptions.editedTs !== undefined) {
      const prior = findMessageEntry(channelId, requestOptions.editedTs);
      if (prior !== undefined) {
        previousText ??= prior.text;
        effectiveThreadTs ??= prior.threadTs;
        if (shouldSeed) prior.text = text;
      } else if (shouldSeed) {
        storeMessage({
          channelId,
          reactions: [],
          text,
          ...(effectiveThreadTs !== undefined && { threadTs: effectiveThreadTs }),
          ts: requestOptions.editedTs,
          userId,
        });
      }
    } else if (shouldSeed) {
      storeMessage({
        ...(requestOptions.attachments !== undefined && {
          attachments: requestOptions.attachments,
        }),
        ...(requestOptions.blocks !== undefined && { blocks: requestOptions.blocks }),
        ...(requestOptions.botId !== undefined && { botId: requestOptions.botId }),
        channelId,
        ...(seededFiles !== undefined && { files: seededFiles.map((item) => item.id) }),
        reactions: [],
        text,
        ...(effectiveThreadTs !== undefined && { threadTs: effectiveThreadTs }),
        ts,
        userId,
      });
    }

    const envelope = buildMessageEventEnvelope(identity(), {
      ...(requestOptions.actionToken !== undefined && { actionToken: requestOptions.actionToken }),
      ...(requestOptions.attachments !== undefined && { attachments: requestOptions.attachments }),
      ...(requestOptions.blocks !== undefined && { blocks: requestOptions.blocks }),
      ...(requestOptions.botId !== undefined && { botId: requestOptions.botId }),
      channelId,
      channelKind,
      ...(requestOptions.editedTs !== undefined && { editedTs: requestOptions.editedTs }),
      ...(requestOptions.eventId !== undefined && { eventId: requestOptions.eventId }),
      eventTime: Math.floor(getNow() / 1_000),
      ...(seededFiles !== undefined && {
        files: seededFiles.map((item) => toWireFile(item, origin)),
      }),
      mention,
      ...(previousText !== undefined && { previousText }),
      ...(requestOptions.subtype !== undefined && { subtype: requestOptions.subtype }),
      text,
      ...(effectiveThreadTs !== undefined && { threadTs: effectiveThreadTs }),
      ts,
      userId,
    });

    return {
      channelId,
      request: signRequest({
        body: JSON.stringify(envelope),
        contentType: "application/json",
        ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
        ...(requestOptions.url !== undefined && { url: requestOptions.url }),
      }),
      ...(effectiveThreadTs !== undefined && { threadTs: effectiveThreadTs }),
      ts,
    };
  }

  function buildActionRequestWithOrigin(
    requestOptions: SlackActionRequestOptions,
    origin: string,
  ): Request {
    const userId =
      requestOptions.userId ?? requestOptions.action.ephemeralUserId ?? DEFAULT_USER_ID;
    const user = requireOrSeedUser(userId, true);
    const responseUrl =
      requestOptions.responseUrl ??
      mintResponseUrl(
        {
          channelId: requestOptions.action.channelId,
          messageTs: requestOptions.action.messageTs,
          ...(requestOptions.action.threadTs !== undefined && {
            threadTs: requestOptions.action.threadTs,
          }),
          userId: user.id,
        },
        origin,
      );
    const body = buildBlockActionsBody(identity(), requestOptions, user, responseUrl);
    return signRequest({
      body,
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      ...(requestOptions.url !== undefined && { url: requestOptions.url }),
    });
  }

  function buildSlashCommandRequestWithOrigin(
    requestOptions: SlackSlashCommandRequestOptions,
    origin: string,
  ): Request {
    const user = requireOrSeedUser(requestOptions.userId ?? DEFAULT_USER_ID, true);
    const channelId = requestOptions.channelId ?? DEFAULT_CHANNEL_ID;
    const channel = resolveChannel(channelId);
    if (channel === undefined) {
      throw new Error(`Strict mode: Slack channel "${channelId}" is not seeded in the simulator.`);
    }
    const responseUrl =
      requestOptions.responseUrl ??
      mintResponseUrl({ channelId: channel.id, messageTs: nextTs(), userId: user.id }, origin);
    return signRequest({
      body: buildSlashCommandBody(identity(), requestOptions, user, channel, responseUrl),
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      ...(requestOptions.url !== undefined && { url: requestOptions.url }),
    });
  }

  function viewSubmissionRequest(requestOptions: SlackViewSubmissionRequestOptions): Request {
    const user = requireOrSeedUser(requestOptions.userId ?? DEFAULT_USER_ID, true);
    return signRequest({
      body: buildViewSubmissionBody(identity(), requestOptions, user),
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      ...(requestOptions.url !== undefined && { url: requestOptions.url }),
    });
  }

  function viewClosedRequest(requestOptions: SlackViewClosedRequestOptions): Request {
    const user = requireOrSeedUser(requestOptions.userId ?? DEFAULT_USER_ID, true);
    return signRequest({
      body: buildViewClosedBody(identity(), requestOptions, user),
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      ...(requestOptions.url !== undefined && { url: requestOptions.url }),
    });
  }

  function shortcutRequest(requestOptions: SlackShortcutRequestOptions): Request {
    const user = requireOrSeedUser(requestOptions.userId ?? DEFAULT_USER_ID, true);
    const channel =
      requestOptions.channelId === undefined ? undefined : resolveChannel(requestOptions.channelId);
    if (requestOptions.channelId !== undefined && channel === undefined) {
      throw new Error(
        `Strict mode: Slack channel "${requestOptions.channelId}" is not seeded in the simulator.`,
      );
    }
    return signRequest({
      body: buildShortcutBody(identity(), requestOptions, user, channel),
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      ...(requestOptions.url !== undefined && { url: requestOptions.url }),
    });
  }

  function stopRequest(requestOptions: SlackStopRequestOptions): Request {
    const userId = requestOptions.userId ?? DEFAULT_USER_ID;
    const envelope = buildStopEventEnvelope(
      identity(),
      requestOptions,
      nextTs(),
      Math.floor(getNow() / 1_000),
      userId,
    );
    return signRequest({
      body: JSON.stringify(envelope),
      contentType: "application/json",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      ...(requestOptions.url !== undefined && { url: requestOptions.url }),
    });
  }

  function eventRequest(requestOptions: SlackCustomEventRequestOptions): Request {
    const envelope = buildCustomEventEnvelope(
      identity(),
      requestOptions,
      Math.floor(getNow() / 1_000),
    );
    return signRequest({
      body: JSON.stringify(envelope),
      contentType: "application/json",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      ...(requestOptions.url !== undefined && { url: requestOptions.url }),
    });
  }

  function listMessages(
    channelId: string,
    threadTs?: string,
    origin = defaultOrigin,
  ): SlackSimulatedMessage[] {
    const list = messagesByChannel.get(channelId) ?? [];
    const filtered =
      threadTs === undefined
        ? list
        : list.filter((entry) => entry.ts === threadTs || entry.threadTs === threadTs);
    return filtered.map((entry) => snapshotMessage(entry, origin));
  }

  function latestReply(channelId: string, threadTs?: string): string | undefined {
    const items = listMessages(channelId, threadTs)
      .filter(
        (message) =>
          (message.userId === botUserId || message.botId === botId) &&
          message.ephemeralUserId === undefined &&
          !isInteractivePromptOrPlan(message) &&
          message.text.trim().length > 0,
      )
      .sort((left, right) => compareSlackTs(left.ts, right.ts));
    return items.at(-1)?.text;
  }

  function findActions(query: SlackFindActionsOptions): SlackSimulatedAction[] {
    return listMessages(query.channelId, query.threadTs)
      .flatMap(extractMessageActions)
      .filter((action) => matchesActionQuery(action, query));
  }

  function listFiles(
    channelId?: string,
    threadTs?: string,
    origin = defaultOrigin,
  ): SlackSimulatedFile[] {
    return [...filesById.values()]
      .filter((file) => {
        if (channelId !== undefined && file.channelId !== channelId) return false;
        if (threadTs !== undefined && file.threadTs !== threadTs) return false;
        return true;
      })
      .map((entry) => materializeFile(entry, origin));
  }

  function callsSince(since: number): SlackRecordedApiCall[] {
    const start = Number.isInteger(since) && since > 0 ? since : 0;
    return calls.filter((entry) => entry.index >= start);
  }

  function waitForCall(
    predicate: (call: SlackRecordedApiCall) => boolean,
    waitOptions: SlackWaitForCallOptions = {},
  ): Promise<SlackRecordedApiCall> {
    const since = waitOptions.since ?? 0;
    const timeoutMs = waitOptions.timeoutMs ?? 5_000;
    const signal = waitOptions.signal;
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("Wait aborted."),
      );
    }

    try {
      const existing = calls.find((entry) => entry.index >= since && predicate(entry));
      if (existing !== undefined) return Promise.resolve(existing);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    return new Promise<SlackRecordedApiCall>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        callWaiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Wait aborted."));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for a matching Slack call.`));
      }, timeoutMs);
      const waiter: CallWaiter = {
        onCall(entry) {
          if (entry.index < since) return;
          try {
            if (!predicate(entry)) return;
          } catch (error) {
            cleanup();
            reject(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          cleanup();
          resolve(entry);
        },
        onReset() {
          cleanup();
          reject(new Error("Slack simulator was reset while waiting for a call."));
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      callWaiters.add(waiter);
    });
  }

  function reset(): void {
    resetGeneration += 1;
    for (const waiter of Array.from(callWaiters)) waiter.onReset();
    callWaiters.clear();
    calls.length = 0;
    users.clear();
    channels.clear();
    messagesByChannel.clear();
    filesById.clear();
    pendingUploadsByToken.clear();
    pendingUploadsById.clear();
    threadStatuses.clear();
    sessionStatuses.clear();
    viewsById.clear();
    actionCapabilities.clear();
    seedInitialState();
  }

  const credentials: SlackChannelCredentials = {
    botToken,
    signingSecret,
  };

  function channelOptions(): SlackSimulatorChannelOptions {
    return {
      api: {
        apiBaseUrl: `${defaultOrigin}/api/`,
        fetch: simulatorFetch,
        fileBaseUrl: `${defaultOrigin}/files/`,
      },
      credentials,
    };
  }

  const simulator: SlackSimulator = {
    actionRequest: (requestOptions) => buildActionRequestWithOrigin(requestOptions, defaultOrigin),
    appId,
    botId,
    botToken,
    botUserId,
    get calls(): readonly SlackRecordedApiCall[] {
      return [...calls];
    },
    callsSince,
    channelOptions,
    get channels(): readonly SlackSimulatedChannel[] {
      return [...channels.values()];
    },
    eventRequest,
    files: (channelId, threadTs) => listFiles(channelId, threadTs, defaultOrigin),
    findActions,
    invoke,
    latestReply,
    messageRequest: (requestOptions) =>
      buildMessageRequestWithOrigin(requestOptions, defaultOrigin).request,
    messages: (channelId, threadTs) => listMessages(channelId, threadTs, defaultOrigin),
    origin: defaultOrigin,
    reactions(channelId: string, ts: string): SlackSimulatedReaction[] {
      const message = findMessageEntry(channelId, ts);
      return message === undefined ? [] : message.reactions.map((entry) => ({ ...entry }));
    },
    readFile(fileId: string): Uint8Array | undefined {
      const entry = filesById.get(fileId);
      return entry === undefined ? undefined : new Uint8Array(entry.bytes);
    },
    reset,
    seed,
    seedFile,
    seedMessage,
    sessionStatus(channelId: string, threadTs?: string): SlackSessionStatus | undefined {
      return sessionStatuses.get(statusKey(channelId, threadTs));
    },
    shortcutRequest,
    signRequest,
    signingSecret,
    slashCommandRequest: (requestOptions) =>
      buildSlashCommandRequestWithOrigin(requestOptions, defaultOrigin),
    stopRequest,
    teamId,
    threadStatus(channelId: string, threadTs: string): string | undefined {
      return threadStatuses.get(statusKey(channelId, threadTs));
    },
    upsertChannel,
    upsertUser,
    get users(): readonly SlackSimulatedUser[] {
      return [...users.values()];
    },
    viewClosedRequest,
    viewSubmissionRequest,
    get views(): readonly SlackSimulatedView[] {
      return [...viewsById.values()];
    },
    waitForCall,
    webhookUrl,
  };

  runtimeBySimulator.set(simulator, {
    authorizeBotToken: (authorization) => bearerTokenMatches(authorization, botToken),
    buildActionRequestWithOrigin,
    buildMessageRequestWithOrigin,
    buildSlashCommandRequestWithOrigin,
    completeUploadBytes,
    handleRequest,
    hasActionToken,
    releaseUploadReservation,
    reserveUploadToken,
    snapshotState: (origin) => ({
      channels: [...channels.values()],
      files: listFiles(undefined, undefined, origin),
      messages: Object.fromEntries(
        [...messagesByChannel.entries()].map(([id, list]) => [
          id,
          list.map((entry) => snapshotMessage(entry, origin)),
        ]),
      ),
      sessionStatuses: Object.fromEntries(sessionStatuses.entries()),
      threadStatuses: Object.fromEntries(threadStatuses.entries()),
      users: [...users.values()],
      views: [...viewsById.values()],
    }),
  });

  return simulator;
}
