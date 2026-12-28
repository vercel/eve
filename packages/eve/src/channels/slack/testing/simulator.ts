import { randomBytes, timingSafeEqual } from "node:crypto";

import type { BlockKitBlock } from "#channels/slack/blocks.js";
import type { SlackSessionStatus } from "#channels/slack/session-status.js";
import type {
  SlackApiResponse,
  SlackFetch,
  SlackTransportOptions,
} from "#channels/slack/transport.js";
import type { SlackChannelCredentials } from "#channels/slack/types.js";
import { extractMessageActions, matchesActionFilter } from "#channels/slack/testing/actions.js";
import {
  buildBlockActionsBody,
  buildMessageEventEnvelope,
  buildSignedSlackRequest,
  buildSlashCommandBody,
  buildStopEventEnvelope,
  buildViewClosedBody,
  buildViewSubmissionBody,
} from "#channels/slack/testing/signing.js";
import { startSlackSimulatorServer } from "#channels/slack/testing/server.js";
import type {
  SlackActionFilter,
  SlackActionRequestOptions,
  SlackJsonObject,
  SlackMessageRequestOptions,
  SlackRecordedApiCall,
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
  SlackSimulatorServer,
  SlackSimulatorServerOptions,
  SlackSlashCommandRequestOptions,
  SlackStopRequestOptions,
  SlackViewClosedRequestOptions,
  SlackViewSubmissionRequestOptions,
} from "#channels/slack/testing/types.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";

const DEFAULT_TEAM_ID = "T0EVESIM01";
const DEFAULT_APP_ID = "A0EVESIM01";
const DEFAULT_BOT_USER_ID = "U0EVEBOT01";
const DEFAULT_BOT_ID = "B0EVEBOT01";
const DEFAULT_BOT_NAME = "eve-simulator";
const DEFAULT_USER_ID = "U0SIMUSER1";
const DEFAULT_CHANNEL_ID = "C0SIMCHAN1";
const DEFAULT_DM_CHANNEL_ID = "D0SIMDM001";
const DEFAULT_CODE_CHANNEL_ID = "C0SIMCODE1";
const DEFAULT_ORIGIN = "http://slack.sim.invalid";

const VALID_SESSION_STATUSES: ReadonlySet<string> = new Set(["active", "processing", "suspended"]);

interface StoredFileEntry {
  readonly file: SlackSimulatedFile;
  readonly bytes: Uint8Array;
}

interface PendingUploadEntry {
  readonly id: string;
  readonly filename: string;
  readonly altText?: string;
  readonly token: string;
  uploaded: boolean;
  bytes: Uint8Array;
}

interface MutableMessageEntry {
  readonly channelId: string;
  readonly ts: string;
  readonly threadTs?: string;
  readonly userId?: string;
  readonly botId?: string;
  readonly username?: string;
  text: string;
  markdownText?: string;
  blocks?: readonly BlockKitBlock[];
  files?: readonly SlackSimulatedFile[];
  readonly reactions: SlackSimulatedReaction[];
  readonly ephemeralUserId?: string;
}

interface InternalSimulatorHooks {
  readonly authorizeToken: (authorization: string | undefined) => boolean;
  readonly consumeUpload: (token: string, bytes: Uint8Array) => boolean;
  readonly getFileEntry: (fileId: string) => StoredFileEntry | undefined;
  readonly handleActionUrl: (
    channelId: string,
    messageTs: string,
    token: string,
    body: SlackJsonObject,
  ) => { readonly ok: boolean; readonly status: number };
  readonly invokeRaw: (method: string, body: SlackJsonObject) => Promise<Response>;
  readonly setActiveOrigin: (origin: string | undefined) => void;
  readonly snapshotState: () => SlackJsonObject;
}

const internalHooksBySimulator = new WeakMap<SlackSimulator, InternalSimulatorHooks>();

export function getSlackSimulatorInternalHooks(simulator: SlackSimulator): InternalSimulatorHooks {
  const hooks = internalHooksBySimulator.get(simulator);
  if (hooks === undefined) {
    throw new TypeError("Expected a SlackSimulator created by createSlackSimulator().");
  }
  return hooks;
}

function toBytes(input: Uint8Array | string): Uint8Array {
  return typeof input === "string" ? Buffer.from(input, "utf8") : new Uint8Array(input);
}

function readBlocks(value: unknown): readonly BlockKitBlock[] | undefined {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is BlockKitBlock => isObject(entry));
  }
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((entry): entry is BlockKitBlock => isObject(entry));
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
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

function readJsonObject(value: unknown): SlackJsonObject | undefined {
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

function readMessageText(body: SlackJsonObject): string {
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

function normalizeBody(body: SlackJsonObject): SlackJsonObject {
  const normalized: SlackJsonObject = { ...body };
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

export function decodeSlackRequestPayload(
  contentType: string | null,
  rawBody: string,
): SlackJsonObject {
  if (rawBody.trim().length === 0) return {};
  const lower = contentType?.toLowerCase() ?? "";
  if (lower.includes("application/json") || rawBody.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      return isObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  const record: SlackJsonObject = {};
  for (const [key, value] of new URLSearchParams(rawBody)) {
    record[key] =
      value.startsWith("[") || value.startsWith("{")
        ? (readJsonArray(value) ?? readJsonObject(value) ?? value)
        : value;
  }
  return record;
}

function inferChannelKind(input: SlackSimulatedChannelInput): SlackSimulatedChannelKind {
  if (input.kind !== undefined) return input.kind;
  if (input.codeChannel === true || input.id.startsWith("C0SIMCODE")) return "code";
  if (input.id.startsWith("D")) return "im";
  if (input.isPrivate === true || input.id.startsWith("G")) return "private";
  return "public";
}

function isPlanCard(message: SlackSimulatedMessage): boolean {
  if (message.blocks === undefined) return false;
  return message.blocks.some(
    (block) => block.type === "plan" || block.type === "task_card" || block.type === "actions",
  );
}

function compareTsRange(
  ts: string,
  oldest: string | undefined,
  latest: string | undefined,
  inclusive: boolean,
): boolean {
  if (oldest !== undefined) {
    if (inclusive ? ts < oldest : ts <= oldest) return false;
  }
  if (latest !== undefined) {
    if (inclusive ? ts > latest : ts >= latest) return false;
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

function bearerTokenMatches(authorization: string | undefined, expectedToken: string): boolean {
  if (authorization === undefined) return false;
  const expected = `Bearer ${expectedToken}`;
  const providedBytes = Buffer.from(authorization, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (providedBytes.byteLength !== expectedBytes.byteLength) return false;
  return timingSafeEqual(providedBytes, expectedBytes);
}

/**
 * Creates a stateful in-memory Slack workspace simulator compatible with `slackChannel()`.
 *
 * Supports in-process testing via `simulator.channelOptions()` and `simulator.fetch`, signed
 * inbound Slack webhook builders for mentions, DMs, thread replies, edits, file shares, code
 * channels, Block Kit button clicks, modals, slash commands, and native Stop events, plus an
 * optional hardened loopback HTTP server via `simulator.listen()`.
 */
export function createSlackSimulator(options: SlackSimulatorOptions = {}): SlackSimulator {
  const teamId = options.teamId ?? DEFAULT_TEAM_ID;
  const appId = options.appId ?? DEFAULT_APP_ID;
  const botUserId = options.botUserId ?? DEFAULT_BOT_USER_ID;
  const botId = options.botId ?? DEFAULT_BOT_ID;
  const botName = options.botName ?? DEFAULT_BOT_NAME;
  const botToken = options.botToken ?? `xoxb-eve-sim-${randomBytes(12).toString("hex")}`;
  const signingSecret = options.signingSecret ?? randomBytes(24).toString("hex");
  const baseOrigin = (options.origin ?? DEFAULT_ORIGIN).replace(/\/+$/u, "");
  const strict = options.strict ?? false;
  const getNow = options.now ?? Date.now;
  const methodOverrides: Readonly<Record<string, SlackSimulatorMethodHandler>> =
    options.methods ?? {};

  let activeOrigin: string | undefined;
  const currentOrigin = () => activeOrigin ?? baseOrigin;
  const currentApiBaseUrl = () => `${currentOrigin()}/api/`;
  const currentFileBaseUrl = () => `${currentOrigin()}/files/`;

  const calls: SlackRecordedApiCall[] = [];
  const users = new Map<string, SlackSimulatedUser>();
  const channels = new Map<string, SlackSimulatedChannel>();
  const messagesByChannel = new Map<string, MutableMessageEntry[]>();
  const filesById = new Map<string, StoredFileEntry>();
  const pendingUploadsByToken = new Map<string, PendingUploadEntry>();
  const pendingUploadsById = new Map<string, PendingUploadEntry>();
  const threadStatuses = new Map<string, string>();
  const sessionStatuses = new Map<string, SlackSessionStatus>();
  const viewsById = new Map<string, SlackSimulatedView>();
  const validActionTokens = new Set<string>();

  let lastTsSeconds = 0;
  let lastTsMicros = 0;
  let codeChannelSeq = 2;
  let dmChannelSeq = 2;
  let fileSeq = 1;
  let viewSeq = 1;

  function observeTs(ts: string): void {
    const dot = ts.indexOf(".");
    if (dot <= 0) return;
    const seconds = Number.parseInt(ts.slice(0, dot), 10);
    const micros = Number.parseInt(ts.slice(dot + 1), 10);
    if (!Number.isSafeInteger(seconds) || !Number.isSafeInteger(micros)) return;
    if (seconds > lastTsSeconds || (seconds === lastTsSeconds && micros > lastTsMicros)) {
      lastTsSeconds = seconds;
      lastTsMicros = micros;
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

  function buildDefaultUser(id: string): SlackSimulatedUser {
    const isBot = id === botUserId;
    const slug = isBot ? botName : id.toLowerCase();
    return {
      deleted: false,
      displayName: isBot ? botName : `User ${id}`,
      email: `${slug}@sim.local`,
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
    const codeChannel = kind === "code";
    const isPrivate = kind === "private" || kind === "im" || kind === "mpim";
    const defaultName =
      kind === "im"
        ? `dm-${id.toLowerCase()}`
        : codeChannel
          ? "sim-code-channel"
          : isPrivate
            ? "sim-private"
            : "sim-channel";
    return {
      codeChannel,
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
    const kind =
      input.kind !== undefined ? input.kind : input.codeChannel === true ? "code" : existing.kind;
    const codeChannel = input.codeChannel ?? (kind === "code" ? true : existing.codeChannel);
    const isPrivate =
      input.isPrivate ??
      (kind === "private" || kind === "im" || kind === "mpim" ? true : existing.isPrivate);
    const merged: SlackSimulatedChannel = {
      codeChannel,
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

  function toWireUser(user: SlackSimulatedUser): SlackJsonObject {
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

  function toWireChannel(channel: SlackSimulatedChannel): SlackJsonObject {
    const wire: SlackJsonObject = {
      context_team_id: channel.teamId,
      id: channel.id,
      is_archived: channel.isArchived,
      is_channel: channel.kind === "public" || (channel.codeChannel && !channel.isPrivate),
      is_ext_shared: channel.isExtShared,
      is_group: channel.kind === "private" || (channel.codeChannel && channel.isPrivate),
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

  function toWireFile(file: SlackSimulatedFile): SlackJsonObject {
    const urlPrivate = `${currentFileBaseUrl()}${file.id}/${encodeURIComponent(file.name)}`;
    return {
      ...(file.altText !== undefined && { alt_txt: file.altText }),
      id: file.id,
      mimetype: file.mediaType,
      name: file.name,
      size: file.size,
      title: file.title,
      url_private: urlPrivate,
      url_private_download: urlPrivate,
    };
  }

  function snapshotMessage(entry: MutableMessageEntry): SlackSimulatedMessage {
    return {
      ...(entry.blocks !== undefined && { blocks: entry.blocks }),
      ...(entry.botId !== undefined && { botId: entry.botId }),
      channelId: entry.channelId,
      ...(entry.ephemeralUserId !== undefined && { ephemeralUserId: entry.ephemeralUserId }),
      ...(entry.files !== undefined && { files: entry.files }),
      ...(entry.markdownText !== undefined && { markdownText: entry.markdownText }),
      reactions: entry.reactions.map((reaction) => ({ ...reaction })),
      text: entry.text,
      ...(entry.threadTs !== undefined && { threadTs: entry.threadTs }),
      ts: entry.ts,
      ...(entry.userId !== undefined && { userId: entry.userId }),
      ...(entry.username !== undefined && { username: entry.username }),
    };
  }

  function aggregateReactions(reactions: readonly SlackSimulatedReaction[]): SlackJsonObject[] {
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

  function toWireMessage(entry: MutableMessageEntry, replyCount?: number): SlackJsonObject {
    const wire: SlackJsonObject = {
      text: entry.text,
      ts: entry.ts,
      type: "message",
    };
    if (entry.threadTs !== undefined) wire.thread_ts = entry.threadTs;
    if (entry.userId !== undefined) wire.user = entry.userId;
    if (entry.botId !== undefined) wire.bot_id = entry.botId;
    if (entry.username !== undefined) wire.username = entry.username;
    if (entry.blocks !== undefined) wire.blocks = entry.blocks;
    if (entry.files !== undefined) wire.files = entry.files.map(toWireFile);
    if (entry.reactions.length > 0) wire.reactions = aggregateReactions(entry.reactions);
    if (replyCount !== undefined && replyCount > 0) {
      wire.reply_count = replyCount;
      wire.thread_ts = entry.threadTs ?? entry.ts;
    }
    return wire;
  }

  function seedFile(input: SlackSimulatedFileInput): SlackSimulatedFile {
    const id = input.id ?? `F0SIMFILE${fileSeq++}`;
    const bytes = toBytes(input.bytes);
    const urlPrivate = `${currentFileBaseUrl()}${id}/${encodeURIComponent(input.name)}`;
    const file: SlackSimulatedFile = {
      ...(input.altText !== undefined && { altText: input.altText }),
      ...(input.channelId !== undefined && { channelId: input.channelId }),
      id,
      mediaType: input.mediaType ?? "application/octet-stream",
      name: input.name,
      size: bytes.byteLength,
      ...(input.threadTs !== undefined && { threadTs: input.threadTs }),
      title: input.title ?? input.name,
      urlPrivate,
    };
    filesById.set(id, { bytes, file });
    return file;
  }

  function storeMessage(entry: MutableMessageEntry): SlackSimulatedMessage {
    observeTs(entry.ts);
    const list = messagesByChannel.get(entry.channelId) ?? [];
    const existingIndex = list.findIndex((item) => item.ts === entry.ts);
    if (existingIndex >= 0) {
      list[existingIndex] = entry;
    } else {
      list.push(entry);
    }
    messagesByChannel.set(entry.channelId, list);
    return snapshotMessage(entry);
  }

  function seedMessage(input: SlackSimulatedMessageInput): SlackSimulatedMessage {
    if (!channels.has(input.channelId)) {
      upsertChannel({ id: input.channelId });
    }
    const ts = input.ts ?? nextTs();
    const files =
      input.files !== undefined
        ? input.files.map((file) =>
            seedFile({
              ...file,
              channelId: file.channelId ?? input.channelId,
              ...(input.threadTs !== undefined && { threadTs: file.threadTs ?? input.threadTs }),
            }),
          )
        : undefined;
    return storeMessage({
      ...(input.blocks !== undefined && { blocks: input.blocks }),
      ...(input.botId !== undefined && { botId: input.botId }),
      channelId: input.channelId,
      ...(input.ephemeralUserId !== undefined && { ephemeralUserId: input.ephemeralUserId }),
      ...(files !== undefined && { files }),
      ...(input.markdownText !== undefined && { markdownText: input.markdownText }),
      reactions: [],
      text: input.text ?? input.markdownText ?? "",
      ...(input.threadTs !== undefined && { threadTs: input.threadTs }),
      ts,
      ...(input.userId !== undefined && { userId: input.userId }),
      ...(input.username !== undefined && { username: input.username }),
    });
  }

  function seed(payload: SlackSimulatorSeed): void {
    for (const user of payload.users ?? []) upsertUser(user);
    for (const channel of payload.channels ?? []) upsertChannel(channel);
    for (const file of payload.files ?? []) seedFile(file);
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
      kind: "code",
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

  function handleConversationsOpen(body: SlackJsonObject): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    if (channelId !== undefined) {
      const existing = resolveChannel(channelId);
      if (existing === undefined) return { error: "channel_not_found", ok: false };
      return { already_open: true, channel: toWireChannel(existing), ok: true };
    }
    const targetUsers = readStringList(body.users);
    if (targetUsers.length === 0) return { error: "users_list_not_supplied", ok: false };
    const [dmUserId] = targetUsers;
    if (dmUserId === undefined || resolveUser(dmUserId) === undefined) {
      return { error: "user_not_found", ok: false };
    }
    const existingDm = [...channels.values()].find(
      (channel) => channel.kind === "im" && channel.dmUserId === dmUserId,
    );
    if (existingDm !== undefined) {
      return { already_open: true, channel: toWireChannel(existingDm), ok: true };
    }
    const created = upsertChannel({
      dmUserId,
      id: `D0SIMDM${String(dmChannelSeq++).padStart(3, "0")}`,
      kind: "im",
    });
    return { channel: toWireChannel(created), ok: true };
  }

  function handleConversationsHistory(body: SlackJsonObject): SlackApiResponse {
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
      if (entry.threadTs !== undefined && entry.threadTs !== entry.ts) {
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
      .sort((left, right) => right.ts.localeCompare(left.ts));

    const page = paginate(topLevel, limit, cursor);
    return {
      has_more: page.hasMore,
      messages: page.slice.map((entry) => toWireMessage(entry, replyCounts.get(entry.ts))),
      ok: true,
      response_metadata: { next_cursor: page.nextCursor },
    };
  }

  function handleConversationsReplies(body: SlackJsonObject): SlackApiResponse {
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

    const matched = (messagesByChannel.get(channelId) ?? [])
      .filter(
        (entry) =>
          entry.ephemeralUserId === undefined &&
          (entry.ts === rootTs || entry.threadTs === rootTs) &&
          compareTsRange(entry.ts, oldest, latest, inclusive),
      )
      .sort((left, right) => left.ts.localeCompare(right.ts));

    if (matched.length === 0) {
      const hasAnyInThread = (messagesByChannel.get(channelId) ?? []).some(
        (entry) =>
          entry.ephemeralUserId === undefined && (entry.ts === rootTs || entry.threadTs === rootTs),
      );
      if (!hasAnyInThread) return { error: "thread_not_found", ok: false };
    }

    const page = paginate(matched, limit, cursor);
    return {
      has_more: page.hasMore,
      messages: page.slice.map((entry) => toWireMessage(entry)),
      ok: true,
      response_metadata: { next_cursor: page.nextCursor },
    };
  }

  function handleChatPostMessage(body: SlackJsonObject): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    const ts = nextTs();
    const threadTs = readNonEmptyString(body.thread_ts);
    const blocks = readBlocks(body.blocks);
    const markdownText = readNonEmptyString(body.markdown_text);
    const entry: MutableMessageEntry = {
      ...(blocks !== undefined && { blocks }),
      botId,
      channelId,
      ...(markdownText !== undefined && { markdownText }),
      reactions: [],
      text: readMessageText(body),
      ...(threadTs !== undefined && { threadTs }),
      ts,
      userId: botUserId,
    };
    storeMessage(entry);
    threadStatuses.delete(statusKey(channelId, threadTs ?? ts));
    return { channel: channelId, message: toWireMessage(entry), ok: true, ts };
  }

  function handleChatUpdate(body: SlackJsonObject): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    const ts = readNonEmptyString(body.ts);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    const existing = ts !== undefined ? findMessageEntry(channelId, ts) : undefined;
    if (existing === undefined || ts === undefined) {
      return { error: "message_not_found", ok: false };
    }
    const hasText = body.text !== undefined || body.markdown_text !== undefined;
    const hasBlocks = body.blocks !== undefined;
    if (hasText || hasBlocks) {
      existing.text = readMessageText(body);
    }
    if (body.markdown_text !== undefined) {
      existing.markdownText = readNonEmptyString(body.markdown_text);
    }
    if (hasBlocks) {
      existing.blocks = readBlocks(body.blocks);
    } else if (hasText) {
      existing.blocks = undefined;
    }
    return {
      channel: channelId,
      message: toWireMessage(existing),
      ok: true,
      text: existing.text,
      ts,
    };
  }

  function handleChatDelete(body: SlackJsonObject): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    const ts = readNonEmptyString(body.ts);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    const list = messagesByChannel.get(channelId);
    const index = list !== undefined && ts !== undefined ? list.findIndex((m) => m.ts === ts) : -1;
    if (list === undefined || index < 0 || ts === undefined) {
      return { error: "message_not_found", ok: false };
    }
    list.splice(index, 1);
    return { channel: channelId, ok: true, ts };
  }

  function handleChatPostEphemeral(body: SlackJsonObject): SlackApiResponse {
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

  function handleReaction(body: SlackJsonObject, mode: "add" | "remove"): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel);
    const ts = readNonEmptyString(body.timestamp);
    const name = readNonEmptyString(body.name);
    if (channelId === undefined || resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    if (name === undefined) return { error: "invalid_name", ok: false };
    const message = ts !== undefined ? findMessageEntry(channelId, ts) : undefined;
    if (message === undefined) return { error: "message_not_found", ok: false };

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

  function handleCompleteUploadExternal(body: SlackJsonObject): SlackApiResponse {
    const channelId = readNonEmptyString(body.channel_id);
    const threadTs = readNonEmptyString(body.thread_ts);
    const rawFiles = readJsonArray(body.files) ?? [];
    if (channelId !== undefined && resolveChannel(channelId) === undefined) {
      return { error: "channel_not_found", ok: false };
    }
    const completed: SlackSimulatedFile[] = [];
    for (const entry of rawFiles) {
      if (!isObject(entry)) return { error: "file_not_found", ok: false };
      const id = readNonEmptyString(entry.id);
      const pending = id !== undefined ? pendingUploadsById.get(id) : undefined;
      if (pending === undefined || !pending.uploaded) {
        return { error: "file_not_found", ok: false };
      }
      const title = readNonEmptyString(entry.title) ?? pending.filename;
      const stored = seedFile({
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
    }

    if (channelId !== undefined && completed.length > 0) {
      storeMessage({
        botId,
        channelId,
        files: completed,
        reactions: [],
        text: readNonEmptyString(body.initial_comment) ?? "",
        ...(threadTs !== undefined && { threadTs }),
        ts: nextTs(),
        userId: botUserId,
      });
    }

    return { files: completed.map(toWireFile), ok: true };
  }

  function handleViewMutation(
    body: SlackJsonObject,
    method: "views.open" | "views.update" | "views.push" | "views.publish",
  ): SlackApiResponse {
    const view = readJsonObject(body.view);
    if (view === undefined) return { error: "invalid_arguments", ok: false };
    const id = readNonEmptyString(body.view_id) ?? `V0SIMVIEW${viewSeq++}`;
    const storedView: SlackJsonObject = { ...view, id };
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

  const handlers = new Map<string, (body: SlackJsonObject) => SlackApiResponse>([
    [
      "auth.test",
      () => ({
        bot_id: botId,
        is_enterprise_install: false,
        ok: true,
        team: "eve-simulator",
        team_id: teamId,
        url: `${currentOrigin()}/`,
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
          if (channel.isPrivate) return types.has("private_channel");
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
    ["conversations.open", handleConversationsOpen],
    [
      "conversations.invite",
      (body) => {
        const channelId = readNonEmptyString(body.channel);
        const channel = channelId !== undefined ? resolveChannel(channelId) : undefined;
        if (channel === undefined) return { error: "channel_not_found", ok: false };
        return { channel: toWireChannel(channel), ok: true };
      },
    ],
    ["conversations.history", handleConversationsHistory],
    ["conversations.replies", handleConversationsReplies],
    ["chat.postMessage", handleChatPostMessage],
    ["chat.update", handleChatUpdate],
    ["chat.delete", handleChatDelete],
    ["chat.postEphemeral", handleChatPostEphemeral],
    [
      "chat.getPermalink",
      (body) => {
        const channelId = readNonEmptyString(body.channel);
        const messageTs = readNonEmptyString(body.message_ts);
        if (channelId === undefined || resolveChannel(channelId) === undefined) {
          return { error: "channel_not_found", ok: false };
        }
        if (messageTs === undefined) return { error: "message_not_found", ok: false };
        return {
          channel: channelId,
          ok: true,
          permalink: `${currentOrigin()}/archives/${channelId}/p${messageTs.replace(".", "")}`,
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
        const channelId = `C0SIMCODE${codeChannelSeq++}`;
        const name = readNonEmptyString(body.name) ?? `sim-code-${codeChannelSeq}`;
        const isPrivate = body.is_private === true || body.is_private === "true";
        upsertChannel({ codeChannel: true, id: channelId, isPrivate, kind: "code", name });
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
      (body) => {
        const filename = readNonEmptyString(body.filename);
        if (filename === undefined) return { error: "invalid_arguments", ok: false };
        const id = `F0SIMFILE${fileSeq++}`;
        const token = randomBytes(24).toString("hex");
        const altText = readNonEmptyString(body.alt_txt);
        const pending: PendingUploadEntry = {
          ...(altText !== undefined && { altText }),
          bytes: new Uint8Array(0),
          filename,
          id,
          token,
          uploaded: false,
        };
        pendingUploadsByToken.set(token, pending);
        pendingUploadsById.set(id, pending);
        return {
          file_id: id,
          ok: true,
          upload_url: `${currentOrigin()}/uploads/${token}`,
        };
      },
    ],
    ["files.completeUploadExternal", handleCompleteUploadExternal],
    [
      "files.info",
      (body) => {
        const fileId = readNonEmptyString(body.file);
        const entry = fileId !== undefined ? filesById.get(fileId) : undefined;
        if (entry === undefined) return { error: "file_not_found", ok: false };
        return { file: toWireFile(entry.file), ok: true };
      },
    ],
    ["views.open", (body) => handleViewMutation(body, "views.open")],
    ["views.update", (body) => handleViewMutation(body, "views.update")],
    ["views.push", (body) => handleViewMutation(body, "views.push")],
    ["views.publish", (body) => handleViewMutation(body, "views.publish")],
  ]);

  function runBuiltinHandler(method: string, body: SlackJsonObject): SlackApiResponse {
    const handler = handlers.get(method);
    return handler !== undefined ? handler(body) : { error: "unknown_method", ok: false };
  }

  function recordCall(
    method: string,
    body: SlackJsonObject,
    response: SlackApiResponse,
  ): SlackApiResponse {
    calls.push({
      body,
      index: calls.length,
      method,
      receivedAt: new Date(getNow()).toISOString(),
      response,
    });
    return response;
  }

  async function invokeRaw(method: string, rawBody: SlackJsonObject): Promise<Response> {
    const normalized = normalizeBody(rawBody);
    const override = methodOverrides[method];
    if (override !== undefined) {
      const outcome = await override({
        body: normalized,
        method,
        next: () => runBuiltinHandler(method, normalized),
      });
      if (outcome instanceof Response) {
        const cloned = outcome.clone();
        const parsed = await cloned.json().catch(() => ({ ok: outcome.ok }));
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
    return Response.json(recordCall(method, normalized, runBuiltinHandler(method, normalized)));
  }

  async function invoke(method: string, body: SlackJsonObject = {}): Promise<SlackApiResponse> {
    const response = await invokeRaw(method, body);
    const parsed: unknown = await response.json().catch(() => ({ ok: response.ok }));
    return isObject(parsed) && typeof parsed.ok === "boolean"
      ? (parsed as SlackApiResponse)
      : { ok: response.ok };
  }

  function consumeUpload(token: string, bytes: Uint8Array): boolean {
    const pending = pendingUploadsByToken.get(token);
    if (pending === undefined) return false;
    pendingUploadsByToken.delete(token);
    pending.bytes = new Uint8Array(bytes);
    pending.uploaded = true;
    return true;
  }

  function handleActionUrl(
    channelId: string,
    messageTs: string,
    token: string,
    body: SlackJsonObject,
  ): { readonly ok: boolean; readonly status: number } {
    if (!validActionTokens.has(token)) {
      return { ok: false, status: 401 };
    }
    const normalized = normalizeBody(body);
    if (normalized.delete_original === true) {
      handleChatDelete({ channel: channelId, ts: messageTs });
    } else if (normalized.replace_original === true) {
      handleChatUpdate({ ...normalized, channel: channelId, ts: messageTs });
    } else {
      const target = findMessageEntry(channelId, messageTs);
      handleChatPostMessage({
        ...normalized,
        channel: channelId,
        ...(target?.threadTs !== undefined && { thread_ts: target.threadTs }),
      });
    }
    recordCall(
      "response_url",
      { ...normalized, channel: channelId, message_ts: messageTs },
      { ok: true },
    );
    return { ok: true, status: 200 };
  }

  const simulatorFetch: SlackFetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const method = url.pathname.slice("/api/".length);
      const rawBody = await request.text();
      const body = decodeSlackRequestPayload(request.headers.get("content-type"), rawBody);
      return invokeRaw(method, body);
    }
    if (url.pathname.startsWith("/uploads/")) {
      const token = url.pathname.slice("/uploads/".length);
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (!consumeUpload(token, bytes)) {
        return Response.json({ error: "file_not_found", ok: false }, { status: 404 });
      }
      return new Response("ok", { status: 200 });
    }
    if (url.pathname.startsWith("/files/")) {
      const segments = url.pathname.slice("/files/".length).split("/");
      const fileId = segments[0];
      const entry = fileId !== undefined ? filesById.get(fileId) : undefined;
      if (entry === undefined) {
        return new Response("not found", { status: 404 });
      }
      return new Response(Buffer.from(entry.bytes), {
        headers: { "content-type": entry.file.mediaType },
        status: 200,
      });
    }
    if (url.pathname.startsWith("/actions/")) {
      const segments = url.pathname.slice("/actions/".length).split("/");
      const [channelId, messageTs, token] = segments;
      if (channelId === undefined || messageTs === undefined || token === undefined) {
        return new Response("not found", { status: 404 });
      }
      const rawBody = await request.text();
      const body = decodeSlackRequestPayload(request.headers.get("content-type"), rawBody);
      const result = handleActionUrl(channelId, messageTs, token, body);
      return new Response(result.ok ? "ok" : "unauthorized", { status: result.status });
    }
    return new Response("not found", { status: 404 });
  };

  function mintResponseUrl(channelId: string, messageTs: string): string {
    const token = randomBytes(24).toString("hex");
    validActionTokens.add(token);
    return `${currentOrigin()}/actions/${channelId}/${messageTs}/${token}`;
  }

  function identity() {
    return { appId, botUserId, teamId };
  }

  function signRequest(requestOptions: SlackSignRequestOptions): Request {
    return buildSignedSlackRequest(signingSecret, requestOptions, getNow());
  }

  function messageRequest(requestOptions: SlackMessageRequestOptions): Request {
    const userId = requestOptions.userId ?? DEFAULT_USER_ID;
    const isCodeChannel = requestOptions.codeChannel === true;
    const isDm = requestOptions.dm === true && !isCodeChannel;
    const channelId =
      requestOptions.channelId ??
      (isDm ? DEFAULT_DM_CHANNEL_ID : isCodeChannel ? DEFAULT_CODE_CHANNEL_ID : DEFAULT_CHANNEL_ID);
    const channelType: "channel" | "im" = isDm || channelId.startsWith("D") ? "im" : "channel";
    const mention =
      requestOptions.mention ??
      (channelType === "channel" && !isCodeChannel && requestOptions.editedTs === undefined);
    const text =
      mention && !requestOptions.text.includes(`<@${botUserId}>`)
        ? `<@${botUserId}> ${requestOptions.text}`
        : requestOptions.text;
    const ts = requestOptions.ts ?? nextTs();
    const threadTs = isCodeChannel ? undefined : requestOptions.threadTs;

    if (requestOptions.seed !== false) {
      upsertUser({ id: userId });
      upsertChannel({
        ...(isCodeChannel && { codeChannel: true, kind: "code" }),
        ...(channelType === "im" && { dmUserId: userId, kind: "im" }),
        id: channelId,
      });
    }

    const seededFiles =
      requestOptions.files !== undefined
        ? requestOptions.files.map((file) =>
            seedFile({
              ...file,
              channelId,
              ...(threadTs !== undefined && { threadTs }),
            }),
          )
        : undefined;

    if (requestOptions.seed !== false) {
      if (requestOptions.editedTs !== undefined) {
        const existing = findMessageEntry(channelId, requestOptions.editedTs);
        if (existing !== undefined) {
          existing.text = text;
        } else {
          storeMessage({
            channelId,
            reactions: [],
            text,
            ...(threadTs !== undefined && { threadTs }),
            ts: requestOptions.editedTs,
            userId,
          });
        }
      } else {
        storeMessage({
          channelId,
          ...(seededFiles !== undefined && { files: seededFiles }),
          reactions: [],
          text,
          ...(threadTs !== undefined && { threadTs }),
          ts,
          userId,
        });
      }
    }

    const envelope = buildMessageEventEnvelope(identity(), {
      channelId,
      channelType,
      ...(requestOptions.editedTs !== undefined && { editedTs: requestOptions.editedTs }),
      ...(requestOptions.eventId !== undefined && { eventId: requestOptions.eventId }),
      eventTime: Math.floor(getNow() / 1_000),
      ...(seededFiles !== undefined && { files: seededFiles.map(toWireFile) }),
      mention,
      ...(requestOptions.previousText !== undefined && {
        previousText: requestOptions.previousText,
      }),
      text,
      ...(threadTs !== undefined && { threadTs }),
      ts,
      userId,
    });

    return signRequest({
      body: JSON.stringify(envelope),
      contentType: "application/json",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      url: requestOptions.url,
    });
  }

  function actionRequest(requestOptions: SlackActionRequestOptions): Request {
    const user = upsertUser({ id: requestOptions.userId ?? DEFAULT_USER_ID });
    const responseUrl =
      requestOptions.responseUrl ??
      mintResponseUrl(requestOptions.action.channelId, requestOptions.action.messageTs);
    const body = buildBlockActionsBody(identity(), requestOptions, user, responseUrl);
    return signRequest({
      body,
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      url: requestOptions.url,
    });
  }

  function viewSubmissionRequest(requestOptions: SlackViewSubmissionRequestOptions): Request {
    const user = upsertUser({ id: requestOptions.userId ?? DEFAULT_USER_ID });
    return signRequest({
      body: buildViewSubmissionBody(identity(), requestOptions, user),
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      url: requestOptions.url,
    });
  }

  function viewClosedRequest(requestOptions: SlackViewClosedRequestOptions): Request {
    const user = upsertUser({ id: requestOptions.userId ?? DEFAULT_USER_ID });
    return signRequest({
      body: buildViewClosedBody(identity(), requestOptions, user),
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      url: requestOptions.url,
    });
  }

  function slashCommandRequest(requestOptions: SlackSlashCommandRequestOptions): Request {
    const user = upsertUser({ id: requestOptions.userId ?? DEFAULT_USER_ID });
    const channel = upsertChannel({ id: requestOptions.channelId ?? DEFAULT_CHANNEL_ID });
    const responseUrl = requestOptions.responseUrl ?? mintResponseUrl(channel.id, nextTs());
    return signRequest({
      body: buildSlashCommandBody(identity(), requestOptions, user, channel, responseUrl),
      contentType: "application/x-www-form-urlencoded",
      ...(requestOptions.headers !== undefined && { headers: requestOptions.headers }),
      url: requestOptions.url,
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
      url: requestOptions.url,
    });
  }

  function listMessages(channelId: string, threadTs?: string): SlackSimulatedMessage[] {
    const list = messagesByChannel.get(channelId) ?? [];
    const filtered =
      threadTs === undefined
        ? list
        : list.filter((entry) => entry.ts === threadTs || entry.threadTs === threadTs);
    return filtered.map(snapshotMessage);
  }

  function latestReply(channelId: string, threadTs?: string): string | undefined {
    const items = listMessages(channelId, threadTs);
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const message = items[index];
      if (message === undefined) continue;
      if (message.userId !== botUserId && message.botId !== botId) continue;
      if (message.ephemeralUserId !== undefined) continue;
      if (isPlanCard(message)) continue;
      if (message.text.trim().length > 0) return message.text;
    }
    return undefined;
  }

  function findActions(
    channelId: string,
    threadTs?: string,
    filter?: SlackActionFilter,
  ): SlackSimulatedAction[] {
    return listMessages(channelId, threadTs)
      .flatMap(extractMessageActions)
      .filter((action) => matchesActionFilter(action, filter));
  }

  function listFiles(channelId?: string, threadTs?: string): SlackSimulatedFile[] {
    return [...filesById.values()]
      .map((entry) => entry.file)
      .filter((file) => {
        if (channelId !== undefined && file.channelId !== channelId) return false;
        if (threadTs !== undefined && file.threadTs !== threadTs) return false;
        return true;
      });
  }

  function reset(): void {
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
    validActionTokens.clear();
    lastTsSeconds = 0;
    lastTsMicros = 0;
    codeChannelSeq = 2;
    dmChannelSeq = 2;
    fileSeq = 1;
    viewSeq = 1;
    seedInitialState();
  }

  const credentials: SlackChannelCredentials = {
    botToken,
    signingSecret,
  };

  function channelOptions(): SlackSimulatorChannelOptions {
    return {
      api: {
        apiBaseUrl: currentApiBaseUrl(),
        fetch: simulatorFetch,
        fileBaseUrl: currentFileBaseUrl(),
      },
      credentials,
    };
  }

  const simulator: SlackSimulator = {
    get api(): SlackTransportOptions {
      return {
        apiBaseUrl: currentApiBaseUrl(),
        fetch: simulatorFetch,
        fileBaseUrl: currentFileBaseUrl(),
      };
    },
    get apiBaseUrl(): string {
      return currentApiBaseUrl();
    },
    actionRequest,
    appId,
    botId,
    botToken,
    botUserId,
    get calls(): readonly SlackRecordedApiCall[] {
      return [...calls];
    },
    callsSince(index: number): SlackRecordedApiCall[] {
      const start = Number.isInteger(index) && index > 0 ? index : 0;
      return calls.slice(start);
    },
    channelOptions,
    get channels(): readonly SlackSimulatedChannel[] {
      return [...channels.values()];
    },
    credentials,
    fetch: simulatorFetch,
    get fileBaseUrl(): string {
      return currentFileBaseUrl();
    },
    files: listFiles,
    findActions,
    invoke,
    latestReply,
    listen(serverOptions?: SlackSimulatorServerOptions): Promise<SlackSimulatorServer> {
      return startSlackSimulatorServer(simulator, serverOptions);
    },
    messageRequest,
    messages: listMessages,
    get origin(): string {
      return currentOrigin();
    },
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
    signRequest,
    signingSecret,
    slashCommandRequest,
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
  };

  internalHooksBySimulator.set(simulator, {
    authorizeToken: (authorization) => bearerTokenMatches(authorization, botToken),
    consumeUpload,
    getFileEntry: (fileId) => filesById.get(fileId),
    handleActionUrl,
    invokeRaw,
    setActiveOrigin: (origin) => {
      activeOrigin = origin;
    },
    snapshotState: () => ({
      channels: [...channels.values()],
      files: listFiles(),
      messages: Object.fromEntries(
        [...messagesByChannel.entries()].map(([id, list]) => [id, list.map(snapshotMessage)]),
      ),
      sessionStatuses: Object.fromEntries(sessionStatuses.entries()),
      threadStatuses: Object.fromEntries(threadStatuses.entries()),
      users: [...users.values()],
      views: [...viewsById.values()],
    }),
  });

  return simulator;
}
