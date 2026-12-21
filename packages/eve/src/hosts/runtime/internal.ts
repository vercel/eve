import type { PrincipalPolicy, SessionAuthContext, TurnMode } from "#channel/types.js";
import type { HostPorts } from "#context/core-host.js";
import type { CoreAgentInput } from "#embed/core-agent.js";
import type { AuthorizationCallbackInput, KernelConfig } from "#harness/types.js";
import type { ActorChannelHost } from "#hosts/fenced/actor-channel.js";
import type {
  ChannelBindingRecord,
  ChannelDeliveryMeta,
  SessionRecord,
} from "#hosts/fenced/session-record.js";
import type { SessionHistoryMessage } from "#channel/send-input.js";
import type { Principal, StoredLine } from "#protocol/session-events/envelope.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import type { Delivery } from "#shared/delivery.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionCapabilities } from "#shared/session-types.js";
import type { SessionStreamOptions } from "#shared/session.js";
import type { UploadPolicy } from "#shared/upload-policy.js";
import type { RuntimeBlobBackend } from "./attachments.js";
import type { InlineScheduleEntry, RuntimeAgentDefinition } from "./blueprint.js";
import type { RuntimeChannelRegistry } from "./channel-dispatch.js";
import type {
  AgentOptions,
  AgentResolver,
  EveRuntime,
  LoadedAgent,
  RuntimeAgentInput,
  RuntimeSessionHandle,
  SessionStrategy,
} from "./types.js";

export interface RuntimeStepDeliveryInput {
  readonly answers?: Parameters<RuntimeSessionHandle["respond"]>[0];
  readonly auth?: SessionAuthContext | null;
  readonly channelMeta?: ChannelDeliveryMeta;
  readonly clientContext?: readonly string[];
  readonly context?: readonly string[];
  readonly deliveryId?: string;
  readonly deliveryPrincipal?: Principal;
  readonly deliverySource?: DeliverySource;
  readonly history?: readonly SessionHistoryMessage[];
  readonly inputText?: string;
  readonly message?: MessageContent;
  readonly metadata?: JsonObject;
  readonly outputSchema?: JsonObject;
  readonly preserveAuthAttributes?: readonly string[];
  readonly principalPolicy?: PrincipalPolicy;
  readonly reply?: boolean;
  readonly signal?: AbortSignal;
  readonly turnPolicy?: TurnMode;
  readonly typedAnswers?: boolean;
  readonly uploadPolicy?: UploadPolicy;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export const LOADED_AGENT: unique symbol = Symbol.for("eve.runtime.loaded-agent");
export const SESSION_STRATEGY: unique symbol = Symbol.for("eve.runtime.session-strategy");

export interface LoadedAgentInternals {
  readonly appRoot?: string;
  readonly compiledTaskSubagents?: boolean;
  readonly config?: RuntimeAgentDefinition;
  readonly createChannelRuntime?: () => import("#channel/types.js").Runtime;
  readonly id: string;
  readonly name?: string;
  readonly resolveModel?: KernelConfig["resolveModel"];
  readonly sessionAgent?: () => import("#execution/session/session-agent.js").SessionAgent;
  readonly toCoreAgent?: (lifecycle?: unknown) => Promise<CoreAgentInput> | CoreAgentInput;
}

export interface StrategyInit {
  readonly agent?: RuntimeAgentInput;
  readonly resolveAgent?: AgentResolver;
  readonly capabilities: SessionCapabilities;
  readonly channelHost?: ActorChannelHost;
  readonly channels?: RuntimeChannelRegistry;
  readonly now: () => number;
  readonly hostPorts?: HostPorts;
  readonly resolveModel?: AgentOptions["resolveModel"];
  readonly schedules?: Readonly<Record<string, InlineScheduleEntry>>;
  readonly toCoreAgent?: (
    agent: RuntimeAgentInput,
    name?: string,
  ) => CoreAgentInput | Promise<CoreAgentInput>;
}

export interface RuntimeLineStreamOptions {
  readonly follow?: boolean;
  readonly startIndex?: number;
  readonly signal?: AbortSignal;
}

export interface RuntimeBackend {
  readonly blobs?: RuntimeBlobBackend;
  readonly channels?: RuntimeChannelRegistry;
  readonly schedules?: Readonly<Record<string, InlineScheduleEntry>>;
  session(sessionId: string): RuntimeSessionHandle;
  wakeDueSessions(): Promise<readonly string[]>;
  close(): Promise<void>;
  streamLines(
    sessionId: string,
    options?: RuntimeLineStreamOptions,
  ): AsyncIterable<{ readonly line: StoredLine; readonly seq: number }>;
  handleQueueRequest?(request: Request): Promise<Response>;
  handleAuthorizationCallback?(
    request: Request,
    params: { readonly attemptId: string; readonly name: string; readonly token: string },
    ctx?: { readonly waitUntil?: (promise: Promise<unknown>) => void },
  ): Promise<Response>;
  deliverAuthorizationCallback?(
    sessionId: string,
    callback: AuthorizationCallbackInput,
    options?: { readonly waitUntil?: (promise: Promise<unknown>) => void },
  ): Promise<void>;
  emitData?(sessionId: string, bytes: Uint8Array): Promise<boolean>;
  deliverStepInput(sessionId: string, input: RuntimeStepDeliveryInput): Promise<Delivery>;
  runControl?(
    sessionId: string,
    control:
      | import("#execution/core/core-step.js").CoreControl
      | {
          readonly deliveryId?: string;
          readonly kind: "cancel";
          readonly principal?: Principal;
          readonly turnId?: string | null;
        },
  ): Promise<void>;
  readRecord(
    sessionId: string,
  ): Promise<
    | Pick<
        SessionRecord,
        | "auth"
        | "channel"
        | "deliveredIds"
        | "linesClosed"
        | "nextLineSeq"
        | "ownerId"
        | "pendingInputs"
        | "sessionId"
        | "userState"
      >
    | undefined
  >;
  seedHistory(
    sessionId: string,
    history: readonly SessionHistoryMessage[],
    channel?: ChannelBindingRecord,
    serializedContext?: Readonly<Record<string, unknown>>,
  ): Promise<boolean>;
  hasPendingSignIn?(sessionId: string, connectionName: string, attemptId: string): Promise<boolean>;
  invalidateAgents?(): void;
  setCallbackBaseUrl?(baseUrl: string, sessionId?: string): void;
  setContinuationAliasListener?(
    listener: (sessionId: string, tokens: readonly string[]) => void,
  ): void;
  whenIdle?(): Promise<void>;
  info(): Promise<{ readonly agentId: string; readonly agentName?: string }>;
  patchSerializedContext?(
    sessionId: string,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<void>;
  prewarm(sessionId: string): Promise<{ readonly sessionId: string }>;
  readStream?(
    sessionId: string,
    options?: SessionStreamOptions,
  ): AsyncIterable<import("#protocol/session-event.js").SessionStreamEvent>;
}

export interface InternalSessionStrategy {
  readonly kind: string;
  createBackend(init: StrategyInit): RuntimeBackend;
}

const loadedAgents = eveGlobal(
  "eve.runtime.loaded-agents",
  () => new WeakMap<LoadedAgent, LoadedAgentInternals>(),
);
const strategies = eveGlobal(
  "eve.runtime.strategies",
  () => new WeakMap<SessionStrategy, InternalSessionStrategy>(),
);
const runtimeBackends = eveGlobal(
  "eve.runtime.backends",
  () => new WeakMap<EveRuntime, RuntimeBackend>(),
);

export function registerLoadedAgent(internals: LoadedAgentInternals): LoadedAgent {
  const handle: LoadedAgent = {
    [LOADED_AGENT]: true,
    id: internals.id,
  };
  loadedAgents.set(handle, internals);
  return handle;
}

export function unwrapAgent(
  value: RuntimeAgentInput,
): RuntimeAgentDefinition | LoadedAgentInternals {
  if (typeof value === "object" && value !== null) {
    if ("model" in value) return value;
    const loaded = loadedAgents.get(value);
    if (loaded !== undefined) return loaded;
  }
  throw new Error(
    'Expected an inline agent configuration with a "model" field or a loaded agent from loadAgent(dir).',
  );
}

export function registerSessionStrategy(impl: InternalSessionStrategy): SessionStrategy {
  const handle: SessionStrategy = {
    [SESSION_STRATEGY]: true,
    kind: impl.kind,
  };
  strategies.set(handle, impl);
  return handle;
}

export function getSessionStrategyInternals(strategy: SessionStrategy): InternalSessionStrategy {
  const impl = strategies.get(strategy);
  if (impl === undefined) {
    throw new Error(
      "Invalid storage strategy passed to createAgent(). Pass memory(), indexedDb(), kv(), or vercel().",
    );
  }
  return impl;
}

export function registerRuntimeBackend(runtime: EveRuntime, backend: RuntimeBackend): void {
  runtimeBackends.set(runtime, backend);
}

export function getRuntimeBackend(runtime: EveRuntime): RuntimeBackend {
  const backend = runtimeBackends.get(runtime);
  if (backend === undefined) {
    throw new Error("Expected an agent instance created by createAgent().");
  }
  return backend;
}

const compiledTaskAgentInputs = new WeakSet<CoreAgentInput>();

export function markCompiledTaskSubagentAgent(input: CoreAgentInput): void {
  compiledTaskAgentInputs.add(input);
}

export function isCompiledTaskSubagentAgent(input: CoreAgentInput): boolean {
  return compiledTaskAgentInputs.has(input);
}
