import type { StandardJSONSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import type { ClientSessionState } from "#client/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import type { RequestStatus } from "#protocol/session-projection/request-status.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { Interaction } from "#protocol/session-projection/ui-selectors.js";
import type { DefinedAgent } from "#definitions/authoring/agent.js";
import type { Channel, ChannelDefinition } from "#definitions/authoring/channel.js";
import type { EveLanguageModel } from "#shared/agent-definition.js";
import type { Delivery } from "#shared/delivery.js";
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
import type { LOADED_AGENT, SESSION_STRATEGY } from "./internal.js";

/** Opaque handle returned by `loadAgent()` for passing a filesystem agent into `createRuntime()`. */
export interface LoadedAgent {
  readonly [LOADED_AGENT]: true;
  /** Stable identifier derived from the loaded agent directory. */
  readonly id: string;
}

/** An inline agent created with `defineAgent()` or a filesystem agent loaded with `loadAgent()`. */
export type RuntimeAgentInput = DefinedAgent<any> | LoadedAgent;

/** Context supplied when `resolveAgent()` resolves an agent for a session. */
export interface ResolveAgentContext {
  /** Optional key stored on the session when routing between multiple agents. */
  readonly agentKey?: string;
}

/** Options accepted by {@link RuntimeSessionHandle.send}. */
export interface RuntimeSendOptions extends SessionSendTurnOptions {
  /** Optional caller identity bound to this turn (for user-scoped connections and memory). */
  readonly auth?: SessionAuthContext | null;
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
  /** Cancels any active turn and background subagents on this session. */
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

/** Opaque persistence and execution strategy passed to `createRuntime({ sessions })`. */
export interface SessionStrategy {
  readonly [SESSION_STRATEGY]: true;
  /** Diagnostic strategy label (for example `"memory"`, `"sqlite"`, `"postgres"`, `"supabase"`, `"upstash"`, `"vercel"`, `"indexeddb"`). */
  readonly kind: string;
}

/** Standard Schema with JSON Schema conversion (for example Zod 4, Valibot, or ArkType) or a plain JSON Schema object. */
export type RuntimeOutputSchema<TOutput = unknown> =
  | StandardJSONSchemaV1<unknown, TOutput>
  | JsonObject;

/** Options accepted by {@link EveRuntime.run}. */
export interface RuntimeRunOptions<TOutput = unknown> {
  /** Durable session ID for this run. Defaults to an auto-generated `run_<uuid>` identifier. */
  readonly id?: string;
  /** Optional caller identity bound to this run (for user-scoped connections and memory). */
  readonly auth?: SessionAuthContext | null;
  /** Optional agent routing key forwarded to `resolveAgent(sessionId, { agentKey })`. */
  readonly agentKey?: string;
  /** Caller-chosen idempotency key for this run's delivery; replaying `{ id, deliveryId }` returns the prior result without re-running model or tool calls. */
  readonly deliveryId?: string;
  /** Optional structured output schema (Standard Schema or plain JSON Schema object). */
  readonly outputSchema?: RuntimeOutputSchema<TOutput>;
  /** Aborts waiting for this run to settle. */
  readonly signal?: AbortSignal;
  /** Permanently end the session after the run settles cleanly (ignored while awaiting human input). */
  readonly endAfter?: boolean;
  /** Registers background turn execution with the host platform (for example Next.js `after()`). */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** Settled result returned by {@link EveRuntime.run}. */
export type RuntimeRunResult<TOutput = unknown> = {
  /** Durable session ID used for this run. */
  readonly sessionId: string;
  /** Delivery ID recorded for this run. */
  readonly deliveryId: string;
  /** Assistant reply text produced by the run, when available. */
  readonly text: string | undefined;
  /** Structured output matching `outputSchema`, when requested and produced. */
  readonly data: TOutput | undefined;
  /** Open human-in-the-loop interactions if the run paused awaiting input. */
  readonly interactions: readonly Interaction[];
} & (
  | {
      /** Settlement status of the run (`"completed"`, `"awaiting-input"`, `"cancelled"`, etc.). */
      readonly status: Exclude<RequestStatus, "failed">;
      readonly error?: never;
    }
  | {
      /** Settlement status when the run failed. */
      readonly status: "failed";
      /** Structured error details describing why the run failed. */
      readonly error: ErrorInfo;
    }
);

/** Embedded eve runtime returned by `createRuntime()`. */
export interface EveRuntime {
  /** Attaches a handle to a session ID without performing I/O. */
  session(sessionId: string): RuntimeSessionHandle;
  /**
   * Executes a durable headless run on the underlying actor engine, optionally enforcing a
   * structured `outputSchema`, idempotent `{ id, deliveryId }` replay, and `endAfter` cleanup.
   */
  run<TOutput = unknown>(
    input: MessageContent,
    options?: RuntimeRunOptions<TOutput>,
  ): Promise<RuntimeRunResult<TOutput>>;
  /** Scans for sessions with due alarms or queued work and wakes them, returning woken session IDs. */
  wakeDueSessions(): Promise<readonly string[]>;
  /** Waits for tracked background work to finish and releases underlying storage resources. */
  close(): Promise<void>;
}

/** Static encryption key or per-session key lookup for durable storage strategies. */
export interface EncryptionConfig {
  /** 32-byte raw AES/HKDF key material or pre-imported HKDF `CryptoKey`. */
  readonly key?: Uint8Array | CryptoKey;
  /** Asynchronous per-run or per-session 32-byte key resolver. */
  readonly getKey?: (id: string) => Promise<Uint8Array | undefined>;
  /** Refuse reading or writing plaintext when no key is returned. Defaults to `true` when configured. */
  readonly required?: boolean;
}

/** Options accepted by `indexedDb()`. */
export interface IndexedDbStrategyOptions {
  /** Custom IndexedDB database name. Defaults to `"eve-sessions"`. */
  readonly databaseName?: string;
  /** Optional encryption wrapper for stored records. */
  readonly encryption?: EncryptionConfig;
  /** Lease duration in milliseconds for cross-tab execution fences. Defaults to `5_000`. */
  readonly leaseMs?: number;
}

/** A channel definition or a channel created with `defineChannel()` or a built-in factory. */
export type RuntimeChannelInput = Channel<any, any, any> | ChannelDefinition<any, any, any, any>;

/** Options accepted by `createRuntime()`. */
export type RuntimeOptions = {
  /** Persistence and execution strategy. Defaults to `memory()`. */
  readonly sessions?: SessionStrategy;
  /** Capabilities exposed to sessions created by this runtime. Defaults to `{ requestInput: true }`. */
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
} & (
  | {
      /** Single agent definition served for every session. */
      readonly agent: RuntimeAgentInput;
      readonly resolveAgent?: never;
    }
  | {
      readonly agent?: never;
      /** Resolves the agent definition dynamically per session. */
      readonly resolveAgent: (
        sessionId: string,
        context: ResolveAgentContext,
      ) => Promise<RuntimeAgentInput> | RuntimeAgentInput;
    }
);
