import type { StandardJSONSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import type { ClientSessionState } from "#client/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import type { Interaction } from "#protocol/session-projection/ui-selectors.js";
import type { Channel, ChannelDefinition } from "#definitions/authoring/channel.js";
import type { EveLanguageModel } from "#shared/agent-definition.js";
import type { Delivery, DeliveryResult } from "#shared/delivery.js";
import type { Answer } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type {
  ChildSessionReader,
  SessionCancelOptions,
  SessionHandle,
  SessionRespondTurnOptions,
  SessionSendTurnOptions,
  SessionStreamOptions,
  SubagentReadable,
} from "#shared/session.js";
import type { SessionAuthContext, SessionCapabilities } from "#shared/session-types.js";
import type { RuntimeAgentDefinition } from "./blueprint.js";
import type { LOADED_AGENT, SESSION_STRATEGY } from "./internal.js";

/** Opaque handle returned by `loadAgent()` for passing a filesystem agent into `createAgent()`. */
export interface LoadedAgent {
  readonly [LOADED_AGENT]: true;
  /** Stable identifier derived from the loaded agent directory. */
  readonly id: string;
}

/** An inline agent configuration or a filesystem agent loaded with `loadAgent()`. */
export type RuntimeAgentInput = RuntimeAgentDefinition | LoadedAgent;

/** Resolves a configuration or loaded agent by root session ID. Workers may cache the result or resolve it again after a restart. */
export type AgentResolver = (sessionId: string) => RuntimeAgentInput | Promise<RuntimeAgentInput>;

/** Options accepted by {@link RuntimeSessionHandle.send}. */
export interface RuntimeSendOptions extends SessionSendTurnOptions {
  /** Optional caller identity bound to this turn (for user-scoped connections and memory). */
  readonly auth?: SessionAuthContext | null;
  /** Optional ephemeral client context notes attached to this turn. */
  readonly clientContext?: readonly string[];
  /** Optional caller-chosen idempotency key for this delivery. */
  readonly deliveryId?: string;
  /** Controls cross-principal steering when another user sends during an active turn (`"match"` queues by default; `"retain"` steers while keeping caller identity). */
  readonly principalPolicy?: "match" | "retain";
  /** Registers background turn execution with the host platform (for example Next.js `after()`). */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Aborts awaiting acceptance of this command. */
  readonly signal?: AbortSignal;
}

/** Options accepted by {@link RuntimeSessionHandle.respond}. */
export interface RuntimeRespondOptions extends SessionRespondTurnOptions {
  /** Optional caller identity bound to this response turn. */
  readonly auth?: SessionAuthContext | null;
  /** Optional caller-chosen idempotency key for this response delivery. */
  readonly deliveryId?: string;
  /** Registers background turn execution with the host platform (for example Next.js `after()`). */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Aborts awaiting acceptance of this response. */
  readonly signal?: AbortSignal;
}

/** Options accepted by {@link RuntimeSessionHandle.cancel}. */
export interface RuntimeCancelOptions extends SessionCancelOptions {
  /** Registers background cancellation work with the host platform. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  /** Aborts awaiting acceptance of the cancellation request. */
  readonly signal?: AbortSignal;
}

/** Options accepted by {@link EveRuntime.wake} and {@link RuntimeSessionHandle.wake}. */
export interface RuntimeWakeOptions {
  /** Aborts waiting on this wake call. */
  readonly signal?: AbortSignal;
  /** Registers background wake execution with the host platform. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** Point-in-time snapshot of a durable session suitable for SSR hydration into `useEveAgent()`. */
export interface RuntimeSessionSnapshot {
  /** Cursor matching {@link events}, assignable directly to `useEveAgent({ initialSession })`. */
  readonly session: ClientSessionState;
  /** Ordered event prefix from line `0` through the durable tail, assignable to `initialEvents`. */
  readonly events: readonly SessionStreamEvent[];
  /** Folded session projection matching {@link events}. */
  readonly view: SessionView;
  /** Currently open human-in-the-loop interactions (approvals, questions, sign-ins). */
  readonly pending: readonly Interaction[];
}

/** Durable session handle returned by {@link EveRuntime.session}. */
export interface RuntimeSessionHandle extends SessionHandle, SubagentReadable {
  /** Sends a user message to this session and returns a tracked {@link Delivery}. */
  send(message: MessageContent, options?: RuntimeSendOptions): Promise<Delivery>;
  /** Submits one or more answers to open interactions and returns a tracked {@link Delivery}. */
  respond(answers: readonly Answer[], options?: RuntimeRespondOptions): Promise<Delivery>;
  /** Cancels the active turn and background subagents. A stale `turnId` or `null` leaves the session alone. */
  cancel(options?: RuntimeCancelOptions): Promise<Delivery>;
  /** Clears conversation history after cancelling any active work. */
  clear(options?: RuntimeWakeOptions): Promise<Delivery>;
  /** Compacts conversation history without sending a new user message. */
  compact(options?: RuntimeWakeOptions): Promise<Delivery>;
  /** Permanently ends this session. */
  end(options?: RuntimeWakeOptions): Promise<Delivery>;
  /** Streams durable and live session events. */
  stream(options?: SessionStreamOptions): AsyncIterable<SessionStreamEvent>;
  /** Returns a read-only handle for a child subagent session. */
  agent(target: { readonly data: { readonly sessionId: string } } | string): ChildSessionReader;
  /** Reads a cursor-consistent snapshot of this session for SSR hydration or inspection. */
  snapshot(options?: { readonly signal?: AbortSignal }): Promise<RuntimeSessionSnapshot>;
  /** Resumes any due timer or pending runnable work on this session. */
  wake(options?: RuntimeWakeOptions): Promise<void>;
}

/** Opaque persistence and execution strategy passed to `createAgent(config, { storage })`. */
export interface SessionStrategy {
  readonly [SESSION_STRATEGY]: true;
  /** Diagnostic strategy label (for example `"memory"`, `"storage"`, `"indexeddb"`, `"vercel"`). */
  readonly kind: string;
}

/** Standard Schema with JSON Schema conversion (for example Zod 4, Valibot, or ArkType) or a plain JSON Schema object. */
export type RuntimeOutputSchema<TOutput = unknown> =
  | StandardJSONSchemaV1<unknown, TOutput>
  | JsonObject;

/** Options accepted by {@link EveRuntime.run}. */
export interface RuntimeRunOptions<TOutput = unknown> {
  /** Durable session ID for this run. Defaults to an auto-generated `run_<uuid>` identifier. */
  readonly sessionId?: string;
  /** Optional caller identity bound to this run (for user-scoped connections and memory). */
  readonly auth?: SessionAuthContext | null;
  /** Caller-chosen idempotency key for this run's delivery; replaying `{ sessionId, deliveryId }` returns the prior result without re-running model or tool calls. */
  readonly deliveryId?: string;
  /** Optional structured output schema (Standard Schema or plain JSON Schema object). */
  readonly outputSchema?: RuntimeOutputSchema<TOutput>;
  /** Aborts waiting for this run to settle. */
  readonly signal?: AbortSignal;
  /** Registers background turn execution with the host platform (for example Next.js `after()`). */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** Embedded eve agent returned by `createAgent()`. */
export interface EveRuntime {
  /** Attaches a handle to a session ID without performing I/O. */
  session(sessionId: string): RuntimeSessionHandle;
  /**
   * Executes a durable headless run on the underlying actor engine, optionally enforcing a
   * structured `outputSchema` and idempotent `{ sessionId, deliveryId }` replay.
   */
  run<TOutput = unknown>(
    input: MessageContent,
    options?: RuntimeRunOptions<TOutput>,
  ): Promise<DeliveryResult<TOutput>>;
  /** Scans for sessions with due alarms or queued work and wakes them, returning woken session IDs. */
  wakeDueSessions(): Promise<readonly string[]>;
  /** Waits for tracked background work to finish and releases underlying storage resources. */
  close(): Promise<void>;
}

/** Static encryption key configuration for KV-backed storage (`kv()`, `indexedDb()`). */
export interface KvEncryptionConfig {
  /** 32-byte raw AES/HKDF key material or pre-imported HKDF `CryptoKey`. */
  readonly key: Uint8Array | CryptoKey;
}

/** Options accepted by `indexedDb()`. */
export interface IndexedDbStrategyOptions {
  /** Custom IndexedDB database name. Defaults to `"eve-sessions"`. */
  readonly databaseName?: string;
  /** Optional encryption wrapper for stored records. */
  readonly encryption?: KvEncryptionConfig;
  /** Lease duration in milliseconds for cross-tab execution fences. Defaults to `30_000` when Web Locks (`navigator.locks`) are available, or `5_000` otherwise. */
  readonly leaseMs?: number;
}

/** A channel definition or a channel created with `defineChannel()` or a built-in factory. */
export type RuntimeChannelInput = Channel<any, any, any> | ChannelDefinition<any, any, any, any>;

/** Options accepted by `createAgent()`. */
export interface AgentOptions {
  /** Persistence and execution strategy. Defaults to `memory()`. */
  readonly storage?: SessionStrategy;
  /** Capabilities exposed to sessions created by this agent. Defaults to `{ requestInput: true }`. */
  readonly capabilities?: SessionCapabilities;
  /**
   * Public base URL used to mint OAuth sign-in callback URLs for interactive connections
   * (for example `"https://app.example.com/api/agent"`). When omitted, `createFetchHandler()`
   * derives it automatically from incoming requests or falls back to `EVE_CALLBACK_BASE_URL`.
   */
  readonly callbackBaseUrl?: string;
  /** Server channels by name. Register the same names on HTTP and queue workers. */
  readonly channels?: Readonly<Record<string, RuntimeChannelInput>>;
  /**
   * Optional model resolver turning string model IDs into executable {@link EveLanguageModel}
   * instances (for example routing browser requests through a server gateway proxy). Applies to
   * the root agent, subagents, and compaction.
   */
  readonly resolveModel?: (
    modelId: string,
  ) => EveLanguageModel | string | Promise<EveLanguageModel | string>;
}
