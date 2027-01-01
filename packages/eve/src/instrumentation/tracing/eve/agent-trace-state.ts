import type { SpanContext } from "@opentelemetry/api";
import type { ContextReader } from "#context/key.js";

import type {
  InstrumentationParentLineage,
  InstrumentationPrincipalSummary,
} from "#instrumentation/lifecycle.js";
import type { ChannelAudience } from "#shared/channel-audience.js";
import type { InstrumentationDecision } from "#shared/trace-policy.js";
import type { TraceSnapshot } from "@vercel/agent-runs";

export interface AgentSessionTraceState {
  readonly traceSessionId: string;
  readonly channelAudience?: ChannelAudience;
  readonly agentName?: string;
  readonly channelKind?: string;
  readonly channelType?: string;
  readonly context: SpanContext;
  readonly decision?: InstrumentationDecision;
  readonly parentLineage?: InstrumentationParentLineage;
  readonly rootSessionId: string;
  readonly scheduleId?: string;
  readonly title?: string;
}

export interface AgentTurnTraceState {
  readonly agentName?: string;
  readonly traceSessionId: string;
  readonly caller?: SpanContext;
  readonly channelDelivery?: AgentTurnChannelDeliveryTraceState;
  readonly consumedDeliveryId?: string | null;
  readonly context: SpanContext;
  readonly currentPrincipal?: InstrumentationPrincipalSummary;
  readonly initiatorPrincipal?: InstrumentationPrincipalSummary;
  readonly parentLineage?: InstrumentationParentLineage;
  readonly rootSessionId: string;
  readonly sequence: number;
  readonly startTimeMs: number;
  readonly steps?: number;
  readonly subagentName?: string;
  readonly toolCalls?: number;
}

export interface AgentTurnChannelDeliveryTraceState {
  readonly channelKind: string;
  readonly channelName: string;
  readonly deliveryId: string;
  readonly inputAttribute?: string;
  readonly requestId?: string;
  readonly requestTraceContext?: SpanContext;
}

export interface AgentActionTraceState {
  readonly attemptId?: string;
  readonly attemptIndex: number;
  readonly callId: string;
  readonly channelAudience?: ChannelAudience;
  readonly context: SpanContext;
  readonly ownerCallId?: string;
  readonly rootSessionId?: string;
  readonly sessionId: string;
  readonly stepIndex: number;
  readonly toolEndTimeMs?: number;
  readonly traceSessionId?: string;
  readonly turnId: string;
}

export interface AgentTraceStateStore {
  forContext?(context: ContextReader | undefined): AgentTraceStateStore;
  get<K extends keyof AgentTraceValues>(
    kind: K,
    key: string,
  ): AgentTraceValues[K] | undefined | PromiseLike<AgentTraceValues[K] | undefined>;
  set<K extends keyof AgentTraceValues>(
    kind: K,
    key: string,
    value: AgentTraceValues[K],
  ): void | PromiseLike<void>;
  delete(kind: keyof AgentTraceValues, key: string): void | PromiseLike<void>;
  update<K extends keyof AgentTraceValues>(
    kind: K,
    key: string,
    update: (value: AgentTraceValues[K]) => AgentTraceValues[K],
  ): void | PromiseLike<void>;
  entries<K extends keyof AgentTraceValues>(
    kind: K,
  ):
    | readonly [string, AgentTraceValues[K]][]
    | PromiseLike<readonly [string, AgentTraceValues[K]][]>;
}

export function bindTraceStateStore(
  store: AgentTraceStateStore,
  context: ContextReader | undefined,
): AgentTraceStateStore {
  return context === undefined || store.forContext === undefined
    ? store
    : store.forContext(context);
}
export interface AgentTraceValues {
  session: AgentSessionTraceState;
  turn: AgentTurnTraceState;
  action: AgentActionTraceState;
  anchor: AgentActionTraceState;
  checkpoint: TraceSnapshot;
}
