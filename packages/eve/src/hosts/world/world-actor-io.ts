import type { DeliverHookPayload, DeliverPayload, SessionCommand } from "#channel/types.js";
import type { CoreControl } from "#execution/core/core-step.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { HarnessStepInput, SubmittedAnswer } from "#harness/types.js";
import type { StoredLine, UserPart } from "#protocol/session-events/envelope.js";
import { eveGlobal } from "#shared/eve-global.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import { truncateForTag } from "#shared/normalize-attributes.js";
import {
  isSessionInboxHookToken,
  logicalSessionInboxToken,
} from "#shared/session-inbox-address.js";
import { createUlid as ulid } from "#shared/ulid.js";
import {
  concatBytes,
  sha256Hex,
  verifyBlob,
  worldStreamBlobs,
  type BlobMeta,
  type BlobRef,
  type PlatformBlobStore as BlobStore,
} from "#hosts/storage/blobs.js";
import {
  resolveWorldCipher,
  resolveWorldEncryption,
  type WorldCipher,
  type WorldEncryption,
} from "#hosts/storage/encryption.js";
import { applyRecordDelta, diffRecord, type RecordDelta } from "#hosts/storage/record-delta.js";
import type {
  WorldEvent,
  WorldEventCreate,
  WorldPort,
  WorldQueueOptions,
  WorldQueueResult,
  WorldRun,
} from "./world-port.js";
import {
  assertSessionRecordV1,
  createInitialSessionRecord,
  deliveryIdOf,
  activeTurnOf,
  HISTORY_CHUNK_SIZE,
  mergeCancelRequested,
  saveHistoryChunks,
  toPendingDelivery,
  type PendingDelivery,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";

export const WORKFLOW_NAME = "eve/session";
export const TOKEN_PREFIX = "eve:session:";
export const ALIAS_TOKEN_PREFIX = "eve:actor:alias:";
const SUBAGENT_MARKER = "::sub::";
const DEFAULT_INLINE_PAYLOAD_LIMIT_BYTES = 256 * 1024;
const DEFAULT_QUEUE_NAMESPACE = "eve";
const CHECKPOINT_STEP = "eve.checkpoint";
const DELTA_STEP = "eve.delta";
const MAX_CAS_RETRIES = 16;
const MAX_DELTA_CHAIN = 16;
const FIRST_PAGE = MAX_DELTA_CHAIN + 8;
const WARM_RUNS = 256;
const WARM_CHUNKS = 1024;
const NEXT_PAGE = 100;
const STREAM_PAGE = 1000;
const MAX_FEED_LINES = 128;
const BLOB_TAG = 0;
const STREAM_WRITE_ATTEMPTS = 3;
const COMPLETE_RUN_ATTEMPTS = 3;
const LATEST_DEPLOYMENT_TIMEOUT_MS = 2_000;
const utf8 = new TextEncoder();
const text = new TextDecoder();

export interface PendingControl {
  readonly control: CoreControl;
  readonly id?: string;
}

export type MailboxEntry =
  | { readonly kind: "input"; readonly input: PendingDelivery }
  | { readonly kind: "cancel"; readonly turnId?: string }
  | { readonly kind: "control"; readonly control: CoreControl; readonly controlId?: string };

export interface StreamSeek {
  readonly seq: number;
  readonly chunkIndex: number;
  readonly epoch: number;
}

interface ConfirmedLine {
  readonly epoch: number;
  readonly json: string;
  readonly seq: number;
}

interface EphemeralProgress {
  readonly afterSeq: number;
  readonly epoch: number;
  readonly json: string;
}

interface LocalLineFeed {
  epoch: number;
  firstSeq: number;
  nextSeq: number;
  active: boolean;
  closed: boolean;
  hasOob?: true;
  readonly lines: Map<number, ConfirmedLine>;
  readonly oobSubscribers: Set<(entry: EphemeralProgress) => void>;
  readonly progressSubscribers: Set<(entry: EphemeralProgress) => void>;
  readonly waiters: Set<() => void>;
}

export interface WorldSessionRecord extends Omit<
  SessionRecord,
  "pendingLines" | "retiredChunkIds"
> {
  readonly agentKey?: string;
  readonly consecutiveCutoffs?: number;
  readonly handoverDrainUntil?: number;
  readonly idleTimeoutAt?: number;
  readonly linesDirty?: true;
  readonly historyTail?: readonly HarnessModelMessage[];
  readonly pendingControls?: readonly PendingControl[];
  readonly stagedLines?: readonly { readonly seq: number; readonly line: StoredLine }[];
  readonly streamSeek?: StreamSeek;
}

interface Checkpoint {
  readonly v: 1;
  readonly record: WorldSessionRecord;
  readonly inputsThrough: number;
}

interface Delta {
  readonly v: 1;
  readonly delta: RecordDelta;
  readonly inputsThrough: number;
}

export interface RunHandle {
  readonly runId: string;
  readonly hookId: string;
  readonly token: string;
  readonly sessionId: string;
  readonly cipher: WorldCipher;
  readonly created?: true;
  readonly streamName: string;
  readonly chunks: SessionStorage;
}

export interface Cursor {
  readonly seqInBand: number;
  readonly knownSeq: number;
  readonly stored?: WorldSessionRecord;
  readonly chain: number;
}

export interface View {
  readonly cursor: Cursor;
  readonly record: WorldSessionRecord | undefined;
}

export type Plan<T> =
  | { readonly kind: "done"; readonly result: T }
  | { readonly kind: "write"; readonly record: WorldSessionRecord; readonly result: T };

export type StreamEntry =
  | { readonly kind: "line"; readonly seq: number; readonly epoch: number; readonly json: string }
  | { readonly kind: "skip"; readonly seq: number; readonly epoch: number }
  | { readonly kind: "mark"; readonly epoch: number; readonly nonce: string }
  | { readonly kind: "progress"; readonly epoch: number; readonly json: string }
  | { readonly kind: "oob"; readonly epoch: number; readonly json: string };

export interface WakeInput {
  readonly eve: 1;
  readonly sessionId: string;
  readonly reason: "alarm" | "backstop" | "handover" | "drive";
  readonly agentKey?: string;
  readonly route?: readonly string[];
  readonly traceCarrier?: Readonly<Record<string, string>>;
  readonly wakeAt?: number;
}

export class ContinuationAliasConflictError extends Error {
  override readonly name = "ContinuationAliasConflictError";
  readonly conflictingRunId?: string;
  constructor(token: string, conflictingRunId?: string) {
    super(`Continuation alias "${token}" is already bound to another session run.`);
    if (conflictingRunId !== undefined) this.conflictingRunId = conflictingRunId;
  }
}

const DIRECT_WORLD_RUN_ID = /^wrun_[A-Za-z0-9_-]+$/;

function isDirectWorldRunId(sessionId: string): boolean {
  return DIRECT_WORLD_RUN_ID.test(sessionId);
}

export function eveStreamName(runId: string): string {
  return `strm_${runId.slice("wrun_".length)}_eve`;
}

export function mintWorldRunId(world: Pick<WorldPort, "createRunId">): string {
  const minted = world.createRunId?.();
  return minted === undefined
    ? `wrun_${ulid()}`
    : minted.startsWith("wrun_")
      ? minted
      : `wrun_${minted}`;
}

export interface CreateSessionOptions {
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly fresh?: true;
  readonly initialContext?: Readonly<Record<string, unknown>>;
  readonly rootSessionId?: string;
  readonly runId?: string;
}

export interface SeedSessionOptions {
  readonly createOptions?: CreateSessionOptions;
  readonly history?: readonly HarnessModelMessage[];
}

export interface WorldIoConfig {
  readonly world: WorldPort;
  readonly blobStore?: BlobStore;
  readonly createSessionOptions?:
    | CreateSessionOptions
    | ((sessionId: string) => CreateSessionOptions | undefined);
  readonly encryption?: WorldEncryption;
  readonly getEncryptionKeyForRun?: (
    runId: string,
    context?: { readonly deploymentId?: string },
  ) => Promise<Uint8Array | undefined>;
  readonly requireEncryption?: boolean;
  readonly bindRunId?: boolean;
  readonly deploymentId?: string;
  readonly inlinePayloadLimitBytes?: number;
  readonly isSessionPinned?: (sessionId: string) => boolean;
  readonly queueNamespace?: string;
}

export interface LineWriter {
  put(seq: number, json: string | undefined, durable?: boolean): void;
  flush(): Promise<void>;
  confirmed(): number;
  confirmedSeek(): StreamSeek | undefined;
  stop(): void;
}

const slotOf = (event: Pick<WorldEvent, "eventId">) => Number(event.eventId.slice("evnt_".length));

const errorNamed = (error: unknown, name: string): boolean =>
  error instanceof Error && error.name === name;

export const isSuperseded = (error: unknown) => errorNamed(error, "InBandSupersededError");

function parentSessionOf(sessionId: string): string | undefined {
  const split = sessionId.lastIndexOf(SUBAGENT_MARKER);
  return split === -1 ? undefined : sessionId.slice(0, split);
}

export function absorb(
  record: WorldSessionRecord,
  entries: readonly MailboxEntry[],
  onIgnoredDuplicate?: (deliveryId: string) => void,
): WorldSessionRecord {
  let { pendingInputs, cancelRequested, pendingControls } = record;
  for (const entry of entries) {
    if (entry.kind === "cancel") {
      cancelRequested = mergeCancelRequested(
        cancelRequested,
        entry.turnId ?? true,
        activeTurnOf(record.state),
      );
      continue;
    }
    if (entry.kind === "control") {
      if (
        entry.controlId !== undefined &&
        pendingControls?.some((pending) => pending.id === entry.controlId) === true
      ) {
        continue;
      }
      pendingControls = [
        ...(pendingControls ?? []),
        { control: entry.control, ...(entry.controlId !== undefined && { id: entry.controlId }) },
      ];
      continue;
    }
    const id = deliveryIdOf(entry.input);
    const ik =
      entry.input.idempotencyKey !== undefined ? `ik:${entry.input.idempotencyKey}` : undefined;
    const sameId =
      id !== undefined &&
      (record.deliveredIds?.includes(id) === true ||
        pendingInputs.some((pending) => deliveryIdOf(pending) === id));
    const sameKey =
      ik !== undefined &&
      (record.deliveredIds?.includes(ik) === true ||
        pendingInputs.some(
          (pending) =>
            pending.idempotencyKey !== undefined && `ik:${pending.idempotencyKey}` === ik,
        ));
    if (sameId || sameKey) {
      if (!sameId && sameKey && id !== undefined) onIgnoredDuplicate?.(id);
      continue;
    }
    pendingInputs = [...pendingInputs, entry.input];
  }
  return pendingInputs === record.pendingInputs &&
    cancelRequested === record.cancelRequested &&
    pendingControls === record.pendingControls
    ? record
    : {
        ...record,
        cancelRequested,
        pendingInputs,
        ...(pendingControls !== undefined && { pendingControls }),
      };
}

const WORLD_UPGRADE =
  "Upgrade to a Workflow Spec 9 World (@workflow/world >= 5.4.2, such as @workflow/world-local >= 5.6.2, @workflow/world-postgres >= 5.5.3, or @workflow/world-vercel >= 5.9.0), or run the session on createCoreSession with a SessionStorage instead.";

export function requireFencedWorld(world: WorldPort): number {
  if (world.capabilities?.inBandFence !== true) {
    throw new Error(
      `WorldActor requires a World that declares capabilities.inBandFence === true, so two drivers can never double-commit a session; this World declares ${JSON.stringify(world.capabilities?.inBandFence ?? null)}. ${WORLD_UPGRADE}`,
    );
  }
  const spec = world.specVersion;
  if (spec === undefined || spec < 9) {
    throw new Error(
      `WorldActor requires World.specVersion >= 9 (single-orchestrator runs with in-band fencing), got ${String(spec)}. ${WORLD_UPGRADE}`,
    );
  }
  return spec;
}

export function createLineFilter(
  sessionId: string,
  initial: { readonly epoch: number; readonly next: number } = { epoch: -1, next: 0 },
) {
  let next = initial.next;
  let epoch = initial.epoch;
  return {
    get epoch() {
      return epoch;
    },
    get next() {
      return next;
    },
    accept(entry: StreamEntry): boolean {
      if (entry.kind === "oob") return true;
      if (entry.epoch < epoch) return false;
      epoch = entry.epoch;
      if (entry.kind === "mark") return false;
      if (entry.kind === "progress") return true;
      if (entry.seq < next) return false;
      if (entry.seq > next) {
        throw new Error(`Session "${sessionId}" stream skipped from line ${next} to ${entry.seq}.`);
      }
      next += 1;
      return entry.kind === "line";
    },
  };
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function writeChunks(world: WorldPort, runId: string, name: string, chunks: Uint8Array[]) {
  if (world.streams.writeMulti !== undefined) {
    for (let at = 0; at < chunks.length; at += STREAM_PAGE) {
      await world.streams.writeMulti(runId, name, chunks.slice(at, at + STREAM_PAGE));
    }
  } else {
    for (const chunk of chunks) await world.streams.write(runId, name, chunk);
  }
}

async function readAll(world: WorldPort, runId: string, name: string): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await world.streams.getChunks(runId, name, { cursor, limit: STREAM_PAGE });
    for (const chunk of page.data) out.push(chunk.data);
    if (!page.hasMore || page.cursor === null) return out;
    cursor = page.cursor;
  }
}

function remember<V>(map: Map<string, V>, key: string, value: V, limit = WARM_RUNS): V {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
  return value;
}

function normalizeRunAttributes(
  raw: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    const stringValue =
      typeof value === "string"
        ? value
        : typeof value === "number" || typeof value === "boolean"
          ? String(value)
          : JSON.stringify(value);
    if (stringValue !== undefined) {
      normalized[key] = truncateForTag(stringValue);
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function mergeSessionAttributes(
  configured: WorldIoConfig["createSessionOptions"],
  override: CreateSessionOptions | undefined,
  sessionId: string,
): Readonly<Record<string, unknown>> | undefined {
  const base = typeof configured === "function" ? configured(sessionId) : configured;
  if (base?.attributes === undefined) return override?.attributes;
  if (override?.attributes === undefined) return base.attributes;
  return { ...base.attributes, ...override.attributes };
}

const parseNonNegativeInt = (value: string): number | undefined => {
  if (value.length === 0) return undefined;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return undefined;
  }
  const num = Number(value);
  return Number.isSafeInteger(num) ? num : undefined;
};

export function unwrapSingleFrame(chunk: Uint8Array): Uint8Array {
  if (chunk.byteLength >= 4) {
    const len = new DataView(chunk.buffer, chunk.byteOffset, 4).getUint32(0, false);
    if (len === chunk.byteLength - 4) return chunk.subarray(4);
  }
  return chunk;
}

export function parseStreamEntry(raw: string): StreamEntry | undefined {
  const line = raw.trimEnd();
  if (line.length === 0 || line.startsWith("{")) return undefined;
  const first = line.indexOf(" ");
  if (first <= 0) return undefined;
  const second = line.indexOf(" ", first + 1);
  if (second <= first + 1) return undefined;
  const head = line.slice(0, first);
  if (head === "L") {
    const third = line.indexOf(" ", second + 1);
    if (third <= second + 1) return undefined;
    const seq = parseNonNegativeInt(line.slice(first + 1, second));
    const epoch = parseNonNegativeInt(line.slice(second + 1, third));
    const json = line.slice(third + 1);
    if (seq === undefined || epoch === undefined || json.length === 0) return undefined;
    return { epoch, json, kind: "line", seq };
  }
  if (head === "M") {
    const epoch = parseNonNegativeInt(line.slice(first + 1, second));
    if (epoch === undefined) return undefined;
    return { epoch, kind: "mark", nonce: line.slice(second + 1) };
  }
  if (head === "S") {
    const seq = parseNonNegativeInt(line.slice(first + 1, second));
    const epoch = parseNonNegativeInt(line.slice(second + 1));
    if (seq === undefined || epoch === undefined) return undefined;
    return { epoch, kind: "skip", seq };
  }
  if (head === "P" || head === "O") {
    const epoch = parseNonNegativeInt(line.slice(first + 1, second));
    const json = line.slice(second + 1);
    if (epoch === undefined || json.length === 0) return undefined;
    return { epoch, json, kind: head === "P" ? "progress" : "oob" };
  }
  const seq = parseNonNegativeInt(head);
  const epoch = parseNonNegativeInt(line.slice(first + 1, second));
  const json = line.slice(second + 1);
  if (seq === undefined || epoch === undefined || json.length === 0) return undefined;
  return { epoch, json, kind: "line", seq };
}

function* drainEphemeral(
  pendingOob: EphemeralProgress[],
  pendingProgress: EphemeralProgress[],
  cursor: number,
  minProgressSeq: number,
  includeLeadingProgress: boolean,
  signal?: AbortSignal,
): Generator<ConfirmedLine> {
  while (pendingOob.length > 0 && pendingOob[0]!.afterSeq <= cursor) {
    const nextOob = pendingOob.shift()!;
    yield {
      epoch: nextOob.epoch,
      json: nextOob.json,
      seq: Math.max(0, nextOob.afterSeq - 1),
    };
    if (signal?.aborted) return;
  }
  while (pendingProgress.length > 0 && pendingProgress[0]!.afterSeq <= cursor) {
    const nextProgress = pendingProgress.shift()!;
    if (
      includeLeadingProgress
        ? nextProgress.afterSeq < minProgressSeq
        : nextProgress.afterSeq <= minProgressSeq
    ) {
      continue;
    }
    yield {
      epoch: nextProgress.epoch,
      json: nextProgress.json,
      seq: Math.max(0, nextProgress.afterSeq - 1),
    };
    if (signal?.aborted) return;
  }
}

export interface AddressedMailboxEntry {
  readonly entry: MailboxEntry;
  readonly resumeId: string;
}

type HookDisposeEvent =
  | WorldEventCreate
  | {
      readonly correlationId: string;
      readonly eventType: "hook_disposed";
      readonly specVersion: number;
    };

type HookDisposeEventCreator = (
  runId: string,
  data: HookDisposeEvent,
  params?: Parameters<WorldPort["events"]["create"]>[2],
) => ReturnType<WorldPort["events"]["create"]>;

type InboxInputEnvelope = Pick<
  DeliverHookPayload | Extract<SessionCommand, { readonly kind: "send" }>,
  | "auth"
  | "idempotencyKey"
  | "preserveAuthAttributes"
  | "principalPolicy"
  | "reply"
  | "steeredBy"
  | "turnPolicy"
>;

interface DecodedMailboxEvent {
  readonly disposeHookId?: string;
  readonly entries: readonly MailboxEntry[];
}

const EXTERNAL_ENCR_PREFIX_BYTES = 4;
const EXTERNAL_AES_GCM_NONCE_BYTES = 12;
const EXTERNAL_AES_GCM_TAG_BITS = 128;

function hasAsciiPrefix(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function resolveDevalueNode(table: readonly unknown[], value: unknown, depth = 0): unknown {
  if (depth > 32 || typeof value !== "number") return value;
  if (value === -1) return undefined;
  if (value === -2) return Number.NaN;
  if (value === -3) return Number.POSITIVE_INFINITY;
  if (value === -4) return Number.NEGATIVE_INFINITY;
  if (value === -5) return -0;
  if (value < 0 || value >= table.length) return undefined;
  const entry = table[value];
  if (Array.isArray(entry)) {
    if (entry.length >= 2 && typeof entry[0] === "string") {
      if (entry[0] === "Date" && typeof entry[1] === "string") return new Date(entry[1]);
      if (entry[0] === "NullProto" && typeof entry[1] === "number") {
        return resolveDevalueNode(table, entry[1], depth + 1);
      }
      return undefined;
    }
    return entry.map((item) =>
      typeof item === "number" ? resolveDevalueNode(table, item, depth + 1) : item,
    );
  }
  if (isObject(entry)) {
    const resolved: Record<string, unknown> = {};
    for (const [key, ref] of Object.entries(entry)) {
      const child = typeof ref === "number" ? resolveDevalueNode(table, ref, depth + 1) : ref;
      if (child !== undefined) resolved[key] = child;
    }
    return resolved;
  }
  return entry;
}

function decodeDevalueBytes(bytes: Uint8Array): unknown {
  if (!hasAsciiPrefix(bytes, "devl") || bytes.byteLength < 5) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.decode(bytes.subarray(4)));
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    return resolveDevalueNode(parsed, 0);
  } catch {
    return undefined;
  }
}

function userPartsOfMessage(message: MessageContent): UserPart[] {
  if (typeof message === "string") return [{ kind: "text", text: message }];
  const parts: UserPart[] = [];
  for (const part of message) {
    if (part.type === "text") {
      parts.push({ kind: "text", text: part.text });
    } else {
      parts.push({
        kind: "file",
        mediaType: part.mediaType,
        ...(part.filename !== undefined && { filename: part.filename }),
      });
    }
  }
  return parts;
}

function deliveryIdForPayload(
  metadata: readonly unknown[] | undefined,
  index: number,
): string | undefined {
  if (metadata === undefined) return undefined;
  for (const entry of metadata) {
    if (
      isObject(entry) &&
      entry.payloadIndex === index &&
      typeof entry.deliveryId === "string" &&
      entry.deliveryId.length > 0
    ) {
      return entry.deliveryId;
    }
  }
  const positional = metadata[index];
  if (
    isObject(positional) &&
    (positional.payloadIndex === undefined || positional.payloadIndex === index) &&
    typeof positional.deliveryId === "string" &&
    positional.deliveryId.length > 0
  ) {
    return positional.deliveryId;
  }
  return undefined;
}

function buildInboxInputEntry(
  body: DeliverPayload,
  envelope: InboxInputEnvelope,
  deliveryId: string,
  idempotencyKey?: string,
): AddressedMailboxEntry {
  const answers: SubmittedAnswer[] | undefined =
    body.answers !== undefined && body.answers.length > 0
      ? body.answers.map((answer, answerIndex) => ({
          deliveryId,
          interactionId: answer.interactionId,
          ...(answer.optionId !== undefined && { optionId: answer.optionId }),
          responder: envelope.auth ?? body.auth ?? null,
          responseId: `r_${deliveryId}_${answerIndex}`,
          ...(answer.text !== undefined && { text: answer.text }),
        }))
      : undefined;
  const effectiveAuth = envelope.auth !== undefined ? envelope.auth : body.auth;
  const parts = body.message !== undefined ? userPartsOfMessage(body.message) : [];
  const stepInput: HarnessStepInput = {
    ...(answers !== undefined && { answers }),
    ...(effectiveAuth !== undefined && { auth: effectiveAuth }),
    ...(body.context !== undefined && body.context.length > 0 && { context: body.context }),
    deliveries: [{ deliveryId, parts, ...(envelope.reply === true && { reply: true }) }],
    ...(body.history !== undefined && body.history.length > 0 && { history: body.history }),
    ...(body.message !== undefined && { message: body.message }),
    ...(isObject(body.metadata) && { metadata: body.metadata as JsonObject }),
    ...(body.outputSchema !== undefined && { outputSchema: body.outputSchema }),
    ...(envelope.preserveAuthAttributes !== undefined && {
      preserveAuthAttributes: envelope.preserveAuthAttributes,
    }),
    ...(envelope.principalPolicy !== undefined && { principalPolicy: envelope.principalPolicy }),
    ...(envelope.steeredBy !== undefined &&
      envelope.steeredBy.length > 0 && { steeredBy: envelope.steeredBy }),
    ...(envelope.turnPolicy !== undefined && { turnPolicy: envelope.turnPolicy }),
  };
  const pending = toPendingDelivery(stepInput);
  return {
    entry: {
      input: idempotencyKey !== undefined ? { ...pending, idempotencyKey } : pending,
      kind: "input",
    },
    resumeId: deliveryId,
  };
}

export function translateInboxPayloadsToMailbox(
  payloads: readonly unknown[],
  nextFallbackId: () => string,
): readonly AddressedMailboxEntry[] {
  const entries: AddressedMailboxEntry[] = [];
  for (const raw of payloads) {
    if (!isObject(raw) || typeof raw.kind !== "string") continue;
    if (raw.kind === "cancel") {
      const id = nextFallbackId();
      entries.push({
        entry: {
          kind: "cancel",
          ...(typeof raw.turnId === "string" && { turnId: raw.turnId }),
        },
        resumeId: id,
      });
    } else if (raw.kind === "clear") {
      const controlId = nextFallbackId();
      entries.push({
        entry: { control: "clear", controlId, kind: "control" },
        resumeId: controlId,
      });
    } else if (raw.kind === "compact") {
      const controlId = nextFallbackId();
      entries.push({
        entry: { control: "compact", controlId, kind: "control" },
        resumeId: controlId,
      });
    } else if (raw.kind === "reset") {
      const controlId = nextFallbackId();
      entries.push({
        entry: {
          control: {
            kind: "end",
            ...(typeof raw.reason === "string" && { reason: raw.reason }),
          },
          controlId,
          kind: "control",
        },
        resumeId: controlId,
      });
    } else if (raw.kind === "send" && isObject(raw.payload)) {
      const envelope = raw as InboxInputEnvelope;
      const deliveryMeta = isObject(raw.delivery) ? raw.delivery : undefined;
      const deliveryId =
        typeof deliveryMeta?.deliveryId === "string" && deliveryMeta.deliveryId.length > 0
          ? deliveryMeta.deliveryId
          : nextFallbackId();
      const idempotencyKey =
        typeof envelope.idempotencyKey === "string" && envelope.idempotencyKey.length > 0
          ? envelope.idempotencyKey
          : undefined;
      entries.push(
        buildInboxInputEntry(raw.payload as DeliverPayload, envelope, deliveryId, idempotencyKey),
      );
    } else if (raw.kind === "deliver" && Array.isArray(raw.payloads)) {
      const envelope = raw as InboxInputEnvelope;
      const metadata = Array.isArray(raw.deliveryMetadata) ? raw.deliveryMetadata : undefined;
      for (let i = 0; i < raw.payloads.length; i += 1) {
        const body = raw.payloads[i];
        if (!isObject(body)) continue;
        const deliveryId = deliveryIdForPayload(metadata, i) ?? nextFallbackId();
        const idempotencyKey =
          typeof envelope.idempotencyKey === "string" && envelope.idempotencyKey.length > 0
            ? i === 0
              ? envelope.idempotencyKey
              : `${envelope.idempotencyKey}:${i}`
            : undefined;
        entries.push(
          buildInboxInputEntry(body as DeliverPayload, envelope, deliveryId, idempotencyKey),
        );
      }
    }
  }
  return entries;
}

function extractLegacySessionIdFromEvent(
  token: unknown,
  attemptKey: unknown,
  fallbackSessionId: string,
): string {
  if (typeof token === "string") {
    const logical = logicalSessionInboxToken(token);
    if (
      logical !== undefined &&
      logical.startsWith(TOKEN_PREFIX) &&
      logical.endsWith(":inbox") &&
      logical.length > TOKEN_PREFIX.length + ":inbox".length
    ) {
      return logical.slice(TOKEN_PREFIX.length, -":inbox".length);
    }
  }
  if (typeof attemptKey === "string") {
    const colon = attemptKey.lastIndexOf(":");
    if (colon > 0) return attemptKey.slice(0, colon);
  }
  return fallbackSessionId;
}

function extractAliasSessionId(metadata: unknown): string | undefined {
  if (metadata === undefined || metadata === null) return undefined;
  let value: unknown = metadata;
  if (value instanceof Uint8Array || typeof value === "string") {
    try {
      value = JSON.parse(value instanceof Uint8Array ? text.decode(value) : value);
    } catch {
      return undefined;
    }
  }
  if (typeof value === "object" && value !== null) {
    const candidate = (value as { readonly sessionId?: unknown }).sessionId;
    return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
  }
  return undefined;
}

export function createRunIo(config: WorldIoConfig, specVersion: number) {
  const { world } = config;
  const handles = new Map<string, Promise<RunHandle | undefined>>();
  const views = new Map<string, View>();
  const confirmed = new Map<string, StreamSeek>();
  const observedSeeks = new Map<string, StreamSeek>();
  const feeds = new Map<string, LocalLineFeed>();
  const chunkValues = new Map<string, string>();
  const pendingFinalHooks = new Map<string, Set<string>>();
  const finalizedHandover = new Map<string, true>();
  const recordPendingFinalHook = (runId: string, hookId: string): void => {
    let hooks = pendingFinalHooks.get(runId);
    if (hooks === undefined) {
      hooks = new Set<string>();
      remember(pendingFinalHooks, runId, hooks, WARM_RUNS);
    }
    hooks.add(hookId);
  };
  const clearPendingFinalHook = (runId: string, hookId: string): void => {
    const hooks = pendingFinalHooks.get(runId);
    if (hooks === undefined) return;
    hooks.delete(hookId);
    if (hooks.size === 0) pendingFinalHooks.delete(runId);
  };
  const wakeFeed = (feed: LocalLineFeed) => {
    for (const wake of feed.waiters) wake();
    feed.waiters.clear();
  };
  const trimFeed = (feed: LocalLineFeed) => {
    while (feed.lines.size > MAX_FEED_LINES) {
      const oldest = feed.lines.keys().next().value;
      if (oldest === undefined) break;
      feed.lines.delete(oldest);
      if (oldest + 1 > feed.firstSeq) feed.firstSeq = oldest + 1;
    }
  };
  const rememberFeed = (runId: string, feed: LocalLineFeed): void => {
    feeds.delete(runId);
    feeds.set(runId, feed);
    if (feeds.size <= WARM_RUNS) return;
    for (const [key, entry] of feeds) {
      if (feeds.size <= WARM_RUNS) return;
      if (key === runId || entry.active || entry.waiters.size > 0) continue;
      feeds.delete(key);
    }
    while (feeds.size > WARM_RUNS) {
      const oldestKey = feeds.keys().next().value;
      if (oldestKey === undefined || oldestKey === runId) break;
      const evicted = feeds.get(oldestKey);
      feeds.delete(oldestKey);
      if (evicted !== undefined) {
        evicted.active = false;
        wakeFeed(evicted);
      }
    }
  };
  const inlineLimit = config.inlinePayloadLimitBytes ?? DEFAULT_INLINE_PAYLOAD_LIMIT_BYTES;
  const topic = `__${config.queueNamespace ?? DEFAULT_QUEUE_NAMESPACE}_wkf_workflow_session`;
  const encryption = resolveWorldEncryption(config, world);
  const blobs = config.blobStore ?? worldStreamBlobs(world);

  const seal = async (handle: RunHandle, value: unknown, context: string): Promise<Uint8Array> => {
    const sealed = await handle.cipher.seal(utf8.encode(JSON.stringify(value)), context);
    if (sealed.byteLength <= inlineLimit) return sealed;
    const meta: BlobMeta = { context, runId: handle.runId, sessionId: handle.sessionId };
    const stored = await blobs.put(sealed, meta);
    const ref: BlobRef = {
      bytes: sealed.byteLength,
      id: stored.id,
      sha256: await sha256Hex(sealed),
    };
    if (stored.sha256 !== ref.sha256 || stored.bytes !== ref.bytes) {
      throw new Error(
        `The blob store returned a reference for "${stored.id}" whose sha256 or size does not match the bytes eve stored; refusing to commit a pointer to the wrong blob.`,
      );
    }
    return handle.cipher.seal(
      concatBytes([new Uint8Array([BLOB_TAG]), utf8.encode(JSON.stringify(ref))]),
      context,
    );
  };

  const open = async <T>(handle: RunHandle, payload: unknown, context: string): Promise<T> => {
    if (!(payload instanceof Uint8Array)) {
      throw new Error("Workflow event payload is not a binary eve envelope.");
    }
    const plain = await handle.cipher.open(payload, context);
    if (plain[0] !== BLOB_TAG) return JSON.parse(text.decode(plain)) as T;
    const ref = JSON.parse(text.decode(plain.subarray(1))) as BlobRef;
    const meta: BlobMeta = { context, runId: handle.runId, sessionId: handle.sessionId };
    const sealed = await verifyBlob(ref, await blobs.get(ref, meta), `on run "${handle.runId}"`);
    return JSON.parse(text.decode(await handle.cipher.open(sealed, context))) as T;
  };

  const chunkStore = (handleRef: () => RunHandle): SessionStorage => {
    const streamOf = async (key: string) =>
      `strm_${handleRef().runId.slice("wrun_".length)}_c_${await handleRef().cipher.name(key)}`;
    return {
      async cas(key, _expected, value) {
        const handle = handleRef();
        const name = await streamOf(key);
        await writeChunks(world, handle.runId, name, [await seal(handle, value, key)]);
        remember(chunkValues, `${handle.runId}\n${key}`, value, WARM_CHUNKS);
        return { ok: true, version: "1" };
      },
      async delete() {},
      async get(key) {
        const handle = handleRef();
        const cacheKey = `${handle.runId}\n${key}`;
        const known = chunkValues.get(cacheKey);
        if (known !== undefined) return { value: known, version: "1" };
        const page = await world.streams
          .getChunks(handle.runId, await streamOf(key), { limit: 1 })
          .catch(() => ({ cursor: null, data: [], hasMore: false }));
        const first = page.data[0]?.data;
        if (!(first instanceof Uint8Array)) return undefined;
        const value = await open<string>(handle, first, key);
        return { value: remember(chunkValues, cacheKey, value, WARM_CHUNKS), version: "1" };
      },
      list: async () => [],
    };
  };

  const encryptedParent = async (sessionId: string): Promise<boolean> => {
    const parentId = parentSessionOf(sessionId);
    if (parentId === undefined) return false;
    const parent = await openHandle(parentId, false);
    return parent?.cipher.encrypted === true;
  };

  const resolveDeploymentId = async (): Promise<string> =>
    config.deploymentId ??
    globalThis.process?.env?.VERCEL_DEPLOYMENT_ID ??
    (await world.getDeploymentId?.().catch(() => undefined)) ??
    "eve";

  const handleFor = async (
    sessionId: string,
    runId: string,
    run: Pick<WorldRun, "deploymentId" | "encryptionPublicKey" | "executionContext"> | undefined,
    creationDeploymentId?: string,
  ): Promise<RunHandle> => {
    const deploymentId = run?.deploymentId ?? creationDeploymentId;
    const key = await encryption.keyOf?.(
      runId,
      deploymentId === undefined ? undefined : { deploymentId },
    );
    const cipher = await resolveWorldCipher({
      bindRunId: config.bindRunId,
      key,
      required:
        encryption.required ||
        run?.encryptionPublicKey !== undefined ||
        run?.executionContext?.eveEncryption === "aes-256-gcm" ||
        (await encryptedParent(sessionId)),
      runId,
    });
    const handle: RunHandle = {
      chunks: chunkStore(() => handle),
      cipher,
      hookId: `hook_${runId.slice("wrun_".length)}`,
      runId,
      sessionId,
      streamName: eveStreamName(runId),
      token: `${TOKEN_PREFIX}${sessionId}`,
    };
    return handle;
  };

  const resolve = async (
    sessionId: string,
    create: boolean,
    createOptions?: CreateSessionOptions,
  ): Promise<RunHandle | undefined> => {
    const token = `${TOKEN_PREFIX}${sessionId}`;
    const skipLookup = create && createOptions?.fresh === true;
    const hook = skipLookup
      ? undefined
      : await world.hooks.getByToken(token).catch((error: unknown) => {
          if (errorNamed(error, "HookNotFoundError")) return undefined;
          throw error;
        });
    let runId = hook?.runId;
    let existingRun: WorldRun | undefined;
    if (!skipLookup && runId === undefined && isDirectWorldRunId(sessionId)) {
      const candidate = await world.runs
        .get(sessionId, { resolveData: "none" })
        .catch((error: unknown) => {
          if (
            errorNamed(error, "WorkflowRunNotFoundError") ||
            errorNamed(error, "RunExpiredError") ||
            errorNamed(error, "UnsafeEntityIdError")
          ) {
            return undefined;
          }
          throw error;
        });
      const candidateWorkflow = (
        candidate as (WorldRun & { readonly workflowName?: string }) | undefined
      )?.workflowName;
      if (
        candidate !== undefined &&
        candidateWorkflow === WORKFLOW_NAME &&
        (candidate.startHook?.token === undefined || candidate.startHook.token === token)
      ) {
        runId = candidate.runId;
        existingRun = candidate;
      }
    }
    if (runId === undefined) {
      if (!create) return undefined;
      runId =
        createOptions?.runId ?? (isDirectWorldRunId(sessionId) ? sessionId : mintWorldRunId(world));
      const deploymentId = await resolveDeploymentId();
      const handle = await handleFor(sessionId, runId, undefined, deploymentId);
      const attributes = normalizeRunAttributes(
        mergeSessionAttributes(config.createSessionOptions, createOptions, sessionId),
      );
      try {
        const created = await world.events.create(runId, {
          eventData: {
            ...(attributes !== undefined && {
              allowReservedAttributes: true as const,
              attributes,
            }),
            deploymentId,
            executionContext: {
              eveEncryption: handle.cipher.encrypted ? "aes-256-gcm" : "none",
              eventLimitExempt: true,
              skipStartupRecovery: true,
            },
            input: await handle.cipher.seal(utf8.encode(JSON.stringify({ v: 1 }))),
            startHook: { token },
            workflowName: WORKFLOW_NAME,
          },
          eventType: "run_created",
          specVersion,
        });
        const createdSlot = created.event === undefined ? Number.NaN : slotOf(created.event);
        const startParams =
          Number.isSafeInteger(createdSlot) && createdSlot > 0
            ? { eventCount: createdSlot, expectedSeqInBand: 1, inBand: true }
            : { inBand: true };
        try {
          const started = await world.events.create(
            runId,
            { eventType: "run_started", specVersion },
            startParams,
          );
          const startedSlot = started.event === undefined ? Number.NaN : slotOf(started.event);
          if (Number.isSafeInteger(startedSlot) && startedSlot > 0) {
            remember(views, handle.runId, {
              cursor: { chain: 0, knownSeq: startedSlot, seqInBand: 2, stored: undefined },
              record: undefined,
            });
          }
        } catch (startError) {
          if (!isSuperseded(startError)) throw startError;
        }
        return { ...handle, created: true as const };
      } catch (error) {
        const winner = (error as { conflictingRunId?: unknown }).conflictingRunId;
        if (!errorNamed(error, "HookConflictError") || typeof winner !== "string") throw error;
        runId = winner;
      }
    }
    existingRun ??= await world.runs.get(runId, { resolveData: "none" });
    if (create && existingRun?.status === "pending") {
      try {
        await world.events.create(
          runId,
          { eventType: "run_started", specVersion },
          { eventCount: 1, expectedSeqInBand: 1, inBand: true },
        );
      } catch (startError) {
        if (!isSuperseded(startError)) throw startError;
      }
    }
    return handleFor(sessionId, runId, existingRun);
  };

  const MAX_CACHED_HANDLES = 1_000;
  const evictStaleHandles = (keepSessionId: string) => {
    if (handles.size <= MAX_CACHED_HANDLES) return;
    for (const key of handles.keys()) {
      if (handles.size <= MAX_CACHED_HANDLES) break;
      if (key === keepSessionId || config.isSessionPinned?.(key) === true) continue;
      handles.delete(key);
    }
  };

  const cache = (sessionId: string, pending: Promise<RunHandle | undefined>) => {
    const tracked = pending.then(
      (handle) => {
        if (handle === undefined && handles.get(sessionId) === tracked) handles.delete(sessionId);
        return handle;
      },
      (error: unknown) => {
        if (handles.get(sessionId) === tracked) handles.delete(sessionId);
        throw error;
      },
    );
    handles.delete(sessionId);
    handles.set(sessionId, tracked);
    evictStaleHandles(sessionId);
    return tracked;
  };

  const openHandle = async (
    sessionId: string,
    create: boolean,
    createOptions?: CreateSessionOptions,
  ): Promise<RunHandle | undefined> => {
    const existing = handles.get(sessionId);
    if (existing !== undefined) {
      handles.delete(sessionId);
      handles.set(sessionId, existing);
    }
    const cached = await existing;
    if (cached !== undefined || !create)
      return cached ?? cache(sessionId, resolve(sessionId, false));
    return cache(sessionId, resolve(sessionId, true, createOptions));
  };

  const validSlotOf = (
    event: Pick<WorldEvent, "eventId"> | undefined,
    fallbackSeq: number,
  ): number | undefined => {
    if (event === undefined) return fallbackSeq;
    const parsed = slotOf(event);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  };

  const collectForeignBetween = async (
    handle: RunHandle,
    afterSeq: number,
    beforeSeq: number,
    result: { readonly events?: readonly WorldEvent[]; readonly hasMore?: boolean },
  ): Promise<readonly MailboxEntry[]> => {
    const between: WorldEvent[] =
      result.hasMore === true || (result.events?.length ?? 0) < beforeSeq - afterSeq - 1
        ? await eventsBetween(handle, afterSeq, beforeSeq)
        : [...(result.events ?? [])];
    const foreign: MailboxEntry[] = [];
    for (const event of between) {
      if (event.eventType === "hook_disposed" && typeof event.correlationId === "string") {
        clearPendingFinalHook(handle.runId, event.correlationId);
        continue;
      }
      const received = await mailboxOf(handle, event);
      if (received !== undefined) {
        foreign.push(...received.entries);
        if (received.disposeHookId !== undefined) {
          recordPendingFinalHook(handle.runId, received.disposeHookId);
          remember(finalizedHandover, handle.runId, true, WARM_RUNS);
        }
      }
    }
    return foreign;
  };

  const createInBandAliasEvent = async (
    handle: RunHandle,
    cursor: Cursor,
    correlationId: string,
    aliasToken: string,
    metadata: Uint8Array,
  ) => {
    const eventPayload = {
      correlationId,
      eventData: { metadata, token: aliasToken },
      eventType: "hook_created" as const,
      specVersion,
    };
    const eventParams = {
      eventCount: cursor.knownSeq,
      expectedSeqInBand: cursor.seqInBand,
      inBand: true,
    };
    const reconcileAliasTail = async () => {
      const tail = await world.events
        .list({
          pagination: { limit: FIRST_PAGE, sortOrder: "desc" },
          resolveData: "all",
          runId: handle.runId,
          specVersion,
        })
        .catch(() => undefined);
      const event = tail?.data.find(
        (candidate) =>
          (candidate.eventType === "hook_created" || candidate.eventType === "hook_conflict") &&
          candidate.correlationId === correlationId,
      );
      if (event === undefined || slotOf(event) <= cursor.knownSeq) return undefined;
      return { event, events: [] as readonly WorldEvent[], hasMore: false };
    };
    try {
      return await world.events.create(handle.runId, eventPayload, eventParams);
    } catch (error) {
      if (!isWsClosedTransportError(error)) throw error;
      const reconciled = await reconcileAliasTail();
      if (reconciled !== undefined) return reconciled;
      try {
        return await world.events.create(handle.runId, eventPayload, eventParams);
      } catch (retryError) {
        if (isSuperseded(retryError)) {
          const afterRetry = await reconcileAliasTail();
          if (afterRetry !== undefined) return afterRetry;
        }
        throw retryError;
      }
    }
  };

  const bindContinuationAliasOwned = async (
    handle: RunHandle,
    cursor: Cursor,
    record: WorldSessionRecord,
    token: string,
  ): Promise<
    | {
        readonly conflict?: ContinuationAliasConflictError;
        readonly cursor: Cursor;
        readonly foreign: readonly MailboxEntry[];
      }
    | undefined
  > => {
    const aliasToken = `${ALIAS_TOKEN_PREFIX}${token}`;
    const correlationId = `hook_${ulid()}`;
    const metadata = utf8.encode(JSON.stringify({ sessionId: handle.sessionId }));
    try {
      const result = await createInBandAliasEvent(
        handle,
        cursor,
        correlationId,
        aliasToken,
        metadata,
      );
      const conflictError =
        result.event?.eventType === "hook_conflict" &&
        result.event.eventData?.conflictingRunId !== handle.runId
          ? new ContinuationAliasConflictError(
              token,
              typeof result.event.eventData?.conflictingRunId === "string"
                ? result.event.eventData.conflictingRunId
                : undefined,
            )
          : undefined;
      const slot = validSlotOf(result.event, cursor.knownSeq + 1);
      if (slot === undefined) {
        if (conflictError !== undefined) throw conflictError;
        return undefined;
      }
      const foreign = await collectForeignBetween(handle, cursor.knownSeq, slot, result);
      const next: Cursor = {
        ...cursor,
        knownSeq: slot,
        seqInBand: cursor.seqInBand + 1,
      };
      const cached = views.get(handle.runId);
      if (cached === undefined || cached.cursor.knownSeq <= next.knownSeq) {
        remember(views, handle.runId, { cursor: next, record: absorb(record, foreign) });
      }
      return {
        ...(conflictError !== undefined && { conflict: conflictError }),
        cursor: next,
        foreign,
      };
    } catch (error) {
      if (errorNamed(error, "EntityConflictError")) return undefined;
      if (errorNamed(error, "HookConflictError")) {
        const conflicting = (error as { readonly conflictingRunId?: unknown }).conflictingRunId;
        if (conflicting === handle.runId) return undefined;
        throw new ContinuationAliasConflictError(
          token,
          typeof conflicting === "string" ? conflicting : undefined,
        );
      }
      throw error;
    }
  };

  const bindContinuationAlias = async (
    sessionId: string,
    token: string,
    createOptions?: CreateSessionOptions,
  ): Promise<void> => {
    const handle = await openHandle(sessionId, true, createOptions);
    if (handle === undefined) {
      throw new Error(
        `WorldActor could not open session "${sessionId}" to bind continuation alias.`,
      );
    }
    const aliasToken = `${ALIAS_TOKEN_PREFIX}${token}`;
    const correlationId = `hook_${ulid()}`;
    const metadata = utf8.encode(JSON.stringify({ sessionId }));
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const view = await load(handle);
      try {
        const result = await createInBandAliasEvent(
          handle,
          view.cursor,
          correlationId,
          aliasToken,
          metadata,
        );
        const slot = validSlotOf(result.event, view.cursor.knownSeq + 1);
        if (slot !== undefined) {
          const foreign = await collectForeignBetween(handle, view.cursor.knownSeq, slot, result);
          const nextCursor: Cursor = {
            ...view.cursor,
            knownSeq: slot,
            seqInBand: view.cursor.seqInBand + 1,
          };
          const baseRecord =
            view.record ??
            (foreign.length > 0
              ? createInitialSessionRecord(handle.sessionId, Date.now())
              : undefined);
          const nextRecord = baseRecord === undefined ? undefined : absorb(baseRecord, foreign);
          const cached = views.get(handle.runId);
          if (cached === undefined || cached.cursor.knownSeq <= slot) {
            remember(views, handle.runId, { cursor: nextCursor, record: nextRecord });
          }
        }
        if (result.event?.eventType === "hook_conflict") {
          const conflicting = result.event.eventData?.conflictingRunId;
          if (conflicting === handle.runId) return;
          throw new ContinuationAliasConflictError(
            token,
            typeof conflicting === "string" ? conflicting : undefined,
          );
        }
        return;
      } catch (error) {
        if (isSuperseded(error)) {
          views.delete(handle.runId);
          continue;
        }
        if (errorNamed(error, "EntityConflictError")) return;
        if (errorNamed(error, "HookConflictError")) {
          const conflicting = (error as { readonly conflictingRunId?: unknown }).conflictingRunId;
          if (conflicting === handle.runId) return;
          throw new ContinuationAliasConflictError(
            token,
            typeof conflicting === "string" ? conflicting : undefined,
          );
        }
        throw error;
      }
    }
    throw new Error(`WorldActor could not bind continuation alias "${token}" after retries.`);
  };

  const resolveContinuationAlias = async (token: string): Promise<string | undefined> => {
    const aliasToken = `${ALIAS_TOKEN_PREFIX}${token}`;
    const hook = await world.hooks.getByToken(aliasToken).catch((error: unknown) => {
      if (errorNamed(error, "HookNotFoundError")) return undefined;
      throw error;
    });
    if (hook === undefined) return undefined;
    const fromMetadata = extractAliasSessionId(hook.metadata);
    if (fromMetadata !== undefined) return fromMetadata;
    const run = await world.runs
      .get(hook.runId, { resolveData: "none" })
      .catch((error: unknown) => {
        if (errorNamed(error, "WorkflowRunNotFoundError")) return undefined;
        throw error;
      });
    const startToken = run?.startHook?.token;
    if (startToken !== undefined && startToken.startsWith(TOKEN_PREFIX)) {
      return startToken.slice(TOKEN_PREFIX.length);
    }
    return undefined;
  };

  const adopt = (sessionId: string, run: WorldRun) =>
    handles.get(sessionId) ?? cache(sessionId, handleFor(sessionId, run.runId, run));

  const decryptExternalEncr = async (
    handle: RunHandle,
    bytes: Uint8Array,
  ): Promise<Uint8Array | undefined> => {
    if (
      bytes.byteLength >
        EXTERNAL_ENCR_PREFIX_BYTES + EXTERNAL_AES_GCM_NONCE_BYTES + EXTERNAL_AES_GCM_TAG_BITS / 8 &&
      encryption.keyOf !== undefined
    ) {
      try {
        const run = await world.runs
          .get(handle.runId, { resolveData: "none" })
          .catch(() => undefined);
        const rawKey = await encryption.keyOf(
          handle.runId,
          run?.deploymentId === undefined ? undefined : { deploymentId: run.deploymentId },
        );
        if (rawKey !== undefined && rawKey.byteLength === 32) {
          const aesKey = await crypto.subtle.importKey(
            "raw",
            new Uint8Array(rawKey),
            "AES-GCM",
            false,
            ["decrypt"],
          );
          const plain = await crypto.subtle.decrypt(
            {
              iv: new Uint8Array(
                bytes.subarray(
                  EXTERNAL_ENCR_PREFIX_BYTES,
                  EXTERNAL_ENCR_PREFIX_BYTES + EXTERNAL_AES_GCM_NONCE_BYTES,
                ),
              ),
              name: "AES-GCM",
              tagLength: EXTERNAL_AES_GCM_TAG_BITS,
            },
            aesKey,
            new Uint8Array(
              bytes.subarray(EXTERNAL_ENCR_PREFIX_BYTES + EXTERNAL_AES_GCM_NONCE_BYTES),
            ),
          );
          return new Uint8Array(plain);
        }
      } catch {}
    }
    try {
      return await handle.cipher.open(bytes, "mailbox");
    } catch {
      return undefined;
    }
  };

  const decodeExternalHookPayload = async (
    handle: RunHandle,
    payload: unknown,
  ): Promise<unknown> => {
    if (payload === undefined || payload === null) return undefined;
    if (payload instanceof Uint8Array) {
      const bytes = hasAsciiPrefix(payload, "encr")
        ? await decryptExternalEncr(handle, payload)
        : payload;
      if (bytes === undefined) return undefined;
      const devl = decodeDevalueBytes(bytes);
      if (devl !== undefined) return devl;
      try {
        return JSON.parse(text.decode(bytes));
      } catch {
        return undefined;
      }
    }
    if (typeof payload === "string") {
      try {
        return JSON.parse(payload);
      } catch {
        return undefined;
      }
    }
    return payload;
  };

  const mailboxOf = async (
    handle: RunHandle,
    event: WorldEvent,
  ): Promise<DecodedMailboxEvent | undefined> => {
    if (event.eventType !== "hook_received") return undefined;
    if (event.correlationId === handle.hookId) {
      return { entries: [await open<MailboxEntry>(handle, event.eventData?.payload, "mailbox")] };
    }
    const decoded = await decodeExternalHookPayload(handle, event.eventData?.payload);
    if (!isObject(decoded)) return undefined;
    if (
      decoded.kind === "handover" &&
      typeof decoded.index === "number" &&
      Number.isSafeInteger(decoded.index) &&
      decoded.index >= 0 &&
      Array.isArray(decoded.payloads)
    ) {
      const sourceSessionId = extractLegacySessionIdFromEvent(
        event.eventData?.token,
        decoded.attemptKey,
        handle.sessionId,
      );
      const partIndex = decoded.index;
      let entryIndex = 0;
      const entries = translateInboxPayloadsToMailbox(decoded.payloads, () => {
        const id = `handover:${sourceSessionId}:part:${partIndex}:${entryIndex}`;
        entryIndex += 1;
        return id;
      }).map((item) => item.entry);
      const disposeHookId =
        decoded.final === true && typeof event.correlationId === "string"
          ? event.correlationId
          : undefined;
      return {
        ...(disposeHookId !== undefined && { disposeHookId }),
        entries,
      };
    }
    if (
      typeof event.eventData?.token === "string" &&
      isSessionInboxHookToken(event.eventData.token)
    ) {
      const sourceSessionId = extractLegacySessionIdFromEvent(
        event.eventData.token,
        undefined,
        handle.sessionId,
      );
      const eventSlot = slotOf(event);
      let entryIndex = 0;
      const entries = translateInboxPayloadsToMailbox([decoded], () => {
        const id = `handover:${sourceSessionId}:slot:${eventSlot}:${entryIndex}`;
        entryIndex += 1;
        return id;
      }).map((item) => item.entry);
      return entries.length > 0 ? { entries } : undefined;
    }
    return undefined;
  };

  const load = async (handle: RunHandle): Promise<View> => {
    for (let attempt = 1; attempt <= MAX_CAS_RETRIES; attempt += 1) {
      const mail: { readonly entries: readonly MailboxEntry[]; readonly slot: number }[] = [];
      const deltas: Delta[] = [];
      const disposedHooks = new Set<string>();
      const finalHooks = new Set<string>();
      let sawFinalHandover = false;
      let checkpoint: Checkpoint | undefined;
      let inputsThrough: number | undefined;
      let snapshot: { readonly seq: number; readonly seqInBand: number } | undefined;
      let knownSeq = 0;
      let cursor: string | undefined;
      scan: for (let limit = FIRST_PAGE; ; limit = NEXT_PAGE) {
        const page = await world.events.list({
          pagination: { cursor, limit, sortOrder: "desc" },
          resolveData: "all",
          runId: handle.runId,
          specVersion,
        });
        snapshot ??= page.snapshot;
        for (const event of page.data) {
          const slot = slotOf(event);
          knownSeq = Math.max(knownSeq, slot);
          if (checkpoint !== undefined && slot <= checkpoint.inputsThrough) break scan;
          if (event.eventType === "hook_disposed" && typeof event.correlationId === "string") {
            disposedHooks.add(event.correlationId);
            continue;
          }
          const received = await mailboxOf(handle, event);
          if (received !== undefined) {
            if (received.entries.length > 0) mail.push({ entries: received.entries, slot });
            if (received.disposeHookId !== undefined) {
              sawFinalHandover = true;
              if (!disposedHooks.has(received.disposeHookId)) {
                finalHooks.add(received.disposeHookId);
              }
            }
          } else if (checkpoint === undefined && event.eventType === "step_started") {
            const { input, stepName } = event.eventData ?? {};
            if (stepName === DELTA_STEP) {
              const delta = await open<Delta>(handle, input, "delta");
              inputsThrough ??= delta.inputsThrough;
              deltas.push(delta);
            } else if (stepName === CHECKPOINT_STEP) {
              checkpoint = await open<Checkpoint>(handle, input, "checkpoint");
              assertSessionRecordV1(checkpoint.record);
              inputsThrough ??= checkpoint.inputsThrough;
            }
          }
        }
        if (!page.hasMore || page.cursor === null) break;
        cursor = page.cursor;
      }
      if (snapshot === undefined) {
        const probe = await world.events.list({
          pagination: { limit: 1, sortOrder: "asc" },
          resolveData: "none",
          runId: handle.runId,
          specVersion,
        });
        if (probe.snapshot === undefined) {
          throw new Error(
            `World returned no in-band snapshot for run "${handle.runId}"; WorldActor needs a Spec 9+ inBandFence World.`,
          );
        }
        if (probe.snapshot.seq !== knownSeq) {
          if (attempt < MAX_CAS_RETRIES) continue;
          throw new Error(
            `Failed to read a consistent in-band snapshot for run "${handle.runId}" after ${MAX_CAS_RETRIES} attempts.`,
          );
        }
        snapshot = probe.snapshot;
      }
      if (checkpoint === undefined && deltas.length > 0) {
        throw new Error(
          `Run "${handle.runId}" has ${deltas.length} WorldActor record deltas but no base checkpoint; refusing to rebuild session "${handle.sessionId}" from a partial log.`,
        );
      }
      for (const hookId of disposedHooks) clearPendingFinalHook(handle.runId, hookId);
      for (const hookId of finalHooks) recordPendingFinalHook(handle.runId, hookId);
      if (sawFinalHandover) {
        remember(finalizedHandover, handle.runId, true, WARM_RUNS);
      }
      const stored = deltas.reduceRight<WorldSessionRecord | undefined>(
        (record, { delta }) => applyRecordDelta(record!, delta),
        checkpoint?.record,
      );
      const foreign = mail
        .filter(({ slot }) => inputsThrough === undefined || slot > inputsThrough)
        .reverse()
        .flatMap(({ entries }) => entries);
      const base =
        stored ??
        (foreign.length > 0 ? createInitialSessionRecord(handle.sessionId, Date.now()) : undefined);
      return remember(views, handle.runId, {
        cursor: {
          chain: deltas.length,
          knownSeq: Math.max(knownSeq, snapshot.seq),
          seqInBand: snapshot.seqInBand,
          stored,
        },
        record: base === undefined ? undefined : absorb(base, foreign),
      });
    }
    throw new Error(`Failed to load WorldActor run "${handle.runId}".`);
  };

  const eventsBetween = async (handle: RunHandle, after: number, before: number) => {
    const found: WorldEvent[] = [];
    let cursor: string | undefined;
    while (true) {
      const page = await world.events.list({
        pagination: { cursor, limit: NEXT_PAGE, sortOrder: "desc" },
        resolveData: "all",
        runId: handle.runId,
        specVersion,
      });
      for (const event of page.data) {
        const slot = slotOf(event);
        if (slot <= after) return found.reverse();
        if (slot < before) found.push(event);
      }
      if (!page.hasMore || page.cursor === null) return found.reverse();
      cursor = page.cursor;
    }
  };

  const isWsClosedTransportError = (error: unknown): boolean => {
    if (!(error instanceof Error)) return false;
    const code = Reflect.get(error, "code");
    const cause = Reflect.get(error, "cause");
    return (
      code === "TRANSPORT" &&
      (error.message.includes("WS connection closed") ||
        (cause instanceof Error && cause.name === "WsTransportError"))
    );
  };

  const createWorldEvent: WorldPort["events"]["create"] = async (runId, data, params) => {
    try {
      return await world.events.create(runId, data, params);
    } catch (error) {
      if (!isWsClosedTransportError(error)) throw error;
      return await world.events.create(runId, data, params);
    }
  };

  const write = async (
    handle: RunHandle,
    cursor: Cursor,
    record: WorldSessionRecord,
  ): Promise<{ readonly cursor: Cursor; readonly foreign: readonly MailboxEntry[] }> => {
    const hasFinal =
      finalizedHandover.has(handle.runId) || (pendingFinalHooks.get(handle.runId)?.size ?? 0) > 0;
    let committedRecord = record;
    if (hasFinal && committedRecord.handoverDrainUntil !== undefined) {
      const { handoverDrainUntil: _cleared, ...withoutDrain } = committedRecord;
      committedRecord = withoutDrain;
    }
    const inputsThrough = cursor.knownSeq;
    const delta =
      cursor.stored === undefined || cursor.chain >= MAX_DELTA_CHAIN
        ? undefined
        : diffRecord(cursor.stored, committedRecord);
    const full =
      delta === undefined || JSON.stringify(delta).length >= JSON.stringify(committedRecord).length;
    const correlationId = `step_${ulid()}`;
    const eventPayload: WorldEventCreate = {
      correlationId,
      eventData: {
        attempt: 1,
        inline: true,
        input: full
          ? await seal(
              handle,
              { inputsThrough, record: committedRecord, v: 1 } satisfies Checkpoint,
              "checkpoint",
            )
          : await seal(handle, { delta: delta!, inputsThrough, v: 1 } satisfies Delta, "delta"),
        stepName: full ? CHECKPOINT_STEP : DELTA_STEP,
      },
      eventType: "step_started",
      specVersion,
    };
    const eventParams = {
      eventCount: cursor.knownSeq,
      expectedSeqInBand: cursor.seqInBand,
      inBand: true,
    };
    const reconcileWriteTail = async () => {
      const tail = await world.events
        .list({
          pagination: { limit: FIRST_PAGE, sortOrder: "desc" },
          resolveData: "none",
          runId: handle.runId,
          specVersion,
        })
        .catch(() => undefined);
      const event = tail?.data.find(
        (candidate) =>
          candidate.eventType === "step_started" && candidate.correlationId === correlationId,
      );
      if (event === undefined || slotOf(event) <= cursor.knownSeq) return undefined;
      return { event, events: [] as readonly WorldEvent[], hasMore: false };
    };
    const reconcileOrThrow = async (error: unknown) => {
      if (isSuperseded(error)) throw error;
      const status =
        error &&
        typeof error === "object" &&
        ("status" in error ? error.status : "statusCode" in error ? error.statusCode : undefined);
      if (typeof status === "number" && status >= 400 && status < 500 && status !== 408)
        throw error;
      const reconciled = await reconcileWriteTail();
      if (reconciled !== undefined) return reconciled;
      throw error;
    };
    let result: Awaited<ReturnType<WorldPort["events"]["create"]>>;
    try {
      result = await world.events.create(handle.runId, eventPayload, eventParams);
    } catch (error) {
      if (isWsClosedTransportError(error)) {
        const reconciled = await reconcileWriteTail();
        if (reconciled !== undefined) {
          result = reconciled;
        } else {
          try {
            result = await world.events.create(handle.runId, eventPayload, eventParams);
          } catch (retryError) {
            if (isSuperseded(retryError)) {
              const afterRetry = await reconcileWriteTail();
              if (afterRetry !== undefined) {
                result = afterRetry;
              } else {
                throw retryError;
              }
            } else {
              result = await reconcileOrThrow(retryError);
            }
          }
        }
      } else {
        result = await reconcileOrThrow(error);
      }
    }
    const slot = slotOf(result.event!);
    const foreign: MailboxEntry[] = [
      ...(await collectForeignBetween(handle, cursor.knownSeq, slot, result)),
    ];
    let next: Cursor = {
      chain: full ? 0 : cursor.chain + 1,
      knownSeq: slot,
      seqInBand: cursor.seqInBand + 1,
      stored: committedRecord,
    };
    const hooksToDispose = pendingFinalHooks.get(handle.runId);
    if (hooksToDispose !== undefined && hooksToDispose.size > 0) {
      const createDispose = world.events.create as HookDisposeEventCreator;
      for (const hookId of Array.from(hooksToDispose)) {
        try {
          const disposed = await createDispose(
            handle.runId,
            {
              correlationId: hookId,
              eventType: "hook_disposed",
              specVersion,
            },
            {
              eventCount: next.knownSeq,
              expectedSeqInBand: next.seqInBand,
              inBand: true,
            },
          );
          clearPendingFinalHook(handle.runId, hookId);
          const disposedSlot = validSlotOf(disposed.event, next.knownSeq + 1);
          if (disposedSlot !== undefined) {
            foreign.push(
              ...(await collectForeignBetween(handle, next.knownSeq, disposedSlot, disposed)),
            );
            next = {
              ...next,
              knownSeq: disposedSlot,
              seqInBand: next.seqInBand + 1,
            };
          }
        } catch (disposeError) {
          if (
            errorNamed(disposeError, "EntityConflictError") ||
            errorNamed(disposeError, "HookNotFoundError")
          ) {
            clearPendingFinalHook(handle.runId, hookId);
            continue;
          }
          if (isSuperseded(disposeError)) break;
        }
      }
    }
    if (
      committedRecord.handoverDrainUntil === undefined &&
      (pendingFinalHooks.get(handle.runId)?.size ?? 0) === 0
    ) {
      finalizedHandover.delete(handle.runId);
    }
    const cached = views.get(handle.runId);
    if (cached === undefined || cached.cursor.knownSeq <= next.knownSeq) {
      remember(views, handle.runId, { cursor: next, record: absorb(committedRecord, foreign) });
    }
    return { cursor: next, foreign };
  };

  const post = async (handle: RunHandle, entry: MailboxEntry, resumeId?: string) => {
    await createWorldEvent(
      handle.runId,
      {
        correlationId: handle.hookId,
        eventData: { payload: await seal(handle, entry, "mailbox"), token: handle.token },
        eventType: "hook_received",
        specVersion,
      },
      { inBand: false, ...(resumeId !== undefined && { resumeId }) },
    );
  };

  const completeRun = async (
    handle: RunHandle,
    status: "completed" | "failed",
    error?: unknown,
  ): Promise<void> => {
    if (!isDirectWorldRunId(handle.sessionId)) return;
    const eventData: WorldEventCreate =
      status === "failed"
        ? {
            eventData: {
              error: await handle.cipher.seal(
                utf8.encode(
                  JSON.stringify(
                    error instanceof Error
                      ? { message: error.message, name: error.name }
                      : typeof error === "object" && error !== null
                        ? error
                        : { message: typeof error === "string" ? error : "Session failed" },
                  ),
                ),
                "run_failed",
              ),
            },
            eventType: "run_failed",
            specVersion,
          }
        : {
            eventData: {},
            eventType: "run_completed",
            specVersion,
          };
    for (let attempt = 1; ; attempt += 1) {
      try {
        await createWorldEvent(handle.runId, eventData, { inBand: false });
        return;
      } catch (writeError) {
        if (attempt > 1 && errorNamed(writeError, "EntityConflictError")) return;
        const statusCode =
          writeError &&
          typeof writeError === "object" &&
          ("status" in writeError
            ? writeError.status
            : "statusCode" in writeError
              ? writeError.statusCode
              : undefined);
        if (
          attempt >= COMPLETE_RUN_ATTEMPTS ||
          (typeof statusCode === "number" &&
            statusCode >= 400 &&
            statusCode < 500 &&
            statusCode !== 408 &&
            statusCode !== 429)
        ) {
          throw writeError;
        }
        await pause(attempt * 50);
      }
    }
  };

  const cas = async <T>(
    handle: RunHandle,
    plan: (current: WorldSessionRecord | undefined, view: View) => Plan<T> | Promise<Plan<T>>,
  ): Promise<{
    readonly result: T;
    readonly written?: { cursor: Cursor; record: WorldSessionRecord };
  }> => {
    const warm = views.get(handle.runId);
    for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
      const cached = attempt === 0 ? warm : undefined;
      const view = cached ?? (await load(handle));
      const step = await plan(view.record, view);
      if (step.kind === "done") {
        if (cached !== undefined) continue;
        return { result: step.result };
      }
      try {
        const written = await write(handle, view.cursor, step.record);
        return {
          result: step.result,
          written: {
            cursor: written.cursor,
            record: absorb(written.cursor.stored ?? step.record, written.foreign),
          },
        };
      } catch (error) {
        if (!isSuperseded(error)) throw error;
      }
    }
    throw new Error(
      `Failed to commit WorldActor state for session "${handle.sessionId}" after ${MAX_CAS_RETRIES} in-band fence retries.`,
    );
  };

  const seedSession = async (
    sessionId: string,
    record: WorldSessionRecord,
    options: SeedSessionOptions = {},
  ): Promise<RunHandle> => {
    const handle = await openHandle(sessionId, true, options.createOptions);
    if (handle === undefined) {
      throw new Error(`WorldActor could not open session "${sessionId}" to seed state.`);
    }
    const history = options.history ?? [];
    const sealed = history.length - (history.length % HISTORY_CHUNK_SIZE);
    const historyChunkIds =
      sealed > 0
        ? await saveHistoryChunks(
            handle.chunks,
            sessionId,
            history.slice(0, sealed),
            record.historyChunkIds,
          )
        : record.historyChunkIds;
    const historyTail =
      sealed < history.length
        ? history.slice(sealed)
        : history.length === 0
          ? record.historyTail
          : undefined;
    const { historyTail: _previousTail, ...baseRecord } = record;
    const seededRecord: WorldSessionRecord = assertSessionRecordV1({
      ...baseRecord,
      historyChunkIds,
      ...(historyTail !== undefined && { historyTail }),
      sessionId,
    });
    const outcome = await cas<boolean>(handle, (existing) => {
      if (existing !== undefined) return { kind: "done", result: false };
      return { kind: "write", record: seededRecord, result: true };
    });
    if (!outcome.result) {
      throw new Error(
        `WorldActor session "${sessionId}" already has state; refusing to overwrite.`,
      );
    }
    return handle;
  };

  const encodeEntry = (entry: StreamEntry): string =>
    entry.kind === "mark"
      ? `M ${entry.epoch} ${entry.nonce}`
      : entry.kind === "skip"
        ? `S ${entry.seq} ${entry.epoch}`
        : entry.kind === "progress"
          ? `P ${entry.epoch} ${entry.json}`
          : entry.kind === "oob"
            ? `O ${entry.epoch} ${entry.json}`
            : `${entry.seq} ${entry.epoch} ${entry.json}`;

  const decodeEntry = async (handle: RunHandle, chunk: Uint8Array): Promise<StreamEntry> => {
    const raw = text.decode(await handle.cipher.open(chunk, handle.streamName));
    const parsed = parseStreamEntry(raw);
    if (parsed === undefined) {
      throw new Error(`Invalid WorldActor stream entry for session "${handle.sessionId}".`);
    }
    return parsed;
  };

  const frameChunk = (bytes: Uint8Array): Uint8Array => {
    const out = new Uint8Array(4 + bytes.byteLength);
    new DataView(out.buffer, out.byteOffset, 4).setUint32(0, bytes.byteLength, false);
    out.set(bytes, 4);
    return out;
  };

  const sealEntry = async (handle: RunHandle, entry: StreamEntry) =>
    frameChunk(await handle.cipher.seal(utf8.encode(encodeEntry(entry)), handle.streamName));

  const fenceStream = async (
    handle: RunHandle,
    epoch: number,
  ): Promise<{ readonly chunkIndex: number; readonly next: number }> => {
    const nonce = ulid();
    await writeChunks(world, handle.runId, handle.streamName, [
      await sealEntry(handle, { epoch, kind: "mark", nonce }),
    ]);
    const filter = createLineFilter(handle.sessionId);
    let chunkIndex = 0;
    for (const chunk of await readAll(world, handle.runId, handle.streamName)) {
      chunkIndex += 1;
      const entry = await decodeEntry(handle, unwrapSingleFrame(chunk));
      if (entry.kind === "mark" && entry.nonce === nonce) {
        return { chunkIndex, next: filter.next };
      }
      filter.accept(entry);
    }
    throw new Error(
      `Session "${handle.sessionId}" stream lost its takeover marker at epoch ${epoch}; refusing to write lines that could interleave with a superseded worker.`,
    );
  };

  const waitForLocalFeed = (feed: LocalLineFeed, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = () => {
        feed.waiters.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      feed.waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  };

  const beginLocalFeed = (handle: RunHandle, epoch: number, expectedSeq: number): void => {
    const existing = feeds.get(handle.runId);
    if (
      existing !== undefined &&
      !existing.closed &&
      (existing.epoch === epoch ||
        (existing.epoch === epoch - 1 && existing.nextSeq === expectedSeq))
    ) {
      existing.epoch = epoch;
      existing.active = true;
      return;
    }
    if (existing !== undefined) {
      existing.active = false;
      wakeFeed(existing);
    }
    rememberFeed(handle.runId, {
      active: true,
      closed: false,
      epoch,
      firstSeq: expectedSeq,
      lines: new Map(),
      nextSeq: expectedSeq,
      oobSubscribers: new Set(),
      progressSubscribers: new Set(),
      waiters: new Set(),
    });
  };

  const endLocalFeed = (handle: RunHandle, epoch: number, closed = false): void => {
    const existing = feeds.get(handle.runId);
    if (existing === undefined || existing.epoch !== epoch) return;
    if (closed) existing.closed = true;
    existing.active = false;
    wakeFeed(existing);
  };

  const invalidateLocalFeed = (handle: RunHandle): void => {
    const existing = feeds.get(handle.runId);
    if (existing === undefined) return;
    existing.active = false;
    wakeFeed(existing);
    feeds.delete(handle.runId);
  };

  const createLineWriter = (
    handle: RunHandle,
    epoch: number,
    start: number,
    startChunkIndex: number,
    options: {
      readonly flushMs?: number;
      readonly initialSeek?: StreamSeek;
      readonly isLeaseExpired?: () => boolean;
    } = {},
  ): LineWriter => {
    const flushMs = options.flushMs ?? 0;
    const queued = new Map<number, string | undefined>();
    const progressAt = new Map<number, string[]>();
    let next = start;
    let chunkIndex = startChunkIndex;
    let lastSeek: StreamSeek | undefined = options.initialSeek;
    let chain: Promise<void> = Promise.resolve();
    let scheduled = false;
    let failure: unknown;
    let stopped = false;
    const pump = async () => {
      scheduled = false;
      while (!stopped && failure === undefined && (queued.has(next) || progressAt.has(next))) {
        const batch: (
          | {
              readonly kind: "line";
              readonly seq: number;
              readonly epoch: number;
              readonly json: string;
            }
          | { readonly kind: "skip"; readonly seq: number; readonly epoch: number }
          | {
              readonly kind: "progress";
              readonly afterSeq: number;
              readonly epoch: number;
              readonly json: string;
            }
        )[] = [];
        let cursor = next;
        while (queued.has(cursor) || progressAt.has(cursor)) {
          const progressList = progressAt.get(cursor);
          if (progressList !== undefined) {
            for (const json of progressList) {
              batch.push({ afterSeq: cursor, epoch, json, kind: "progress" });
            }
          }
          if (!queued.has(cursor)) break;
          const json = queued.get(cursor);
          batch.push(
            json === undefined
              ? { epoch, kind: "skip", seq: cursor }
              : { epoch, json, kind: "line", seq: cursor },
          );
          cursor += 1;
        }
        const chunks = await Promise.all(batch.map((entry) => sealEntry(handle, entry)));
        for (let attempt = 1; ; attempt += 1) {
          try {
            await writeChunks(world, handle.runId, handle.streamName, chunks);
            break;
          } catch (error) {
            if (attempt >= STREAM_WRITE_ATTEMPTS || stopped) {
              failure = error;
              return;
            }
            await pause(attempt * 5);
          }
        }
        if (stopped) return;
        let durableCount = 0;
        const sentProgressCounts = new Map<number, number>();
        for (const entry of batch) {
          if (entry.kind === "progress") {
            sentProgressCounts.set(
              entry.afterSeq,
              (sentProgressCounts.get(entry.afterSeq) ?? 0) + 1,
            );
          } else {
            queued.delete(entry.seq);
            durableCount += 1;
          }
        }
        for (const [seq, count] of sentProgressCounts) {
          const current = progressAt.get(seq);
          if (current !== undefined) {
            if (count >= current.length) progressAt.delete(seq);
            else current.splice(0, count);
          }
        }
        next += durableCount;
        chunkIndex += batch.length;
        lastSeek = { chunkIndex, epoch, seq: next };
        if ((confirmed.get(handle.runId)?.epoch ?? -1) <= epoch) {
          remember(confirmed, handle.runId, lastSeek);
        }
        if (sentProgressCounts.size > 0 && options.isLeaseExpired?.() === true) {
          invalidateLocalFeed(handle);
          continue;
        }
        const feed = feeds.get(handle.runId);
        if (feed !== undefined && feed.epoch === epoch) {
          for (const entry of batch) {
            if (entry.kind === "line" && entry.seq >= feed.firstSeq) {
              feed.lines.set(entry.seq, { epoch, json: entry.json, seq: entry.seq });
            } else if (entry.kind === "progress") {
              for (const notify of feed.progressSubscribers) {
                notify({ afterSeq: entry.afterSeq, epoch, json: entry.json });
              }
            }
          }
          if (next > feed.nextSeq) feed.nextSeq = next;
          trimFeed(feed);
          wakeFeed(feed);
        }
      }
    };
    const kick = () => {
      if (scheduled || stopped) return;
      scheduled = true;
      chain = chain.then(() => (flushMs > 0 ? pause(flushMs) : undefined)).then(pump);
    };
    return {
      confirmed: () => next,
      confirmedSeek: () => lastSeek,
      async flush() {
        kick();
        await chain;
        if (failure !== undefined) throw failure;
        if (queued.size > 0 && !stopped) {
          throw new Error(
            `Session "${handle.sessionId}" stream has unwritten lines after ${next}; a commit owning them never landed.`,
          );
        }
      },
      put(seq, json, durable = true) {
        if (stopped || seq < next) return;
        if (!durable) {
          if (json === undefined) return;
          const list = progressAt.get(seq);
          if (list === undefined) progressAt.set(seq, [json]);
          else list.push(json);
          if (seq === next) kick();
          return;
        }
        queued.set(seq, json);
        if (queued.has(next)) kick();
      },
      stop() {
        stopped = true;
        endLocalFeed(handle, epoch);
      },
    };
  };

  const writeDirectLine = async (
    handle: RunHandle,
    epoch: number,
    seq: number,
    json: string,
  ): Promise<void> => {
    const chunk = await sealEntry(handle, { epoch, json, kind: "line", seq });
    await writeChunks(world, handle.runId, handle.streamName, [chunk]);
    const info = await world.streams
      .getInfo(handle.runId, handle.streamName)
      .catch(() => undefined);
    if (
      info !== undefined &&
      info.tailIndex >= 0 &&
      (confirmed.get(handle.runId)?.epoch ?? -1) <= epoch
    ) {
      remember(confirmed, handle.runId, { chunkIndex: info.tailIndex + 1, epoch, seq: seq + 1 });
    }
    const feed = feeds.get(handle.runId);
    if (feed !== undefined) {
      if (!feed.closed && feed.epoch <= epoch && feed.nextSeq === seq && seq >= feed.firstSeq) {
        feed.epoch = epoch;
        feed.lines.set(seq, { epoch, json, seq });
        feed.nextSeq = seq + 1;
        trimFeed(feed);
        wakeFeed(feed);
      } else {
        invalidateLocalFeed(handle);
      }
    }
  };

  const writeOutOfBandLine = async (
    handle: RunHandle,
    epoch: number,
    json: string,
  ): Promise<void> => {
    const chunk = await sealEntry(handle, { epoch, json, kind: "oob" });
    await writeChunks(world, handle.runId, handle.streamName, [chunk]);
    const feed = feeds.get(handle.runId);
    if (feed !== undefined && !feed.closed) {
      feed.hasOob = true;
      for (const notify of feed.oobSubscribers) {
        notify({ afterSeq: feed.nextSeq, epoch, json });
      }
      wakeFeed(feed);
    }
  };

  async function* readRawStream(
    handle: RunHandle,
    follow: boolean,
    startChunk: number,
    signal?: AbortSignal,
  ): AsyncGenerator<{ readonly chunkIndex: number; readonly entry: StreamEntry }> {
    if (!follow) {
      const info = await world.streams
        .getInfo(handle.runId, handle.streamName)
        .catch(() => undefined);
      if (info === undefined || info.tailIndex < 0) return;
      let cursor: string | undefined;
      let read = 0;
      while (true) {
        const page = await world.streams.getChunks(handle.runId, handle.streamName, {
          cursor,
          limit: STREAM_PAGE,
        });
        for (const chunk of page.data) {
          if (read > info.tailIndex || signal?.aborted) return;
          const chunkIndex = read;
          read += 1;
          yield { chunkIndex, entry: await decodeEntry(handle, unwrapSingleFrame(chunk.data)) };
        }
        if (!page.hasMore || page.cursor === null) return;
        cursor = page.cursor;
      }
    }
    const readable = await world.streams.get(handle.runId, handle.streamName, startChunk);
    const reader = readable.getReader();
    const cancel = () => void reader.cancel(signal?.reason).catch(() => undefined);
    signal?.addEventListener("abort", cancel, { once: true });
    let pending: Uint8Array = new Uint8Array(0);
    let nextChunkIndex = startChunk;
    try {
      while (!signal?.aborted) {
        const { done, value } = await reader.read();
        if (done || signal?.aborted) return;
        if (value.byteLength === 0) continue;
        pending = pending.byteLength === 0 ? value : concatBytes([pending, value]);
        while (pending.byteLength >= 4) {
          const frameLen = new DataView(pending.buffer, pending.byteOffset, 4).getUint32(0, false);
          if (frameLen === 0 || frameLen > 16 * 1024 * 1024) {
            const raw = pending;
            pending = new Uint8Array(0);
            const chunkIndex = nextChunkIndex;
            nextChunkIndex += 1;
            yield { chunkIndex, entry: await decodeEntry(handle, raw) };
            break;
          }
          if (pending.byteLength < 4 + frameLen) break;
          const payload = pending.subarray(4, 4 + frameLen);
          pending = pending.subarray(4 + frameLen);
          const chunkIndex = nextChunkIndex;
          nextChunkIndex += 1;
          yield { chunkIndex, entry: await decodeEntry(handle, payload) };
        }
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async function* readStream(
    handle: RunHandle,
    options: {
      readonly fallbackSeek?: StreamSeek;
      readonly includeLeadingProgress?: boolean;
      readonly requireThrough?: number;
      readonly follow: boolean;
      readonly signal?: AbortSignal;
      readonly startIndex: number;
    },
  ): AsyncGenerator<ConfirmedLine> {
    const { fallbackSeek, follow, signal } = options;
    const includeLeadingProgress = options.includeLeadingProgress === true;
    let cursor = options.startIndex;
    if (follow) {
      const feed = feeds.get(handle.runId);
      const canUseFeed =
        feed !== undefined &&
        feed.hasOob !== true &&
        cursor >= feed.firstSeq &&
        (feed.active ||
          (feed.nextSeq > cursor && views.get(handle.runId)?.record?.fence === feed.epoch));
      if (canUseFeed) {
        const pendingProgress: EphemeralProgress[] = [];
        const pendingOob: EphemeralProgress[] = [];
        const onProgress = (entry: EphemeralProgress) => {
          pendingProgress.push(entry);
          if (pendingProgress.length > MAX_FEED_LINES) pendingProgress.shift();
        };
        const onOob = (entry: EphemeralProgress) => {
          pendingOob.push(entry);
          if (pendingOob.length > MAX_FEED_LINES) pendingOob.shift();
        };
        feed.progressSubscribers.add(onProgress);
        feed.oobSubscribers.add(onOob);
        try {
          feedLoop: while (!signal?.aborted) {
            while (cursor < feed.nextSeq) {
              if (cursor < feed.firstSeq) break feedLoop;
              yield* drainEphemeral(
                pendingOob,
                pendingProgress,
                cursor,
                options.startIndex,
                includeLeadingProgress,
                signal,
              );
              if (signal?.aborted) return;
              const entry = feed.lines.get(cursor);
              cursor += 1;
              if (entry === undefined) continue;
              yield entry;
              if (signal?.aborted) return;
            }
            yield* drainEphemeral(
              pendingOob,
              pendingProgress,
              cursor,
              options.startIndex,
              includeLeadingProgress,
              signal,
            );
            if (signal?.aborted) return;
            if (cursor < feed.firstSeq) break;
            if (feed.closed) return;
            if (!feed.active) break;
            await waitForLocalFeed(feed, signal);
          }
        } finally {
          feed.progressSubscribers.delete(onProgress);
          feed.oobSubscribers.delete(onOob);
        }
        if (signal?.aborted) return;
      }
    }
    const pickSeek = (candidates: readonly (StreamSeek | undefined)[]): StreamSeek | undefined => {
      let best: StreamSeek | undefined;
      for (const candidate of candidates) {
        if (candidate === undefined || candidate.seq > cursor) continue;
        if (best === undefined || candidate.seq > best.seq) best = candidate;
      }
      return best;
    };
    const seek = pickSeek([
      views.get(handle.runId)?.record?.streamSeek,
      observedSeeks.get(handle.runId),
      fallbackSeek,
    ]);
    const canSeek = follow && seek !== undefined && cursor >= seek.seq;
    const filter = createLineFilter(
      handle.sessionId,
      canSeek ? { epoch: seek.epoch, next: seek.seq } : undefined,
    );
    for await (const { chunkIndex, entry } of readRawStream(
      handle,
      follow,
      canSeek ? seek.chunkIndex : 0,
      signal,
    )) {
      const prevNext = filter.next;
      const accepted = filter.accept(entry);
      if (filter.next > prevNext && filter.epoch >= 0) {
        const currentObserved = observedSeeks.get(handle.runId);
        if (
          currentObserved === undefined ||
          filter.next > currentObserved.seq ||
          (filter.next === currentObserved.seq && filter.epoch >= currentObserved.epoch)
        ) {
          remember(observedSeeks, handle.runId, {
            chunkIndex: chunkIndex + 1,
            epoch: filter.epoch,
            seq: filter.next,
          });
        }
      }
      if (!accepted) continue;
      if (entry.kind === "progress") {
        if (includeLeadingProgress ? filter.next >= cursor : filter.next > cursor) {
          yield { epoch: entry.epoch, json: entry.json, seq: Math.max(0, filter.next - 1) };
        }
        continue;
      }
      if (entry.kind === "oob") {
        if (filter.next >= cursor) {
          yield { epoch: entry.epoch, json: entry.json, seq: Math.max(0, filter.next - 1) };
        }
        continue;
      }
      if (entry.kind !== "line" || entry.seq < cursor) continue;
      yield { epoch: entry.epoch, json: entry.json, seq: entry.seq };
    }
    if (options.requireThrough !== undefined && filter.next < options.requireThrough)
      throw new Error("Incomplete World stream");
  }

  let followRoutingAllowed = world.capabilities?.queueFollowRouting === true;
  let cachedLatestDeployment: { readonly id: string; readonly expiresAt: number } | undefined;
  const LATEST_DEPLOYMENT_TTL_MS = 30_000;

  const isFollowRoutingRejected = (error: unknown): boolean => {
    if (error instanceof Error) {
      return error.name === "ForbiddenError" || error.message.includes("Vqs-Routing: follow");
    }
    return false;
  };

  const resolveLatestWithTimeout = async (): Promise<string | undefined> => {
    if (world.resolveLatestDeploymentId === undefined) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        world.resolveLatestDeploymentId().catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), LATEST_DEPLOYMENT_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const resolvePinnedDeploymentId = async (
    options: WorldQueueOptions,
    preferLatest: boolean,
  ): Promise<string | undefined> => {
    if (options.deploymentId !== undefined) return options.deploymentId;
    const currentDeploymentId = globalThis.process?.env?.VERCEL_DEPLOYMENT_ID;
    const vercelEnv = globalThis.process?.env?.VERCEL_ENV;
    if (
      currentDeploymentId !== undefined &&
      vercelEnv !== undefined &&
      vercelEnv !== "production"
    ) {
      return currentDeploymentId;
    }
    const needsLatest =
      preferLatest ||
      currentDeploymentId === undefined ||
      (options.delaySeconds !== undefined && options.delaySeconds > 0);
    if (!needsLatest) return currentDeploymentId;
    const ts = Date.now();
    if (cachedLatestDeployment !== undefined && cachedLatestDeployment.expiresAt > ts) {
      return cachedLatestDeployment.id;
    }
    const resolved = await resolveLatestWithTimeout();
    if (resolved !== undefined) {
      cachedLatestDeployment = { expiresAt: Date.now() + LATEST_DEPLOYMENT_TTL_MS, id: resolved };
      return resolved;
    }
    return currentDeploymentId;
  };

  const enqueue = async (
    handle: RunHandle,
    input: WakeInput,
    options: WorldQueueOptions = {},
  ): Promise<WorldQueueResult> => {
    const payload = { input, runId: handle.runId, runSpecVersion: specVersion };
    const wantsFollow =
      options.routing === "follow" ||
      (options.routing === undefined && options.deploymentId === undefined);
    if (wantsFollow && followRoutingAllowed) {
      try {
        return await world.queue(topic, payload, {
          ...options,
          routing: "follow",
          specVersion,
        });
      } catch (error) {
        if (!isFollowRoutingRejected(error)) throw error;
        followRoutingAllowed = false;
      }
    }
    const { routing: _ignoredRouting, ...pinnedOptions } = options;
    const deploymentId = await resolvePinnedDeploymentId(pinnedOptions, wantsFollow);
    return await world.queue(topic, payload, {
      ...pinnedOptions,
      ...(deploymentId !== undefined && { deploymentId }),
      specVersion,
    });
  };

  const publishedThrough = async (
    handle: RunHandle,
    fence: number,
    next: number,
  ): Promise<StreamSeek | undefined> => {
    if (next <= 0) return undefined;
    const info = await world.streams
      .getInfo(handle.runId, handle.streamName)
      .catch(() => undefined);
    if (info === undefined || info.tailIndex < next - 1) return undefined;
    const signal = AbortSignal.timeout(5_000);
    for await (const { entry: tail } of readRawStream(handle, true, info.tailIndex, signal)) {
      if (tail.epoch === fence && tail.kind === "line" && tail.seq + 1 === next) {
        return { chunkIndex: info.tailIndex + 1, epoch: fence, seq: next };
      }
      return undefined;
    }
    signal.throwIfAborted();
    return undefined;
  };

  const confirmedSeek = (handle: RunHandle, epoch: number): StreamSeek | undefined => {
    const mark = confirmed.get(handle.runId);
    return mark?.epoch === epoch ? mark : undefined;
  };

  const knownSeek = (handle: RunHandle): StreamSeek | undefined => {
    const viewSeek = views.get(handle.runId)?.record?.streamSeek;
    const observed = observedSeeks.get(handle.runId);
    if (viewSeek === undefined) return observed;
    if (observed === undefined) return viewSeek;
    return observed.seq >= viewSeek.seq ? observed : viewSeek;
  };

  const hasLocalFeed = (handle: RunHandle, startIndex: number): boolean => {
    const feed = feeds.get(handle.runId);
    return (
      feed !== undefined &&
      startIndex >= feed.firstSeq &&
      (feed.active || feed.closed || startIndex < feed.nextSeq)
    );
  };

  const hasPendingFinalHooks = (handle: RunHandle): boolean =>
    (pendingFinalHooks.get(handle.runId)?.size ?? 0) > 0;

  const isHandoverFinalized = (handle: RunHandle): boolean =>
    finalizedHandover.has(handle.runId) || hasPendingFinalHooks(handle);

  return {
    adopt,
    beginLocalFeed,
    bindContinuationAlias,
    bindContinuationAliasOwned,
    cas,
    completeRun,
    confirmedSeek,
    createLineWriter,
    endLocalFeed,
    enqueue,
    fenceStream,
    hasLocalFeed,
    hasPendingFinalHooks,
    invalidateLocalFeed,
    isHandoverFinalized,
    knownSeek,
    load,
    open: openHandle,
    post,
    publishedThrough,
    readStream,
    resolveContinuationAlias,
    seedSession,
    topic,
    write,
    writeDirectLine,
    writeOutOfBandLine,
  };
}

export type RunIo = ReturnType<typeof createRunIo>;

export type QueueMessageHandler = (
  message: unknown,
  meta: { readonly invocationStartedAt?: number; readonly deliveryCount?: number },
) => Promise<unknown>;

export const queuePrefixOf = (topic: string) => topic.slice(0, topic.length - "session".length);

export function httpQueueHandler(
  world: WorldPort,
  prefix: string,
  handler: QueueMessageHandler,
): (request: Request) => Promise<Response> {
  if (typeof world.createQueueHandler !== "function") {
    throw new Error(
      "WorldActor handleQueue() needs a World that implements createQueueHandler(prefix, handler) from the @workflow/world >= 5.4.2 Queue interface, and this World does not. Receive queue deliveries yourself and pass each message to handleQueueMessage(message, meta) instead.",
    );
  }
  return world.createQueueHandler(prefix, handler);
}

const queueSlots = () =>
  eveGlobal(
    "eve.world-queue-handlers",
    () => new WeakMap<object, Map<string, { current: QueueMessageHandler }>>(),
  );

export function registerWorldQueueHandler(
  world: WorldPort,
  prefix: string,
  handler: QueueMessageHandler,
): boolean {
  if (world.registerHandler === undefined) return false;
  const slots = queueSlots();
  let byPrefix = slots.get(world);
  if (byPrefix === undefined) slots.set(world, (byPrefix = new Map()));
  const slot = byPrefix.get(prefix);
  if (slot !== undefined) {
    slot.current = handler;
    return true;
  }
  const fresh = { current: handler };
  byPrefix.set(prefix, fresh);
  world.registerHandler(
    prefix,
    httpQueueHandler(world, prefix, (message, meta) => fresh.current(message, meta)),
  );
  return true;
}
