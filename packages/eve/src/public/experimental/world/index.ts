import type { CoreAgentInput } from "#embed/core-agent.js";
import {
  defineBuiltinDurableTool,
  type BuiltinDurableContext,
} from "#hosts/fenced/durable-tools.js";
import { encryptedStorage as encryptStorage } from "#hosts/world/encryption.js";
import type { ActorDeliverResult } from "#hosts/fenced/fenced-actor.js";
import { createPostgresStorage } from "#hosts/world/postgres-storage.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { worldStreamBlobs as streamBlobs } from "#hosts/world/world-actor-io.js";
import {
  cachedLocalWorld as cachedWorld,
  createWorldQueueRouter as createRouter,
  createWorldRuntime as createRuntime,
  type InternalWorld,
} from "#hosts/world/world-runtime.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import type { JsonValue } from "#shared/json.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { ToolSchemaSource } from "#tools/schema.js";

/**
 * The structural slice of a Workflow World that `createWorldRuntime` drives.
 *
 * Pass a World from `@workflow/world-local`, `@workflow/world-postgres`, or
 * `@workflow/world-vercel` as is. The runtime needs a Workflow Spec 9 World
 * (`@workflow/world` 5.4.2 or later) that declares `capabilities.inBandFence`,
 * and it refuses others at creation with the exact upgrade to make.
 */
export interface WorldLike {
  /** The Workflow spec version the World implements; the runtime needs 9 or later. */
  readonly specVersion?: number;
  /** Declared World capabilities; the runtime needs `inBandFence: true`. */
  readonly capabilities?: {
    readonly inBandFence?: boolean;
    readonly experimental_queueHold?: boolean;
  };
  /** The World's event log, where session checkpoints commit in-band. */
  readonly events: object;
  /** The World's hooks, which map a session ID to its run. */
  readonly hooks: object;
  /** The World's runs, one per session. */
  readonly runs: object;
  /** The World's steps, where sealed history chunks live. */
  readonly steps: object;
  /** The World's streams, which carry live session lines and offloaded blobs. */
  readonly streams: object;
  /** Sends a queue message; wakes, handovers, and `ctx.sleep()` alarms use it. */
  queue(...args: never[]): Promise<unknown>;
  /** Builds the Web `Request` handler that `handleQueue` serves. */
  createQueueHandler?(...args: never[]): (request: Request) => Promise<Response>;
  /** Delivers queue messages in process, for local and Postgres Worlds. */
  registerHandler?(...args: never[]): void;
  /** Returns the per-run encryption key; its presence turns on `"auto"` encryption. */
  getEncryptionKeyForRun?(...args: never[]): Promise<Uint8Array | undefined>;
  /** When the current function invocation ends; queue wakes hand over before it. */
  getRuntimeDeadline?(): Promise<Date | undefined>;
}

/**
 * The agent a World runtime drives: a model, instructions, tools (including
 * approval-gated and durable `ctx.sleep()` tools), a harness, and subagents.
 */
export type WorldAgent = CoreAgentInput;

/**
 * What a `defineDurableTool` body can do durably: `step(id, fn)` runs `fn`
 * once and memoizes its result, `sleep(ms)` parks the session until a queue
 * alarm wakes it, `ask(question)` waits for the user's answer, and `now()`
 * reads the session clock. Each survives restarts and `maxDuration` handovers.
 */
export type WorldDurableContext = BuiltinDurableContext;

/**
 * How a World runtime encrypts what it writes to the World.
 *
 * - `"auto"` (default): encrypt, failing closed, whenever the World exposes
 *   `getEncryptionKeyForRun` (such as `@workflow/world-vercel`); write
 *   plaintext otherwise (such as `@workflow/world-local`).
 * - `"required"`: always encrypt; creation fails when no key is available.
 * - `"off"`: write plaintext; runs created encrypted still refuse to open.
 * - `{ key }`: derive a per-run AES-256-GCM key from a 32-byte key or an HKDF
 *   `CryptoKey`; `require` (default `true`) refuses plaintext runs.
 */
export type WorldEncryptionOption =
  | "auto"
  | "required"
  | "off"
  | { readonly key: Uint8Array | CryptoKey; readonly require?: boolean };

/** Points at one offloaded payload; the runtime verifies `sha256` on every read. */
export interface WorldBlobRef {
  /** The store's identifier for the blob. */
  readonly id: string;
  /** The lowercase hex SHA-256 of the stored bytes. */
  readonly sha256: string;
  /** The stored byte length. */
  readonly bytes: number;
}

/** Where an offloaded payload belongs: its session, World run, and record kind. */
export interface WorldBlobMeta {
  /** The World run that references the blob. */
  readonly runId: string;
  /** The session that owns the run. */
  readonly sessionId: string;
  /** The kind of record the payload belongs to, such as `"checkpoint"`. */
  readonly context: string;
}

/**
 * Stores payloads too large to inline in a World event (over 256 KB).
 *
 * The runtime hands `put` bytes already sealed with the run's encryption key
 * and checks the returned `sha256` and size, so a store never sees plaintext
 * of an encrypted run and a truncated or tampered blob is refused on read.
 * Back it with `@vercel/blob`, S3, or R2; the default is `worldStreamBlobs`.
 */
export interface WorldBlobStore {
  /** Stores `bytes` and returns a reference whose `sha256` and `bytes` describe them. */
  put(bytes: Uint8Array, meta: WorldBlobMeta): Promise<WorldBlobRef>;
  /** Returns the bytes `ref` names; implementations should verify `ref.sha256`. */
  get(ref: WorldBlobRef, meta: WorldBlobMeta): Promise<Uint8Array>;
  /** Deletes a blob; the runtime never calls it, so retention tooling owns deletion. */
  delete?(id: string, meta?: WorldBlobMeta): Promise<void>;
}

/** Seals and opens blob bytes for `worldStreamBlobs` when it is used on its own. */
export interface WorldBlobCipher {
  /** Encrypts bytes before they are written. */
  seal(bytes: Uint8Array): Promise<Uint8Array>;
  /** Decrypts bytes after they are read. */
  open(bytes: Uint8Array): Promise<Uint8Array>;
}

/** The session a resolver is asked about, when it already exists. */
export interface WorldSessionSummary {
  /** The session ID. */
  readonly sessionId: string;
  /** The immutable agent key the session was created under. */
  readonly agentKey?: string;
  /** The session's lease fence, which grows with every claim. */
  readonly fence: number;
  /** When the session record last changed, in epoch milliseconds. */
  readonly updatedAt: number;
}

/**
 * Resolves the agent for a session from its immutable `agentKey`, for
 * per-tenant or per-agent definitions loaded from a database.
 *
 * The runtime calls it once per `agentKey` per process, from a request or a
 * cold queue wake alike, and reuses the result for every session under that
 * key, so return the same definition for the same key.
 */
export type WorldAgentResolver = (
  sessionId: string,
  meta: { readonly agentKey?: string; readonly record?: WorldSessionSummary },
) => Promise<WorldAgent> | WorldAgent;

/** Options for `createWorldRuntime`. Pass exactly one of `agent` or `resolveAgent`. */
export interface WorldRuntimeOptions {
  /** The Workflow World that stores sessions and delivers queue wakes. */
  readonly world: WorldLike;
  /** One agent for every session. */
  readonly agent?: WorldAgent;
  /** Resolves each session's agent from its `agentKey`. */
  readonly resolveAgent?: WorldAgentResolver;
  /**
   * The `agentKey` for sessions opened without one. A session's key is fixed
   * when it is created, and any later call with a different key is refused.
   */
  readonly agentKey?: string;
  /** How sessions are encrypted at rest; defaults to `"auto"`. */
  readonly encryption?: WorldEncryptionOption;
  /** Where payloads over 256 KB go; defaults to `worldStreamBlobs(world)`. */
  readonly blobStore?: WorldBlobStore;
  /**
   * Keeps the function alive for a detached turn, such as Next.js `after()`
   * or Vercel `waitUntil`.
   */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * The function's maximum duration. A turn hands over to a queue wake before
   * it, and a foreground subagent never outlives its parent's cutoff.
   */
  readonly maxDurationMs?: number;
  /** How long before `maxDurationMs` a turn hands over; defaults to 30 seconds. */
  readonly handoverReserveMs?: number;
  /** Drives turns inside the request (default) instead of on a queue wake. */
  readonly runInRequest?: boolean;
  /** The queue namespace, `__{namespace}_wkf_workflow_`; defaults to `"eve"`. */
  readonly queueNamespace?: string;
  /**
   * Registers an in-process queue handler when the World supports one
   * (local and Postgres Worlds); defaults to `true`. Registering again, such
   * as after a hot reload, replaces the earlier handler.
   */
  readonly registerQueueHandler?: boolean;
  /** Whether turns may ask the user questions; defaults to `{ requestInput: true }`. */
  readonly capabilities?: { readonly requestInput?: boolean };
  /** Opens a live channel, such as a WebSocket hook, for the duration of each drive. */
  readonly openEventsChannel?: (runId: string) => (() => void) | undefined;
}

/** The outcome of a delivery, wake, or control on a World session. */
export interface WorldDeliverResult extends ActorDeliverResult {
  /** The turn handed over to a queue wake before the function's deadline. */
  readonly handover?: true;
}

/** Options for `WorldSessionHandle.send`. */
export interface WorldSendOptions {
  /**
   * Cancels waiting for the result. With `detached`, it only cancels waiting
   * for acceptance: once the message is durable, the turn keeps running.
   */
  readonly abortSignal?: AbortSignal;
  /**
   * Returns as soon as the message is durably accepted, while the turn runs
   * on in the background (kept alive with `waitUntil`), so an HTTP handler can
   * answer `202` or start streaming right away.
   */
  readonly detached?: boolean;
}

/** Options for reading a session's event stream. */
export interface WorldStreamOptions {
  /** Keeps following new events after the stored ones; defaults to `true`. */
  readonly follow?: boolean;
  /** The first line to read; negative values count back from the end. */
  readonly startIndex?: number;
  /** Stops reading. */
  readonly signal?: AbortSignal;
}

/** Reads a session's events, and those of the subagent sessions it opened. */
export interface WorldSessionReader {
  /** The session ID. */
  readonly id: string;
  /** Reads a subagent session by its ID or its `child.opened` event. */
  agent(target: { readonly data: { readonly sessionId: string } } | string): WorldSessionReader;
  /** Streams the session's events. */
  stream(options?: WorldStreamOptions): AsyncIterable<SessionStreamEvent>;
}

/** One durable agent session on a World. */
export interface WorldSessionHandle {
  /** The session ID. */
  readonly sessionId: string;
  /** The agent key this handle acts under. */
  readonly agentKey?: string;
  /** Sends a user message and waits for the turn, or only its acceptance with `detached`. */
  send(message: string, options?: WorldSendOptions): Promise<WorldDeliverResult>;
  /** Answers a pending approval or question, including ones relayed from subagents. */
  answer(
    interactionId: string,
    answer: { readonly optionId?: string; readonly text?: string },
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<WorldDeliverResult>;
  /** Drives the session when it is due, such as after a `ctx.sleep()`. */
  wake(options?: { readonly abortSignal?: AbortSignal }): Promise<WorldDeliverResult | undefined>;
  /** Cancels the running turn and the session's subagent tasks. */
  cancel(): Promise<WorldDeliverResult | undefined>;
  /** Clears the session's history. */
  clear(): Promise<WorldDeliverResult>;
  /** Compacts the session's history. */
  compact(options?: { readonly abortSignal?: AbortSignal }): Promise<WorldDeliverResult>;
  /** Ends the session after stopping its subagent tasks. */
  end(reason?: string): Promise<WorldDeliverResult>;
  /** Lists open approvals and questions, including relayed subagent ones. */
  pending(): Promise<readonly InteractionRow[]>;
  /** Streams the session's events. */
  stream(options?: WorldStreamOptions): AsyncIterable<SessionStreamEvent>;
  /** Reads a subagent session by its ID or its `child.opened` event. */
  agent(target: { readonly data: { readonly sessionId: string } } | string): WorldSessionReader;
  /** Lists root sessions whose alarms are due. */
  scanDueAlarms(at?: number): Promise<readonly string[]>;
  /** Returns the session's model history. */
  history(): Promise<readonly HarnessModelMessage[]>;
  /** Releases the handle; the session stays durable on the World. */
  close(): void;
}

/** Drives durable eve sessions on a Workflow World. */
export interface WorldRuntime {
  /** Opens a session, new when `sessionId` is omitted, under an optional `agentKey`. */
  session(sessionId?: string, options?: { readonly agentKey?: string }): WorldSessionHandle;
  /**
   * Serves a queue delivery as a Web `Request`, for a route such as
   * `/.well-known/workflow/v1/flow`. It honors `world.getRuntimeDeadline()`.
   */
  handleQueue(request: Request): Promise<Response>;
  /** Handles one decoded queue message from a queue consumer of your own. */
  handleQueueMessage(
    message: unknown,
    meta?: {
      readonly attempt?: number;
      readonly deliveryCount?: number;
      readonly invocationStartedAt?: number;
    },
  ): Promise<unknown>;
  /** Lists root sessions whose alarms are due, as a backstop to queue alarms. */
  scanDueAlarms(at?: number): Promise<readonly string[]>;
  /** Waits for detached turns this runtime started, then stops serving queue wakes. */
  close(): Promise<void>;
}

/** Options for `createWorldQueueRouter`. */
export interface WorldQueueRouterOptions {
  /**
   * The runtimes to route between, keyed by the `agentKey` their sessions use.
   * They must share one queue namespace. A wake with an unknown key goes to
   * the only runtime when there is one.
   */
  readonly agents: Readonly<Record<string, WorldRuntime>>;
  /** The queue prefix to serve; defaults to the runtimes' shared prefix. */
  readonly prefix?: string;
}

/** Options for `encryptedStorage`. */
export interface EncryptedStorageOptions {
  /** A 32-byte key, or an HKDF `CryptoKey` to derive per-session keys from. */
  readonly secret: Uint8Array | CryptoKey;
  /** Derive one key per session (default) or one for all keys. */
  readonly scope?: "session" | "global";
  /** The HKDF salt; change it to rotate every derived key. */
  readonly salt?: string;
}

/** A `pg`-compatible pool or client that `postgresStorage` queries. */
export interface PostgresPoolLike {
  /** Runs one parameterized SQL statement. */
  query(
    text: string,
    values?: unknown[],
  ): Promise<{
    readonly rows: readonly Record<string, unknown>[];
    readonly rowCount?: number | null;
    readonly affectedRows?: number;
  }>;
}

/**
 * Creates a runtime that drives durable eve sessions natively on a Workflow
 * World: in-request turns with queue-anchored wakes, `maxDuration` handover,
 * `ctx.sleep()` alarms, live streams, subagents, and encryption at rest.
 *
 * @experimental Exampleware for embedding eve in your own server; not the
 * default `eve deploy` host.
 */
export function createWorldRuntime(options: WorldRuntimeOptions): WorldRuntime {
  return createRuntime(options);
}

/**
 * Creates one Web `Request` handler that routes queue wakes between several
 * World runtimes by each session's `agentKey`, so they share one queue route.
 *
 * @experimental
 */
export function createWorldQueueRouter(
  options: WorldQueueRouterOptions,
): (request: Request) => Promise<Response> {
  return createRouter(options);
}

/**
 * Returns one World per data directory for the life of the process, so dev
 * servers that reload modules (Next.js, Turbopack, Vite) reuse its database
 * connections instead of leaking a new set on every reload.
 *
 * @experimental
 */
export function cachedLocalWorld<T>(dataDir: string, create: () => T): T {
  return cachedWorld(dataDir, create);
}

/**
 * Wraps a `SessionStorage` so every value is AES-256-GCM encrypted at rest,
 * bound to its key so rows cannot be swapped.
 *
 * @experimental
 */
export function encryptedStorage(
  inner: SessionStorage,
  options: EncryptedStorageOptions,
): SessionStorage {
  return encryptStorage(inner, options);
}

/**
 * Creates a `SessionStorage` on PostgreSQL with compare-and-swap versions,
 * creating its table on first use.
 *
 * @experimental
 */
export function postgresStorage(
  pool: PostgresPoolLike,
  options?: { readonly table?: string },
): SessionStorage {
  return createPostgresStorage(pool, options);
}

/**
 * The default `WorldBlobStore`: writes each blob to its own stream on the
 * session's World run and verifies its `sha256` on read. Pass `cipher` to
 * encrypt blobs when you use the store on its own.
 *
 * @experimental
 */
export function worldStreamBlobs(world: WorldLike, cipher?: WorldBlobCipher): WorldBlobStore {
  return streamBlobs(world as InternalWorld, cipher);
}

/**
 * Defines a durable tool for a World runtime agent. Its `run` body can
 * `ctx.sleep()`, `ctx.step()`, and `ctx.ask()`, and resumes where it left off
 * after a restart, a queue wake, or a `maxDuration` handover.
 *
 * @experimental
 */
export function defineDurableTool<Input = unknown>(config: {
  /** What the tool does, for the model. */
  readonly description: string;
  /** The tool's input schema, such as a Zod schema. */
  readonly inputSchema: ToolSchemaSource;
  /** The durable body; its JSON result is the tool output. */
  readonly run: (input: Input, ctx: WorldDurableContext) => Promise<JsonValue>;
}): ToolDefinition<Input, JsonValue> {
  return defineBuiltinDurableTool(config);
}
