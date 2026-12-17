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

export interface LoadedAgent {
  readonly [LOADED_AGENT]: true;
  readonly id: string;
}

export type RuntimeAgentInput = DefinedAgent<any> | LoadedAgent;

export interface ResolveAgentContext {
  readonly agentKey?: string;
}

export interface RuntimeSendOptions extends SessionSendTurnOptions {
  readonly auth?: SessionAuthContext | null;
  readonly deliveryId?: string;
  readonly principalPolicy?: "match" | "retain";
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly signal?: AbortSignal;
}

export interface RuntimeRespondOptions extends SessionRespondTurnOptions {
  readonly auth?: SessionAuthContext | null;
  readonly deliveryId?: string;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly signal?: AbortSignal;
}

export interface RuntimeCancelOptions extends SessionCancelOptions {
  readonly waitUntil?: (promise: Promise<unknown>) => void;
  readonly signal?: AbortSignal;
}

export interface RuntimeWakeOptions {
  readonly signal?: AbortSignal;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export interface RuntimeSessionSnapshot {
  readonly session: ClientSessionState;
  readonly events: readonly SessionStreamEvent[];
  readonly view: SessionView;
  readonly pending: readonly Interaction[];
}

export interface RuntimeSessionHandle extends SessionHandle, SubagentReadable {
  send(message: MessageContent, options?: RuntimeSendOptions): Promise<Delivery>;
  respond(answers: readonly Answer[], options?: RuntimeRespondOptions): Promise<Delivery>;
  cancel(options?: RuntimeCancelOptions): Promise<Delivery>;
  clear(options?: RuntimeWakeOptions): Promise<Delivery>;
  compact(options?: RuntimeWakeOptions): Promise<Delivery>;
  end(options?: RuntimeWakeOptions): Promise<Delivery>;
  stream(options?: SessionStreamOptions): AsyncIterable<SessionStreamEvent>;
  agent(target: { readonly data: { readonly sessionId: string } } | string): ChildSessionReader;
  snapshot(options?: { readonly signal?: AbortSignal }): Promise<RuntimeSessionSnapshot>;
  wake(options?: RuntimeWakeOptions): Promise<void>;
}

export interface SessionStrategy {
  readonly [SESSION_STRATEGY]: true;
  readonly kind: string;
}

export type RuntimeOutputSchema<TOutput = unknown> =
  | StandardJSONSchemaV1<unknown, TOutput>
  | JsonObject;

export interface RuntimeRunOptions<TOutput = unknown> {
  readonly id?: string;
  readonly auth?: SessionAuthContext | null;
  readonly agentKey?: string;
  readonly deliveryId?: string;
  readonly outputSchema?: RuntimeOutputSchema<TOutput>;
  readonly signal?: AbortSignal;
  readonly endAfter?: boolean;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export type RuntimeRunResult<TOutput = unknown> = {
  readonly sessionId: string;
  readonly deliveryId: string;
  readonly text: string | undefined;
  readonly data: TOutput | undefined;
  readonly interactions: readonly Interaction[];
} & (
  | {
      readonly status: Exclude<RequestStatus, "failed">;
      readonly error?: never;
    }
  | {
      readonly status: "failed";
      readonly error: ErrorInfo;
    }
);

export interface EveRuntime {
  session(sessionId: string): RuntimeSessionHandle;
  run<TOutput = unknown>(
    input: MessageContent,
    options?: RuntimeRunOptions<TOutput>,
  ): Promise<RuntimeRunResult<TOutput>>;
  wakeDueSessions(): Promise<readonly string[]>;
  close(): Promise<void>;
}

export interface EncryptionConfig {
  readonly key?: Uint8Array | CryptoKey;
  readonly getKey?: (id: string) => Promise<Uint8Array | undefined>;
  readonly required?: boolean;
}

export interface IndexedDbStrategyOptions {
  readonly databaseName?: string;
  readonly encryption?: EncryptionConfig;
  readonly leaseMs?: number;
}

export type RuntimeChannelInput = Channel<any, any, any> | ChannelDefinition<any, any, any, any>;

export type RuntimeOptions = {
  readonly sessions?: SessionStrategy;
  readonly capabilities?: SessionCapabilities;
  readonly callbackBaseUrl?: string;
  readonly channels?: Readonly<Record<string, RuntimeChannelInput>>;
  readonly maxOriginHops?: number;
  readonly resolveModel?: (
    modelId: string,
  ) => EveLanguageModel | string | Promise<EveLanguageModel | string>;
} & (
  | {
      readonly agent: RuntimeAgentInput;
      readonly resolveAgent?: never;
    }
  | {
      readonly agent?: never;
      readonly resolveAgent: (
        sessionId: string,
        context: ResolveAgentContext,
      ) => Promise<RuntimeAgentInput> | RuntimeAgentInput;
    }
);
