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
import type { StoredLine } from "#protocol/session-events/envelope.js";
import type { Delivery } from "#shared/delivery.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionCapabilities } from "#shared/session-types.js";
import type { SessionStreamOptions } from "#shared/session.js";
import type { UploadPolicy } from "#shared/upload-policy.js";
import type { RuntimeBlobBackend } from "./attachments.js";
import type { RuntimeAgentDefinition } from "./blueprint.js";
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
  readonly context?: readonly string[];
  readonly deliveryId?: string;
  readonly history?: readonly SessionHistoryMessage[];
  readonly inputText?: string;
  readonly message?: MessageContent;
  readonly metadata?: JsonObject;
  readonly outputSchema?: JsonObject;
  readonly preserveAuthAttributes?: readonly string[];
  readonly principalPolicy?: PrincipalPolicy;
  readonly reply?: true;
  readonly signal?: AbortSignal;
  readonly toolStubs?: import("#tool-stubs/types.js").StubScope;
  readonly turnPolicy?: TurnMode;
  readonly typedAnswers?: false;
  readonly uploadPolicy?: UploadPolicy;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export const LOADED_AGENT: unique symbol = Symbol.for("eve.runtime.loaded-agent");
export const SESSION_STRATEGY: unique symbol = Symbol.for("eve.runtime.session-strategy");

export interface LoadedAgentInternals {
  readonly appRoot?: string;
  readonly config: RuntimeAgentDefinition;
  readonly id: string;
  readonly name?: string;
  readonly resolveModel: KernelConfig["resolveModel"];
}

export interface StrategyInit {
  readonly agent?: RuntimeAgentInput;
  readonly resolveAgent?: AgentResolver;
  readonly capabilities: SessionCapabilities;
  readonly channelHost?: ActorChannelHost;
  readonly channels?: RuntimeChannelRegistry;
  readonly continuations?: readonly import("#execution/core/continuation-driver.js").ContinuationDriver[];
  readonly now: () => number;
  readonly hostPorts?: HostPorts;
  readonly resolveModel?: AgentOptions["resolveModel"];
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
  deliverContinuationWake?(
    sessionId: string,
    wake: import("#kernel/continuation.js").ContinuationWakePayload,
  ): Promise<void>;
  emitData?(
    sessionId: string,
    data: import("#protocol/session-events/families/data.js").DataEmittedData,
  ): Promise<boolean>;
  endSession?(
    sessionId: string,
    options?: {
      readonly deliveryId?: string;
      readonly reason?: string;
      readonly waitUntil?: (promise: Promise<unknown>) => void;
    },
  ): Promise<Delivery>;
  deliverStepInput(sessionId: string, input: RuntimeStepDeliveryInput): Promise<Delivery>;
  readRecord(
    sessionId: string,
  ): Promise<
    | Pick<
        SessionRecord,
        | "auth"
        | "channel"
        | "deliveredIds"
        | "hasRunnableWork"
        | "leaseExpiresAt"
        | "linesClosed"
        | "nextLineSeq"
        | "ownerId"
        | "pendingInputs"
        | "sessionId"
        | "state"
        | "userState"
        | "wakeAt"
      >
    | undefined
  >;
  seedHistory(
    sessionId: string,
    history: readonly SessionHistoryMessage[],
    channel?: ChannelBindingRecord,
    toolStubs?: import("#tool-stubs/types.js").StubScope,
  ): Promise<boolean>;
  patchChannelState?(
    sessionId: string,
    patch: {
      readonly channelKey: string;
      readonly continuationToken?: string;
      readonly statePatch?: import("#shared/json.js").JsonObject;
      readonly userStatePatch?: import("#shared/json.js").JsonObject;
    },
  ): Promise<void>;
  hasPendingSignIn?(sessionId: string, connectionName: string, attemptId: string): Promise<boolean>;
  setCallbackBaseUrl?(baseUrl: string, sessionId?: string): void;
  info(): Promise<{ readonly agentId: string; readonly agentName?: string }>;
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
