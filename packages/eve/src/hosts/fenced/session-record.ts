import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { fromAiSdkMessages, toAiSdkMessage } from "#execution/model-port/message-codec.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { HarnessSession, HarnessStepInput } from "#harness/types.js";
import { activeStepAdmission } from "#kernel/admission.js";
import type { PrincipalAuth } from "#kernel/principal.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import { utf8ByteLength } from "#shared/bytes.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import {
  REACTIONS_STATE_KEY,
  type PendingContinuationDelivery,
  type SessionEndRequest,
} from "#shared/continuation.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { definedFields } from "#shared/objects.js";
import type { JsonObject } from "#shared/json.js";
import type { UploadPolicy } from "#shared/upload-policy.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { sha256HexAsync } from "#shared/sha256.js";
import type { SessionStorage } from "./storage.js";

export const SESSION_RECORD_SCHEMA_VERSION = 1;
export const SESSION_KEY_PREFIX = "session:";
export const ALARM_KEY_PREFIX = "alarm:";
const ALARM_INDEXED_SENTINEL = `${ALARM_KEY_PREFIX}__indexed__`;
const ORPHAN_INTENT_GRACE_MS = 60_000;
const HISTORY_CHUNK_PREFIX = "chunk:";
export const HISTORY_CHUNK_SIZE = 16;

export function alarmStorageKey(sessionId: string, fence: number): string {
  return `${ALARM_KEY_PREFIX}${sessionId}:${fence}`;
}

export function parseAlarmStorageKey(
  key: string,
): { readonly sessionId: string; readonly fence: number } | undefined {
  if (!key.startsWith(ALARM_KEY_PREFIX) || key === ALARM_INDEXED_SENTINEL) return undefined;
  const rest = key.slice(ALARM_KEY_PREFIX.length);
  const sep = rest.lastIndexOf(":");
  if (sep <= 0) return undefined;
  const fence = Number(rest.slice(sep + 1));
  if (!Number.isSafeInteger(fence) || fence < 0) return undefined;
  return { fence, sessionId: rest.slice(0, sep) };
}

export function hasTurnPayload(entry: PendingDelivery | HarnessStepInput): boolean {
  return entry.message !== undefined || (entry.context !== undefined && entry.context.length > 0);
}

export function canAdmitDuringActiveTurn(
  state: SessionRecord["state"],
  entry: PendingDelivery | HarnessStepInput,
  fallbackTurnAuth?: PrincipalAuth | null,
  recordAuth?: SessionAuthRecord,
): boolean {
  if (
    entry.continuationWakes !== undefined &&
    entry.continuationWakes.length > 0 &&
    !hasTurnPayload(entry)
  ) {
    return true;
  }
  const turnAuth = recordAuth === undefined ? fallbackTurnAuth : recordAuth.current;
  return (
    activeStepAdmission(
      entry,
      turnAuth,
      openInteractions(storedProjection(state).view),
      readClientContext(entry),
    ) !== "queue"
  );
}

export const activeTurnOf = (state: SessionRecord["state"]) =>
  activeTurnIdOf(storedProjection(state));

export function hasAdmittablePendingInput(
  record: Pick<SessionRecord, "auth" | "pendingInputs" | "state">,
): boolean {
  if (record.pendingInputs.length === 0) return false;
  if (activeTurnOf(record.state) === undefined) return true;
  return record.pendingInputs.some((entry) =>
    canAdmitDuringActiveTurn(record.state, entry, undefined, record.auth),
  );
}

export const cancelMatchesTurn = (
  cancel: boolean | string | undefined,
  turnId: string | undefined,
): boolean =>
  cancel === true ||
  (turnId !== undefined && typeof cancel === "string" && cancel.length > 0 && cancel === turnId);

export const hasActiveCancel = (
  record: Pick<SessionRecord, "cancelRequested" | "state">,
): boolean =>
  record.cancelRequested !== undefined &&
  cancelMatchesTurn(record.cancelRequested, activeTurnOf(record.state));

export const mergeCancelRequested = (
  existing: true | string | undefined,
  incoming: true | string | undefined,
  activeTurnId: string | undefined,
): true | string | undefined =>
  existing === true || incoming === true
    ? true
    : incoming === undefined || (existing !== undefined && existing === activeTurnId)
      ? existing
      : incoming;

export function alarmWakeAtOf(record: SessionRecord, ended: boolean): number | undefined {
  if (ended) {
    if (hasUndispatchedChannelLines(record)) {
      return record.ownerId !== undefined && record.leaseExpiresAt !== undefined
        ? record.leaseExpiresAt
        : 0;
    }
    return undefined;
  }
  if (record.ownerId !== undefined && record.leaseExpiresAt !== undefined) {
    return record.leaseExpiresAt;
  }
  if (record.wakeAt !== undefined) return record.wakeAt;
  if (
    record.hasRunnableWork === true ||
    hasAdmittablePendingInput(record) ||
    hasActiveCancel(record) ||
    hasUndispatchedChannelLines(record)
  ) {
    return 0;
  }
  return undefined;
}

function alarmOwnerIdOf(record: SessionRecord, ended: boolean): string | undefined {
  if (ended) return undefined;
  if (record.ownerId !== undefined && record.leaseExpiresAt !== undefined) {
    return record.ownerId;
  }
  return undefined;
}

export async function syncAlarmIndex(
  storage: SessionStorage,
  sessionId: string,
  fence: number,
  wakeAt: number | undefined,
  intentAt?: number,
  ownerId?: string,
): Promise<boolean> {
  const key = alarmStorageKey(sessionId, fence);
  if (wakeAt === undefined) {
    await storage.delete(key);
    return true;
  }
  const payload = JSON.stringify(definedFields({ intentAt, ownerId, wakeAt }));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const existing = attempt === 0 && intentAt !== undefined ? undefined : await storage.get(key);
    if (existing?.value === payload) return true;
    const result = await storage.cas(key, existing?.version ?? null, payload);
    if (result.ok) return true;
  }
  return false;
}

async function ensureAlarmIndexBackfilled(
  storage: SessionStorage,
  isEnded: (record: SessionRecord) => boolean,
  onError?: (error: unknown, key: string) => void,
): Promise<void> {
  const marker = await storage.get(ALARM_INDEXED_SENTINEL);
  if (marker !== undefined) return;
  let allSucceeded = true;
  for (const key of await storage.list(SESSION_KEY_PREFIX)) {
    try {
      const entry = await storage.get(key);
      if (entry === undefined) continue;
      const record = parseSessionRecord(entry.value);
      const ended = isEnded(record);
      const wakeAt = alarmWakeAtOf(record, ended);
      if (wakeAt !== undefined) {
        const synced = await syncAlarmIndex(
          storage,
          record.sessionId,
          record.fence,
          wakeAt,
          undefined,
          alarmOwnerIdOf(record, ended),
        );
        if (!synced) allSucceeded = false;
      }
    } catch (error) {
      allSucceeded = false;
      onError?.(error, key);
    }
  }
  if (allSucceeded) {
    await storage.cas(ALARM_INDEXED_SENTINEL, null, "1").catch(() => undefined);
  }
}

export async function scanAlarmIndex(
  storage: SessionStorage,
  at: number,
  isEnded: (record: SessionRecord) => boolean,
  onError?: (error: unknown, key: string) => void,
  isOwnerAlive?: (ownerId: string) => Promise<boolean> | boolean,
): Promise<readonly string[]> {
  await ensureAlarmIndexBackfilled(storage, isEnded, onError);
  const due = new Set<string>();
  const checked = new Set<string>();
  const ownerDead = async (ownerId: string | undefined): Promise<boolean> => {
    if (ownerId === undefined || isOwnerAlive === undefined) return false;
    return !(await Promise.resolve(isOwnerAlive(ownerId)).catch(() => true));
  };
  const isRecordDue = async (record: SessionRecord): Promise<boolean> => {
    if (isSessionDue(record, at)) return true;
    if (isSessionLeaseActive(record, at) && (await ownerDead(record.ownerId))) {
      return isSessionDue({ ...record, leaseExpiresAt: undefined, ownerId: undefined }, at);
    }
    return false;
  };
  for (const key of await storage.list(ALARM_KEY_PREFIX)) {
    const parsedKey = parseAlarmStorageKey(key);
    if (parsedKey === undefined) continue;
    const { fence, sessionId } = parsedKey;
    try {
      const alarmEntry = await storage.get(key);
      if (alarmEntry === undefined) continue;
      const parsed = JSON.parse(alarmEntry.value) as {
        readonly intentAt?: unknown;
        readonly ownerId?: unknown;
        readonly wakeAt?: unknown;
      };
      if (typeof parsed.wakeAt !== "number") continue;
      if (parsed.wakeAt > at) {
        const deadAlarmOwner =
          typeof parsed.ownerId === "string" && (await ownerDead(parsed.ownerId));
        if (!deadAlarmOwner) continue;
      }
      const freshIntent =
        typeof parsed.intentAt === "number" && at - parsed.intentAt < ORPHAN_INTENT_GRACE_MS;
      const sessionEntry = await storage.get(sessionStorageKey(sessionId));
      if (sessionEntry === undefined) {
        if (!freshIntent) await storage.delete(key).catch(() => undefined);
        continue;
      }
      const record = parseSessionRecord(sessionEntry.value);
      const ended = isEnded(record);
      if (ended && !hasUndispatchedChannelLines(record)) {
        await storage.delete(key).catch(() => undefined);
        checked.add(sessionId);
        continue;
      }
      if (record.fence < fence) {
        if (!freshIntent) await storage.delete(key).catch(() => undefined);
        continue;
      }
      if (record.fence > fence) {
        const nextWake = alarmWakeAtOf(record, false);
        let replacementSynced = nextWake === undefined;
        if (nextWake !== undefined) {
          replacementSynced = await syncAlarmIndex(
            storage,
            sessionId,
            record.fence,
            nextWake,
            undefined,
            alarmOwnerIdOf(record, false),
          ).catch(() => false);
        }
        if (replacementSynced) {
          await storage.delete(key).catch(() => undefined);
        }
        if (!checked.has(sessionId) && (await isRecordDue(record))) {
          due.add(record.sessionId);
        }
        checked.add(sessionId);
        continue;
      }
      checked.add(sessionId);
      if (!(await isRecordDue(record))) {
        const nextWake = alarmWakeAtOf(record, false);
        await syncAlarmIndex(
          storage,
          sessionId,
          fence,
          nextWake,
          undefined,
          alarmOwnerIdOf(record, false),
        ).catch(() => undefined);
        continue;
      }
      due.add(record.sessionId);
    } catch (error) {
      onError?.(error, key);
    }
  }
  return [...due];
}

export type SessionActorStatus = "idle" | "running" | "parked";

export interface SessionAuthRecord {
  readonly current: SessionAuthContext | null;
  readonly initiator: SessionAuthContext | null;
  readonly steeredBy?: readonly SessionAuthContext[];
}

export interface SessionReactionsRecord {
  readonly continuation?: {
    readonly delivery: PendingContinuationDelivery;
    readonly turnId: string;
  };
  readonly sessionEnd?: SessionEndRequest;
}

export interface SessionContextSlice {
  readonly auth?: SessionAuthRecord;
  readonly reactions?: SessionReactionsRecord;
  readonly harnessState?: Readonly<Record<string, unknown>>;
  readonly userState?: Readonly<Record<string, unknown>>;
}

export interface ChannelDeliveryMeta {
  readonly channelKey: string;
  readonly continuationToken?: string;
  readonly statePatch?: JsonObject;
  readonly userStatePatch?: JsonObject;
}

export interface ChannelBindingRecord {
  readonly channelKey: string;
  readonly continuationToken?: string;
  readonly state: JsonObject;
  readonly auth: SessionAuthContext | null;
  readonly turnId?: string;
  readonly dispatchedSeq: number;
  readonly retired?: true;
}

export interface PendingDelivery extends HarnessStepInput {
  readonly deliveryId?: string;
  readonly idempotencyKey?: string;
  readonly inputText?: string;
  readonly clientContext?: readonly string[];
  readonly channelMeta?: ChannelDeliveryMeta;
  readonly userStatePatch?: JsonObject;
}

const EPHEMERAL_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  SESSION_AGENT_CONTEXT_KEY_NAME,
  BUNDLE_CONTEXT_KEY_NAME,
  "eve.channel",
  "eve.stateLayout",
  "eve.uploadPolicy",
]);

const AUTH_CONTEXT_KEY = "eve.auth";
const INITIATOR_AUTH_CONTEXT_KEY = "eve.initiatorAuth";
const STEERED_BY_CONTEXT_KEY = "eve.steeredBy";

const PENDING_DELIVERY_KEYS = [
  "message",
  "context",
  "history",
  "metadata",
  "outputSchema",
  "answers",
  "authorizationCallbacks",
  "continuationWakes",
  "runtimeActionResults",
  "delegatedUsage",
  "urlGrants",
  "deliveries",
  "auth",
  "initiator",
  "steeredBy",
  "toolStubs",
  "typedAnswers",
  "principalPolicy",
  "turnPolicy",
] as const;

export function toPendingDelivery(input: HarnessStepInput | PendingDelivery): PendingDelivery {
  const out: Record<string, unknown> = {};
  const deliveryId = deliveryIdOf(input);
  if (deliveryId !== undefined) out.deliveryId = deliveryId;
  if ("idempotencyKey" in input && typeof input.idempotencyKey === "string")
    out.idempotencyKey = input.idempotencyKey;
  if ("channelMeta" in input && input.channelMeta !== undefined)
    out.channelMeta = input.channelMeta;
  if ("userStatePatch" in input && input.userStatePatch !== undefined)
    out.userStatePatch = input.userStatePatch;
  const inputText =
    readInputText(input) ??
    ("inputText" in input && typeof input.inputText === "string" ? input.inputText : undefined);
  if (inputText !== undefined) out.inputText = inputText;
  const clientContext =
    readClientContext(input) ??
    ("clientContext" in input && Array.isArray(input.clientContext)
      ? input.clientContext
      : undefined);
  if (clientContext !== undefined) out.clientContext = clientContext;
  for (const key of PENDING_DELIVERY_KEYS) {
    const value = input[key];
    if (value !== undefined) out[key] = value;
  }
  if (input.preserveAuthAttributes?.length) {
    out.preserveAuthAttributes = [...input.preserveAuthAttributes];
  }
  if (input.uploadPolicy === "disabled") {
    out.uploadPolicy = "disabled";
  } else if (input.uploadPolicy !== undefined) {
    out.uploadPolicy = {
      allowedMediaTypes:
        input.uploadPolicy.allowedMediaTypes === "*"
          ? ("*" as const)
          : [...input.uploadPolicy.allowedMediaTypes],
      maxBytes: input.uploadPolicy.maxBytes,
    };
  }
  return out as PendingDelivery;
}

export function fromPendingDelivery(
  pending: PendingDelivery | undefined,
): HarnessStepInput | undefined {
  if (pending === undefined) return undefined;
  const {
    channelMeta: _channelMeta,
    clientContext,
    deliveryId: _deliveryId,
    idempotencyKey: _idempotencyKey,
    inputText,
    userStatePatch: _userStatePatch,
    ...rest
  } = pending;
  return attachClientContext(attachInputText({ ...rest }, inputText), clientContext);
}

export function splitSessionContext(
  serialized: Readonly<Record<string, unknown>> | undefined,
): SessionContextSlice {
  if (serialized === undefined) return {};
  const hasAuth = AUTH_CONTEXT_KEY in serialized;
  const hasInitiator = INITIATOR_AUTH_CONTEXT_KEY in serialized;
  const currentAuth =
    (serialized[AUTH_CONTEXT_KEY] as SessionAuthContext | null | undefined) ?? null;
  const initiatorAuth = hasInitiator
    ? ((serialized[INITIATOR_AUTH_CONTEXT_KEY] as SessionAuthContext | null | undefined) ?? null)
    : currentAuth;
  const steeredBy = serialized[STEERED_BY_CONTEXT_KEY] as readonly SessionAuthContext[] | undefined;
  const auth: SessionAuthRecord | undefined =
    hasAuth || hasInitiator || (steeredBy !== undefined && steeredBy.length > 0)
      ? {
          current: currentAuth,
          initiator: initiatorAuth,
          ...(steeredBy !== undefined && steeredBy.length > 0 && { steeredBy }),
        }
      : undefined;

  let reactions: SessionReactionsRecord | undefined;
  const harnessState: Record<string, unknown> = {};
  const userState: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(serialized)) {
    if (
      value === undefined ||
      EPHEMERAL_CONTEXT_KEYS.has(key) ||
      key === AUTH_CONTEXT_KEY ||
      key === INITIATOR_AUTH_CONTEXT_KEY ||
      key === STEERED_BY_CONTEXT_KEY
    ) {
      continue;
    }
    if (key === REACTIONS_STATE_KEY && typeof value === "object" && value !== null) {
      const { continuation, sessionEnd, ...restReactions } = value as Record<string, unknown>;
      if (continuation !== undefined || sessionEnd !== undefined) {
        reactions = definedFields({
          continuation: continuation as SessionReactionsRecord["continuation"],
          sessionEnd: sessionEnd as SessionEndRequest,
        });
      }
      if (Object.keys(restReactions).length > 0) {
        harnessState[key] = restReactions;
      }
      continue;
    }
    if (key.startsWith("eve.") || key.startsWith("eve:")) {
      harnessState[key] = value;
    } else {
      userState[key] = value;
    }
  }

  return definedFields({
    auth,
    harnessState: Object.keys(harnessState).length ? harnessState : undefined,
    reactions,
    userState: Object.keys(userState).length ? userState : undefined,
  });
}

export function joinSessionContext(
  slice: SessionContextSlice,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (slice.harnessState !== undefined) {
    for (const [key, value] of Object.entries(slice.harnessState)) {
      if (value !== undefined && !EPHEMERAL_CONTEXT_KEYS.has(key)) out[key] = value;
    }
  }
  if (slice.userState !== undefined) {
    for (const [key, value] of Object.entries(slice.userState)) {
      if (value !== undefined && !EPHEMERAL_CONTEXT_KEYS.has(key)) out[key] = value;
    }
  }
  if (slice.auth !== undefined) {
    out[AUTH_CONTEXT_KEY] = slice.auth.current;
    out[INITIATOR_AUTH_CONTEXT_KEY] = slice.auth.initiator;
    if (slice.auth.steeredBy !== undefined && slice.auth.steeredBy.length > 0) {
      out[STEERED_BY_CONTEXT_KEY] = slice.auth.steeredBy;
    }
  }
  if (slice.reactions !== undefined) {
    const existing =
      typeof out[REACTIONS_STATE_KEY] === "object" && out[REACTIONS_STATE_KEY] !== null
        ? (out[REACTIONS_STATE_KEY] as Record<string, unknown>)
        : {};
    out[REACTIONS_STATE_KEY] = {
      ...existing,
      ...definedFields({
        continuation: slice.reactions.continuation,
        sessionEnd: slice.reactions.sessionEnd,
      }),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface SessionRecord extends SessionContextSlice {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly actorName?: string;
  readonly rootSessionId?: string;
  readonly continuationToken: string;
  readonly fence: number;
  readonly ownerId?: string;
  readonly leaseExpiresAt?: number;
  readonly wakeAt?: number;
  readonly hasRunnableWork?: true;
  readonly cancelRequested?: true | string;
  readonly compaction: HarnessSession["compaction"];
  readonly outputSchema?: HarnessSession["outputSchema"];
  readonly activeUploadPolicy?: UploadPolicy;
  readonly state?: HarnessSession["state"];
  readonly historyChunkIds: readonly string[];
  readonly retiredChunkIds?: readonly string[];
  readonly pendingInputs: readonly PendingDelivery[];
  readonly deliveredIds?: readonly string[];
  readonly nextLineSeq?: number;
  readonly pendingLines?: readonly { readonly seq: number; readonly encoded: string }[];
  readonly linesClosed?: boolean;
  readonly turnSteps?: { readonly turnId: string; readonly steps: number };
  readonly channel?: ChannelBindingRecord;
  readonly updatedAt: number;
}

export function hasUndispatchedChannelLines(
  record: Pick<SessionRecord, "channel" | "nextLineSeq">,
): boolean {
  if (record.channel === undefined || record.channel.retired === true) return false;
  return record.channel.dispatchedSeq < (record.nextLineSeq ?? 0) - 1;
}

export function assertChannelBindingMatch(
  record: Pick<SessionRecord, "channel" | "pendingInputs"> | undefined,
  channelMeta: ChannelDeliveryMeta | undefined,
): void {
  if (channelMeta === undefined || record === undefined) return;
  const bound =
    record.channel?.channelKey ??
    record.pendingInputs.find((pending) => pending.channelMeta !== undefined)?.channelMeta
      ?.channelKey;
  if (bound !== undefined && bound !== channelMeta.channelKey) {
    throw new Error("Channel binding mismatch.");
  }
}

export function projectChannelBinding(
  current: ChannelBindingRecord | undefined,
  taken: PendingDelivery | undefined,
  facts: readonly SessionEvent[],
  firstSeq?: number,
): ChannelBindingRecord | undefined {
  const meta = taken?.channelMeta;
  if (!meta) return current;
  if (current && current.channelKey !== meta.channelKey) return current;
  const start = facts.find((fact) => fact.type === "turn.started");
  if (
    !start ||
    !("deliveryId" in start.data.cause) ||
    start.data.cause.deliveryId !== deliveryIdOf(taken)
  )
    return current;
  return {
    channelKey: meta.channelKey,
    continuationToken: meta.continuationToken ?? current?.continuationToken,
    auth: taken.auth === undefined ? (current?.auth ?? null) : taken.auth,
    state: { ...current?.state, ...meta.statePatch },
    turnId: start.data.turnId,
    dispatchedSeq: current?.dispatchedSeq ?? (firstSeq !== undefined ? firstSeq - 1 : -1),
  };
}

export function deliveryIdOf(
  input: PendingDelivery | HarnessStepInput | undefined,
): string | undefined {
  if (input === undefined) return undefined;
  if ("deliveryId" in input && typeof input.deliveryId === "string") return input.deliveryId;
  return input.deliveries?.[0]?.deliveryId;
}

export function deliveryDedupeKeysOf(
  input: PendingDelivery | HarnessStepInput | undefined,
): readonly string[] {
  if (input === undefined) return [];
  const keys: string[] = [];
  const deliveryId = deliveryIdOf(input);
  if (deliveryId !== undefined) keys.push(deliveryId);
  if (
    "idempotencyKey" in input &&
    typeof input.idempotencyKey === "string" &&
    !keys.includes(input.idempotencyKey)
  ) {
    keys.push(input.idempotencyKey);
  }
  return keys;
}

export function isSessionLeaseActive(record: SessionRecord, now: number): boolean {
  return (
    record.ownerId !== undefined &&
    record.leaseExpiresAt !== undefined &&
    record.leaseExpiresAt > now
  );
}

export function deriveSessionStatus(
  record: SessionRecord,
  openInteractionCount: number,
  now: number,
): SessionActorStatus {
  if (isSessionLeaseActive(record, now) || hasQueuedWork(record)) return "running";
  if (openInteractionCount > 0 || record.wakeAt !== undefined) return "parked";
  return "idle";
}

function hasQueuedWork(record: SessionRecord): boolean {
  const ended =
    record.state !== undefined && storedProjection(record.state).view.session.status === "ended";
  return (
    hasUndispatchedChannelLines(record) ||
    (!ended &&
      (hasAdmittablePendingInput(record) ||
        record.hasRunnableWork === true ||
        hasActiveCancel(record) ||
        record.reactions?.sessionEnd !== undefined))
  );
}

export function isSessionDue(record: SessionRecord, now: number): boolean {
  return (
    (record.wakeAt !== undefined && record.wakeAt <= now) ||
    (!isSessionLeaseActive(record, now) && hasQueuedWork(record))
  );
}

export function sessionStorageKey(sessionId: string): string {
  return `${SESSION_KEY_PREFIX}${sessionId}`;
}

export function chunkStorageKey(chunkId: string): string {
  return `${HISTORY_CHUNK_PREFIX}${chunkId}`;
}

export function createInitialSessionRecord(
  sessionId: string,
  now: number,
  meta?: { readonly actorName?: string; readonly rootSessionId?: string },
): SessionRecord {
  return definedFields({
    actorName: meta?.actorName,
    compaction: {},
    continuationToken: `actor:${sessionId}`,
    fence: 0,
    historyChunkIds: [],
    pendingInputs: [],
    rootSessionId: meta?.rootSessionId,
    schemaVersion: SESSION_RECORD_SCHEMA_VERSION,
    sessionId,
    updatedAt: now,
  });
}

export function assertSessionRecordV1<T extends SessionRecord>(record: T): T {
  if (record?.schemaVersion !== SESSION_RECORD_SCHEMA_VERSION) {
    throw new Error(`Unsupported SessionRecord schemaVersion: ${String(record?.schemaVersion)}.`);
  }
  if ("serializedContext" in record) {
    throw new Error(
      "Unsupported pre-release SessionRecord containing legacy serializedContext; expected split v1 fields (auth, reactions, harnessState, userState).",
    );
  }
  return record;
}

export function parseSessionRecord(raw: string): SessionRecord {
  return assertSessionRecordV1(JSON.parse(raw) as SessionRecord);
}

const HISTORY_CHUNK_CACHE_MAX_ENTRIES = 512;
const HISTORY_CHUNK_CACHE_MAX_BYTES = 8 * 1024 * 1024;

interface CachedHistoryChunk {
  readonly bytes: number;
  readonly messages: readonly HarnessModelMessage[];
}

const historyChunkStorageIds = new WeakMap<SessionStorage, number>();
const historyChunkCache = new Map<string, CachedHistoryChunk>();
let nextHistoryChunkStorageId = 0;
let historyChunkCacheBytes = 0;

function historyChunkStorageIdOf(storage: SessionStorage): number {
  let id = historyChunkStorageIds.get(storage);
  if (id === undefined) {
    id = nextHistoryChunkStorageId++;
    historyChunkStorageIds.set(storage, id);
  }
  return id;
}

function historyChunkCacheKey(storageId: number, chunkId: string): string {
  return `${storageId}:${chunkId}`;
}

function getCachedHistoryChunk(
  storageId: number,
  chunkId: string,
): readonly HarnessModelMessage[] | undefined {
  const key = historyChunkCacheKey(storageId, chunkId);
  const cached = historyChunkCache.get(key);
  if (cached === undefined) return undefined;
  historyChunkCache.delete(key);
  historyChunkCache.set(key, cached);
  return cached.messages;
}

function evictCachedHistoryChunk(key: string): void {
  const cached = historyChunkCache.get(key);
  if (cached === undefined) return;
  historyChunkCache.delete(key);
  historyChunkCacheBytes -= cached.bytes;
}

function freezePlainHistoryChunk(messages: readonly HarnessModelMessage[]): boolean {
  const objects: object[] = [messages];
  for (const value of objects) {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    for (const child of Object.values(value)) {
      if (child !== null && typeof child === "object") objects.push(child);
    }
  }
  for (const value of objects) Object.freeze(value);
  return true;
}

function clonePlainHistoryChunk(messages: readonly HarnessModelMessage[]): HarnessModelMessage[] {
  const result = [...messages];
  const pending: { source: object; copy: object }[] = [{ source: messages, copy: result }];
  while (pending.length > 0) {
    const { source, copy } = pending.pop()!;
    for (const [key, value] of Object.entries(source)) {
      if (value === null || typeof value !== "object") continue;
      const child = Array.isArray(value) ? value.slice() : { ...value };
      Reflect.set(copy, key, child);
      pending.push({ source: value, copy: child });
    }
  }
  return result;
}

function putCachedHistoryChunk(
  storageId: number,
  chunkId: string,
  messages: readonly HarnessModelMessage[],
  payload: string,
): boolean {
  const bytes = utf8ByteLength(payload);
  if (bytes > HISTORY_CHUNK_CACHE_MAX_BYTES || !freezePlainHistoryChunk(messages)) return false;
  const key = historyChunkCacheKey(storageId, chunkId);
  evictCachedHistoryChunk(key);
  while (
    historyChunkCache.size >= HISTORY_CHUNK_CACHE_MAX_ENTRIES ||
    historyChunkCacheBytes + bytes > HISTORY_CHUNK_CACHE_MAX_BYTES
  ) {
    evictCachedHistoryChunk(historyChunkCache.keys().next().value!);
  }
  historyChunkCache.set(key, { bytes, messages });
  historyChunkCacheBytes += bytes;
  return true;
}

function sameMessageSlice(
  a: readonly HarnessModelMessage[],
  b: readonly HarnessModelMessage[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function saveHistoryChunks(
  storage: SessionStorage,
  sessionId: string,
  history: readonly HarnessModelMessage[],
  knownChunkIds: readonly string[] = [],
  staged: string[] = [],
): Promise<readonly string[]> {
  if (history.length === 0) return [];
  const storageId = historyChunkStorageIds.get(storage);
  const known = new Map(knownChunkIds.map((chunkId) => [chunkDigestOf(chunkId), chunkId]));
  const writeId = crypto.randomUUID();
  const chunkIds: string[] = [];
  for (
    let start = 0, chunkIndex = 0;
    start < history.length;
    start += HISTORY_CHUNK_SIZE, chunkIndex += 1
  ) {
    const rawSlice = history.slice(start, start + HISTORY_CHUNK_SIZE);
    const prevId = knownChunkIds[chunkIndex];
    if (prevId !== undefined && storageId !== undefined) {
      const prevCached = getCachedHistoryChunk(storageId, prevId);
      if (prevCached !== undefined && sameMessageSlice(rawSlice, prevCached)) {
        chunkIds.push(prevId);
        continue;
      }
    }
    const slice = fromAiSdkMessages(rawSlice);
    const payload = JSON.stringify(slice);
    const digest = (await sha256HexAsync(`${sessionId}\n${payload}`)).slice(0, 32);
    let chunkId = known.get(digest);
    if (chunkId === undefined) {
      chunkId = `${digest}.${writeId}`;
      staged.push(chunkId);
      const written = await storage.cas(chunkStorageKey(chunkId), null, payload);
      if (!written.ok) throw new Error(`History chunk "${chunkId}" already exists.`);
      known.set(digest, chunkId);
    }
    chunkIds.push(chunkId);
  }
  return chunkIds;
}

function chunkDigestOf(chunkId: string): string {
  return chunkId.split(".", 1)[0]!;
}

export function chunksOutside(
  chunkIds: readonly string[] | undefined,
  ...kept: readonly (readonly string[] | undefined)[]
): string[] {
  const keep = new Set(kept.flatMap((ids) => ids ?? []));
  return [...new Set(chunkIds)].filter((chunkId) => !keep.has(chunkId));
}

export async function deleteHistoryChunks(
  storage: SessionStorage,
  chunkIds: readonly string[],
): Promise<void> {
  const storageId = historyChunkStorageIds.get(storage);
  if (storageId !== undefined) {
    for (const chunkId of chunkIds)
      evictCachedHistoryChunk(historyChunkCacheKey(storageId, chunkId));
  }
  await Promise.all(chunkIds.map((chunkId) => storage.delete(chunkStorageKey(chunkId))));
}

function decodeHistoryChunkMessage(value: unknown): HarnessModelMessage {
  if (
    value !== null &&
    typeof value === "object" &&
    ("providerOptions" in value ||
      (Array.isArray((value as { readonly content?: unknown }).content) &&
        (value as { readonly content: readonly unknown[] }).content.some(
          (p) =>
            p !== null &&
            typeof p === "object" &&
            ("providerOptions" in p ||
              ((p as { readonly type?: unknown }).type === "file" && !("source" in p)) ||
              (((p as { readonly type?: unknown }).type === "tool-call" ||
                (p as { readonly type?: unknown }).type === "tool-result") &&
                typeof (p as { readonly toolCallId?: unknown }).toolCallId === "string" &&
                !("callId" in p)) ||
              (p as { readonly type?: unknown }).type === "image" ||
              (p as { readonly type?: unknown }).type === "custom" ||
              (p as { readonly type?: unknown }).type === "reasoning-file" ||
              (p as { readonly type?: unknown }).type === "tool-approval-request" ||
              (p as { readonly type?: unknown }).type === "tool-approval-response"),
        )))
  ) {
    return value as HarnessModelMessage;
  }
  return toAiSdkMessage(value as EveModelMessage) as HarnessModelMessage;
}

export function loadHistoryChunks(
  storage: SessionStorage,
  chunkIds: readonly string[],
): Promise<HarnessModelMessage[]> {
  return readHistoryChunks(storage, chunkIds, { copyCached: true });
}

async function readHistoryChunks(
  storage: SessionStorage,
  chunkIds: readonly string[],
  { copyCached }: { readonly copyCached: boolean },
): Promise<HarnessModelMessage[]> {
  if (chunkIds.length === 0) return [];
  const storageId = historyChunkStorageIdOf(storage);
  const loaded = Array.from<readonly HarnessModelMessage[] | undefined>({
    length: chunkIds.length,
  });
  const misses: number[] = [];
  for (let index = 0; index < chunkIds.length; index += 1) {
    const cached = getCachedHistoryChunk(storageId, chunkIds[index]!);
    if (cached !== undefined) {
      loaded[index] = copyCached ? clonePlainHistoryChunk(cached) : cached;
    } else {
      misses.push(index);
    }
  }
  if (misses.length > 0) {
    const entries = await Promise.all(
      misses.map((index) => storage.get(chunkStorageKey(chunkIds[index]!))),
    );
    for (let i = 0; i < misses.length; i += 1) {
      const index = misses[i]!;
      const entry = entries[i];
      if (entry === undefined) {
        throw new Error(`Missing history chunk "${chunkIds[index]}" in session storage.`);
      }
      const parsed = JSON.parse(entry.value) as readonly unknown[];
      const decoded = parsed.map(decodeHistoryChunkMessage);
      const cached = putCachedHistoryChunk(storageId, chunkIds[index]!, decoded, entry.value);
      loaded[index] = cached && copyCached ? clonePlainHistoryChunk(decoded) : decoded;
    }
  }
  const out: HarnessModelMessage[] = [];
  for (let index = 0; index < chunkIds.length; index += 1) {
    out.push(...loaded[index]!);
  }
  return out;
}

export async function hydrateHarnessSession(
  storage: SessionStorage,
  record: SessionRecord,
  tail: readonly HarnessModelMessage[] = [],
): Promise<HarnessSession> {
  const history = await readHistoryChunks(storage, record.historyChunkIds, { copyCached: false });
  return {
    compaction: record.compaction,
    continuationToken: record.continuationToken,
    history: tail.length === 0 ? history : [...history, ...tail],
    ...(record.outputSchema !== undefined && { outputSchema: record.outputSchema }),
    ...(record.rootSessionId !== undefined && { rootSessionId: record.rootSessionId }),
    sessionId: record.sessionId,
    ...(record.state !== undefined && { state: record.state }),
  };
}

const MAX_CAS_RETRIES = 16;

export interface KnownSessionRecord {
  readonly record: SessionRecord;
  readonly version: string;
}

export async function casSessionRecord<T>(
  storage: SessionStorage,
  sessionId: string,
  plan: (
    current: SessionRecord | undefined,
  ) =>
    | { readonly kind: "done"; readonly result: T }
    | { readonly kind: "write"; readonly record: SessionRecord; readonly result: T },
  options?: {
    readonly known?: KnownSessionRecord | null;
    readonly onWritten?: (written: KnownSessionRecord) => void;
  },
): Promise<T> {
  const key = sessionStorageKey(sessionId);
  let optimistic = options?.known;
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const current = optimistic;
    optimistic = undefined;
    const existing = current === undefined ? await storage.get(key) : undefined;
    const step = plan(
      current?.record ?? (existing === undefined ? undefined : parseSessionRecord(existing.value)),
    );
    if (step.kind === "done") {
      if (current !== undefined) continue;
      return step.result;
    }
    const cas = await storage.cas(
      key,
      current?.version ?? existing?.version ?? null,
      JSON.stringify(step.record),
    );
    if (cas.ok) {
      options?.onWritten?.({ record: step.record, version: cas.version });
      return step.result;
    }
  }
  throw new Error(
    `Failed to commit fenced actor state for session "${sessionId}" after ${MAX_CAS_RETRIES} CAS retries.`,
  );
}
