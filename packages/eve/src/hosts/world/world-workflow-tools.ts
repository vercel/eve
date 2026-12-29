import { ContextContainer, type AlsContext } from "#context/container.js";
import type { WorkflowRunsPort } from "#context/core-host.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import {
  AgentIdentityKey,
  CapabilitiesKey,
  ChannelInstrumentationKey,
  ContinuationTokenKey,
  LocalDevRequestKey,
  ParentSessionKey,
  ToolStubsKey,
  TraceRootKey,
} from "#context/keys.js";
import { readSessionSchedule } from "#context/session-schedule.js";
import { resolveTraceRootSessionId } from "#context/trace-root.js";
import {
  captureAgentSessionContextFromContainer,
  type AgentSessionContext,
} from "#execution/agent-sessions/context.js";
import { agentSessionOwner } from "#execution/agent-sessions/owner.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import type { HostedRoute } from "#execution/hosts.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import {
  isWorkflowToolInboxWakeMessage,
  toWorkflowToolInboxWake,
} from "#execution/tools/workflow/continuation-state.js";
import type { WorkflowToolRunMessage } from "#execution/tools/workflow/messages.js";
import { createSessionWorkflowRunsPort } from "#execution/tools/workflow/runs-port.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import type { HarnessSessionBase } from "#harness/types.js";
import { resolveToolCallAgentTrace } from "#instrumentation/tracing/eve/agent-invocation-coordinator.js";
import type { ContinuationWakePayload } from "#kernel/continuation.js";
import { isObject } from "#shared/guards.js";
import { createUlid as ulid } from "#shared/ulid.js";
import { decodeEveWorldActorQueueNamespace } from "./queue-namespace.js";
import { createRunIo, requireFencedWorld, type RunIo, type WakeInput } from "./world-actor-io.js";
import { resolveInstalledOrDefaultWorld } from "./world-resolve.js";

export const WORLD_ACTOR_INBOX_PREFIX = "eve:actor:inbox:";
const INBOX_NAMESPACE_PREFIX = "ns=";
const LEGACY_QUEUE_NAMESPACE_PATTERN = /^eveactor[0-9a-f]+$/i;

export interface WorldActorInboxAddress {
  readonly queueNamespace?: string;
  readonly sessionId: string;
}

export function worldActorInboxToken(sessionId: string, queueNamespace?: string): string {
  return queueNamespace !== undefined && queueNamespace.length > 0
    ? `${WORLD_ACTOR_INBOX_PREFIX}${INBOX_NAMESPACE_PREFIX}${queueNamespace}:${sessionId}`
    : `${WORLD_ACTOR_INBOX_PREFIX}${sessionId}`;
}

export function parseWorldActorInboxAddress(token: string): WorldActorInboxAddress | undefined {
  if (!token.startsWith(WORLD_ACTOR_INBOX_PREFIX)) return undefined;
  const rest = token.slice(WORLD_ACTOR_INBOX_PREFIX.length);
  if (rest.length === 0 || rest.startsWith(":")) return undefined;
  if (rest.startsWith(INBOX_NAMESPACE_PREFIX)) {
    const colon = rest.indexOf(":");
    if (colon === -1) return undefined;
    const queueNamespace = rest.slice(INBOX_NAMESPACE_PREFIX.length, colon);
    const sessionId = rest.slice(colon + 1);
    if (queueNamespace.length === 0 || sessionId.length === 0) return undefined;
    return { queueNamespace, sessionId };
  }
  const colon = rest.indexOf(":");
  if (colon !== -1) {
    const candidate = rest.slice(0, colon);
    if (LEGACY_QUEUE_NAMESPACE_PATTERN.test(candidate)) {
      const sessionId = rest.slice(colon + 1);
      if (sessionId.length === 0) return undefined;
      return { queueNamespace: candidate, sessionId };
    }
  }
  return { sessionId: rest };
}

export function parseWorldActorInboxToken(token: string): string | undefined {
  return parseWorldActorInboxAddress(token)?.sessionId;
}

function captureWorldAgentSessionContext(
  input: {
    readonly callId: string;
    readonly ctx: AlsContext;
    readonly sequence: number;
    readonly session: HarnessSessionBase;
    readonly turnId: string;
  },
  ownerAgent?: SessionAgent,
): AgentSessionContext {
  const { callId, ctx, sequence, session, turnId } = input;
  if (
    ctx instanceof ContextContainer &&
    ctx.get(SessionAgentKey) !== undefined &&
    ctx.get(ChannelKey) !== undefined
  ) {
    return captureAgentSessionContextFromContainer({
      callId,
      ctx,
      sequence,
      session,
      turnId,
    });
  }
  const capabilities = ctx.get(CapabilitiesKey);
  const channelMetadata = ctx.get(ChannelInstrumentationKey);
  const continuationToken = ctx.get(ContinuationTokenKey) ?? session.continuationToken;
  const conversation = ctx.get(ConversationContextKey);
  const dynamicSelections = readDynamicSubagentSelections(ctx);
  const localDevRequest = ctx.get(LocalDevRequestKey);
  const schedule = readSessionSchedule(ctx);
  const toolStubs = ctx.get(ToolStubsKey);
  const traceRoot =
    ctx.get(TraceRootKey) !== undefined
      ? { kind: "inherited" as const, sessionId: resolveTraceRootSessionId(ctx, session.sessionId) }
      : undefined;
  const owner = ctx.get(SessionAgentKey) ?? ownerAgent;
  const identity = ctx.get(AgentIdentityKey);
  const ownerFields =
    owner !== undefined
      ? agentSessionOwner(owner.reference)
      : {
          agent: {
            id: identity?.id ?? "agent",
            kind: "runtime" as const,
            ...(identity?.nodeId !== undefined && { nodeId: identity.nodeId }),
          },
        };
  const serializedContext = ctx instanceof ContextContainer ? serializeContext(ctx) : {};
  return {
    ...ownerFields,
    agents: owner !== undefined ? owner.delegates(ctx) : {},
    ...(capabilities !== undefined && { capabilities }),
    ...(channelMetadata !== undefined && { channelMetadata }),
    ...(continuationToken !== undefined && { continuationToken }),
    ...(conversation !== undefined && { conversation }),
    delegated: ctx.get(ParentSessionKey) !== undefined,
    dynamicSelections,
    ...(localDevRequest !== undefined && { localDevRequest }),
    parent: {
      callId,
      rootSessionId: session.rootSessionId ?? session.sessionId,
      sessionId: session.sessionId,
      turn: { id: turnId, sequence },
    },
    remoteAgents: owner !== undefined ? owner.roster(dynamicSelections).remoteAgentNames() : [],
    sandbox: { sessionId: session.sessionId, state: session.sandboxState },
    ...(schedule !== undefined && { schedule }),
    ...(toolStubs !== undefined && { toolStubs }),
    trace: resolveToolCallAgentTrace({
      callId,
      conversation,
      serializedContext,
      sessionId: session.sessionId,
      turnId,
    }),
    ...(traceRoot !== undefined && { traceRoot }),
  };
}

export interface WorldWorkflowRunsPortInput {
  readonly ctx: AlsContext;
  readonly onRunActivity?: (sessionId?: string) => void;
  readonly ownerAgent?: SessionAgent;
  readonly queueNamespace?: string;
  readonly recordRemoteBinding?: (
    parentSessionId: string,
    binding: import("#shared/json.js").JsonObject,
  ) => Promise<void>;
  readonly session: () => HarnessSessionBase;
  readonly startRun: StartWorkflowToolRun;
}

export function createWorldWorkflowRunsPort(input: WorldWorkflowRunsPortInput): WorkflowRunsPort {
  const { ownerAgent, queueNamespace, ...rest } = input;
  return createSessionWorkflowRunsPort({
    ...rest,
    captureContext: (captureInput) => captureWorldAgentSessionContext(captureInput, ownerAgent),
    ownerOf: (sessionId) => ({
      inbox: worldActorInboxToken(sessionId, queueNamespace),
    }),
  });
}

export interface WorldWorkflowToolContinuationDriverOptions {
  readonly onRunActivity?: (sessionId?: string) => void;
  readonly ownerAgent?: SessionAgent;
  readonly queueNamespace?: string;
  readonly recordRemoteBinding?: (
    parentSessionId: string,
    binding: import("#shared/json.js").JsonObject,
  ) => Promise<void>;
  readonly startRun?: StartWorkflowToolRun;
}

export function createWorldWorkflowToolContinuationDriver(
  options: WorldWorkflowToolContinuationDriverOptions = {},
): ContinuationDriver {
  const bindRuntime = (runtime: StepRuntime, store: SessionStore): StepRuntime => {
    if (runtime.hostPorts.host.workflowRuns !== undefined || options.startRun === undefined) {
      return runtime;
    }
    const workflowRuns = createWorldWorkflowRunsPort({
      ctx: runtime.ctx,
      onRunActivity: options.onRunActivity,
      ownerAgent: options.ownerAgent,
      queueNamespace: options.queueNamespace,
      ...(options.recordRemoteBinding !== undefined && {
        recordRemoteBinding: options.recordRemoteBinding,
      }),
      session: () => store.session(),
      startRun: options.startRun,
    });
    return {
      ...runtime,
      hostPorts: {
        ...runtime.hostPorts,
        host: {
          ...runtime.hostPorts.host,
          workflowRuns,
        },
      },
    };
  };

  return {
    kind: workflowToolContinuationDriver.kind,
    ...(workflowToolContinuationDriver.start !== undefined && {
      start: (input) => workflowToolContinuationDriver.start!(input),
    }),
    inspect: (runtime, store, activeTurnId) =>
      workflowToolContinuationDriver.inspect(runtime, store, activeTurnId),
    resume: (runtime, store, callId) =>
      workflowToolContinuationDriver.resume(bindRuntime(runtime, store), store, callId),
    ...(workflowToolContinuationDriver.detach !== undefined && {
      detach: (runtime, store, callId) =>
        workflowToolContinuationDriver.detach!(bindRuntime(runtime, store), store, callId),
    }),
    cancel: (runtime, store, callId) =>
      workflowToolContinuationDriver.cancel(bindRuntime(runtime, store), store, callId),
    ...(workflowToolContinuationDriver.terminate !== undefined && {
      terminate: (runtime, store, callId, terminateOptions) =>
        workflowToolContinuationDriver.terminate!(
          bindRuntime(runtime, store),
          store,
          callId,
          terminateOptions,
        ),
    }),
  };
}

function isWorkflowToolMessageLike(value: unknown): value is WorkflowToolRunMessage {
  return isObject(value) && typeof value.kind === "string" && isObject(value.from);
}

function isContinuationWakePayloadLike(value: unknown): value is ContinuationWakePayload {
  return (
    isObject(value) && (typeof value.callId === "string" || typeof value.hookToken === "string")
  );
}

export function extractInboxContinuationWakes(
  payload: unknown,
): readonly ContinuationWakePayload[] {
  if (!isObject(payload)) return [];
  if (payload.kind === "workflow-batch" && Array.isArray(payload.messages)) {
    const wakes: ContinuationWakePayload[] = [];
    for (const message of payload.messages) {
      if (isWorkflowToolMessageLike(message) && isWorkflowToolInboxWakeMessage(message)) {
        wakes.push(toWorkflowToolInboxWake(message));
      }
    }
    return wakes;
  }
  if (isWorkflowToolMessageLike(payload) && isWorkflowToolInboxWakeMessage(payload)) {
    return [toWorkflowToolInboxWake(payload)];
  }
  if (Array.isArray(payload.continuationWakes)) {
    return payload.continuationWakes.filter(isContinuationWakePayloadLike);
  }
  if (isContinuationWakePayloadLike(payload)) {
    return [payload];
  }
  return [];
}

export type DeliverWorldContinuationWake = (
  sessionId: string,
  wakes: readonly ContinuationWakePayload[],
  rawPayload: unknown,
) => Promise<"delivered" | "gone" | boolean | void>;

export interface WorldActorWakeDelivererOptions {
  readonly agentKey?: string;
  readonly route?: readonly string[];
}

export function createWorldActorWakeDeliverer(
  io: RunIo,
  options: WorldActorWakeDelivererOptions = {},
): DeliverWorldContinuationWake {
  return async (sessionId, wakes) => {
    const handle = await io.open(sessionId, false);
    if (handle === undefined) return "gone";
    if (wakes.length === 0) return "delivered";
    const deliveryId = `wf_${ulid()}`;
    await io.post(
      handle,
      {
        input: {
          continuationWakes: wakes,
          deliveries: [{ deliveryId, parts: [] }],
          deliveryId,
        },
        kind: "input",
      },
      deliveryId,
    );
    const wake: WakeInput = {
      eve: 1,
      reason: "drive",
      sessionId,
      ...(options.agentKey !== undefined && { agentKey: options.agentKey }),
      ...(options.route !== undefined && options.route.length > 0 && { route: options.route }),
    };
    await io.enqueue(handle, wake, { routing: "follow" });
    return "delivered";
  };
}

export type WorldActorInboxRouteTarget =
  | DeliverWorldContinuationWake
  | ({
      readonly io: RunIo;
      readonly queueNamespace?: string;
    } & WorldActorWakeDelivererOptions);

export function createWorldActorInboxRoute(target: WorldActorInboxRouteTarget): HostedRoute {
  const deliverWake: DeliverWorldContinuationWake =
    typeof target === "function" ? target : createWorldActorWakeDeliverer(target.io, target);
  const routeNamespace = typeof target === "function" ? undefined : target.queueNamespace;

  return {
    async deliver(token, payload) {
      const address = parseWorldActorInboxAddress(token);
      if (address === undefined) return undefined;
      if (
        address.queueNamespace !== undefined &&
        routeNamespace !== undefined &&
        address.queueNamespace !== routeNamespace
      ) {
        return undefined;
      }
      const wakes = extractInboxContinuationWakes(payload);
      const outcome = await deliverWake(address.sessionId, wakes, payload);
      return outcome === "gone" || outcome === false ? "gone" : "delivered";
    },
    runEnded: () => undefined,
    cancelRun: () => undefined,
  };
}

export async function deliverWorldActorInboxToken(
  token: string,
  payload: unknown,
): Promise<"delivered" | "gone" | "miss"> {
  const address = parseWorldActorInboxAddress(token);
  if (address === undefined) return "miss";
  const { release, world } = await resolveInstalledOrDefaultWorld();
  try {
    const io = createRunIo(
      {
        ...(address.queueNamespace !== undefined && { queueNamespace: address.queueNamespace }),
        world,
      },
      requireFencedWorld(world),
    );
    const agentKey =
      address.queueNamespace !== undefined
        ? decodeEveWorldActorQueueNamespace(address.queueNamespace)
        : undefined;
    const deliverWake = createWorldActorWakeDeliverer(io, {
      ...(agentKey !== undefined && { agentKey }),
    });
    const wakes = extractInboxContinuationWakes(payload);
    const outcome = await deliverWake(address.sessionId, wakes, payload);
    return outcome === "gone" || outcome === false ? "gone" : "delivered";
  } finally {
    await release?.();
  }
}
