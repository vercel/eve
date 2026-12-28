import { ContextContainer, type AlsContext } from "#context/container.js";
import type {
  WorkflowRunAddress,
  WorkflowRunsPort,
  WorkflowRunStartRequest,
} from "#context/core-host.js";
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
import type { SessionAuth } from "#context/session-context.js";
import { resolveTraceRootSessionId } from "#context/trace-root.js";
import {
  captureAgentSessionContextFromContainer,
  type AgentSessionContext,
} from "#execution/agent-sessions/context.js";
import { agentSessionOwner } from "#execution/agent-sessions/owner.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import { resumeRoutedHook, type HostedRoute } from "#execution/hosts.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import { deliverWorkflowRunInterrupt, stopRuns } from "#execution/stop-runs.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import { resolveToolCallAgentTrace } from "#instrumentation/tracing/eve/agent-invocation-coordinator.js";
import { workflowToolContinuationDriver } from "#execution/tools/workflow/continuation-driver.js";
import {
  isContinuationWakeMessage,
  isValidAuthSnapshot,
  toContinuationWake,
  type WorkflowToolWakeMessage,
} from "#execution/tools/workflow/continuation-state.js";
import type {
  WorkflowToolRunControlMessage,
  WorkflowToolRunMessage,
  WorkflowToolRunOwner,
} from "#execution/tools/workflow/messages.js";
import type { StartWorkflowToolRun } from "#execution/tools/workflow/start.js";
import type { HarnessSessionBase } from "#harness/types.js";
import type { ContinuationWakePayload } from "#kernel/continuation.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import { isRunTargetGone } from "#shared/run-errors.js";
import { createUlid as ulid } from "#shared/ulid.js";
import { ensureWorkflowWorldInstalled } from "#hosts/workflow-world-lifecycle.js";
import { workflowRuns } from "#hosts/runtime/workflow-host.js";
import { createRunIo, requireFencedWorld, type RunIo, type WakeInput } from "./world-actor-io.js";
import type { WorldPort } from "./world-port.js";

export const WORLD_ACTOR_INBOX_PREFIX = "eve:actor:inbox:";

export interface WorldActorInboxAddress {
  readonly queueNamespace?: string;
  readonly sessionId: string;
}

export function worldActorInboxToken(sessionId: string, queueNamespace?: string): string {
  return queueNamespace !== undefined && queueNamespace.length > 0
    ? `${WORLD_ACTOR_INBOX_PREFIX}${queueNamespace}:${sessionId}`
    : `${WORLD_ACTOR_INBOX_PREFIX}${sessionId}`;
}

export function parseWorldActorInboxAddress(token: string): WorldActorInboxAddress | undefined {
  if (!token.startsWith(WORLD_ACTOR_INBOX_PREFIX)) return undefined;
  const rest = token.slice(WORLD_ACTOR_INBOX_PREFIX.length);
  if (rest.length === 0) return undefined;
  const colon = rest.indexOf(":");
  if (colon === -1) return { sessionId: rest };
  const queueNamespace = rest.slice(0, colon);
  const sessionId = rest.slice(colon + 1);
  if (queueNamespace.length === 0 || sessionId.length === 0) return undefined;
  return { queueNamespace, sessionId };
}

export function parseWorldActorInboxToken(token: string): string | undefined {
  return parseWorldActorInboxAddress(token)?.sessionId;
}

function readSavedSessionAuth(value: unknown): SessionAuth | undefined {
  if (!isValidAuthSnapshot(value)) return undefined;
  const raw: object = value;
  return raw as SessionAuth;
}

function readSavedAgentContext(value: unknown): AgentSessionContext | undefined {
  if (!isObject(value)) return undefined;
  const raw: object = value;
  return raw as AgentSessionContext;
}

function isGoneTarget(error: unknown): boolean {
  if (isRunTargetGone(error)) return true;
  const status =
    typeof error === "object" && error !== null ? Reflect.get(error, "status") : undefined;
  return status === 404 || status === 409 || status === 410;
}

function captureWorldAgentSessionContext(input: {
  readonly callId: string;
  readonly ctx: AlsContext;
  readonly sequence: number;
  readonly session: HarnessSessionBase;
  readonly turnId: string;
}): AgentSessionContext {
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
  const owner = ctx.get(SessionAgentKey);
  const ownerFields =
    owner !== undefined
      ? agentSessionOwner(owner.reference)
      : {
          agent: {
            id: ctx.get(AgentIdentityKey)?.id ?? "agent",
            kind: "runtime" as const,
            ...(ctx.get(AgentIdentityKey)?.nodeId !== undefined && {
              nodeId: ctx.get(AgentIdentityKey)!.nodeId,
            }),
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
  readonly onRunActivity?: () => void;
  readonly queueNamespace?: string;
  readonly session: () => HarnessSessionBase;
  readonly startRun: StartWorkflowToolRun;
}

export function createWorldWorkflowRunsPort(input: WorldWorkflowRunsPortInput): WorkflowRunsPort {
  const { ctx, onRunActivity, queueNamespace, startRun } = input;
  const ownerOf = (sessionId: string): WorkflowToolRunOwner => ({
    inbox: worldActorInboxToken(sessionId, queueNamespace),
  });

  return {
    async start(request: WorkflowRunStartRequest): Promise<WorkflowRunAddress> {
      const session = input.session();
      const auth = readSavedSessionAuth(request.auth);
      if (auth === undefined) {
        throw new Error(
          `Workflow start request "${request.callId}" is missing its captured authorization snapshot.`,
        );
      }
      const agentContext = captureWorldAgentSessionContext({
        callId: request.callId,
        ctx,
        sequence: request.sequence,
        session,
        turnId: request.turnId,
      });
      const address = await startRun({
        agentContext,
        callId: request.callId,
        entry: request.entry,
        ...(request.executeInput !== undefined && { executeInput: request.executeInput }),
        hookToken: request.hookToken,
        input: request.input,
        owner: ownerOf(session.sessionId),
        session: {
          auth,
          id: session.sessionId,
          parent: ctx.get(ParentSessionKey),
          turn: { id: request.turnId, sequence: request.sequence },
        },
        stepIndex: request.stepIndex,
        toolName: request.toolName,
        workflowId: request.workflowId,
      });
      onRunActivity?.();
      return address;
    },

    async send(address: WorkflowRunAddress, command: JsonObject): Promise<boolean> {
      let wire: WorkflowToolRunControlMessage;
      if (command.kind === "call" && typeof command.callId === "string") {
        const auth = readSavedSessionAuth(command.auth);
        if (auth === undefined) {
          throw new Error(
            `Workflow call command "${command.callId}" is missing its captured authorization snapshot.`,
          );
        }
        const agentContext = readSavedAgentContext(command.agentContext);
        if (agentContext === undefined) {
          throw new Error(
            `Workflow call command "${command.callId}" is missing its captured agent session context.`,
          );
        }
        const sequence = typeof command.sequence === "number" ? command.sequence : 0;
        const stepIndex = typeof command.stepIndex === "number" ? command.stepIndex : 0;
        const turnId = typeof command.turnId === "string" ? command.turnId : "";
        wire = {
          call: {
            agentContext,
            auth,
            callId: command.callId,
            ...(command.executeInput !== undefined && { executeInput: command.executeInput }),
            input: (command.input ?? {}) as JsonObject,
            sequence,
            stepIndex,
            turnId,
          },
          kind: "call",
        };
      } else if (command.kind === "cancel" && typeof command.reason === "string") {
        wire = { kind: "cancel", reason: command.reason };
      } else if (command.kind === "end" && typeof command.reason === "string") {
        wire = { kind: "end", reason: command.reason };
      } else if (command.kind === "interrupt") {
        wire = { kind: "interrupt" };
      } else {
        throw new Error(`Unsupported workflow run command "${String(command.kind)}".`);
      }
      try {
        await resumeRoutedHook(address.hookToken, wire);
        if (wire.kind === "call") onRunActivity?.();
        return true;
      } catch (error) {
        if (isGoneTarget(error)) return false;
        throw error;
      }
    },

    async interrupt(address: WorkflowRunAddress): Promise<void> {
      await deliverWorkflowRunInterrupt(address);
    },

    async stop(targets, stop, options) {
      return await stopRuns(
        targets.map((target) => ({ ends: target.ends, run: target.address })),
        stop,
        options,
      );
    },
  };
}

export interface WorldWorkflowToolContinuationDriverOptions {
  readonly onRunActivity?: () => void;
  readonly queueNamespace?: string;
  readonly startRun?: StartWorkflowToolRun;
  readonly workflowRunsPort?: WorkflowRunsPort;
}

export function createWorldWorkflowToolContinuationDriver(
  options: WorldWorkflowToolContinuationDriverOptions = {},
): ContinuationDriver {
  const bindRuntime = (runtime: StepRuntime, store: SessionStore): StepRuntime => {
    if (
      options.workflowRunsPort === undefined &&
      (runtime.hostPorts.host.workflowRuns !== undefined || options.startRun === undefined)
    ) {
      return runtime;
    }
    const workflowRuns =
      options.workflowRunsPort ??
      createWorldWorkflowRunsPort({
        ctx: runtime.ctx,
        onRunActivity: options.onRunActivity,
        queueNamespace: options.queueNamespace,
        session: () => store.session(),
        startRun: options.startRun!,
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
      terminate: (runtime, store, callId) =>
        workflowToolContinuationDriver.terminate!(bindRuntime(runtime, store), store, callId),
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
      if (isWorkflowToolMessageLike(message) && isContinuationWakeMessage(message)) {
        wakes.push(toContinuationWake(message));
      }
    }
    return wakes;
  }
  if (isWorkflowToolMessageLike(payload) && isContinuationWakeMessage(payload)) {
    return [toContinuationWake(payload satisfies WorkflowToolWakeMessage)];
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
  | ({ readonly io: RunIo } & WorldActorWakeDelivererOptions);

export function createWorldActorInboxRoute(target: WorldActorInboxRouteTarget): HostedRoute {
  const deliverWake: DeliverWorldContinuationWake =
    typeof target === "function" ? target : createWorldActorWakeDeliverer(target.io, target);

  return {
    async deliver(token, payload) {
      const sessionId = parseWorldActorInboxToken(token);
      if (sessionId === undefined) return undefined;
      const wakes = extractInboxContinuationWakes(payload);
      const outcome = await deliverWake(sessionId, wakes, payload);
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
  await ensureWorkflowWorldInstalled().catch(() => undefined);
  let world: WorldPort | undefined;
  let release: (() => Promise<void>) | undefined;
  try {
    world = (await workflowRuns.getInstalledWorld()) as WorldPort | undefined;
  } catch {
    world = undefined;
  }
  if (world === undefined) {
    const acquired = await workflowRuns.acquireDefaultWorld();
    world = acquired.world as WorldPort;
    release = acquired.release;
  }
  try {
    const io = createRunIo(
      {
        ...(address.queueNamespace !== undefined && { queueNamespace: address.queueNamespace }),
        world,
      },
      requireFencedWorld(world),
    );
    const deliverWake = createWorldActorWakeDeliverer(io);
    const wakes = extractInboxContinuationWakes(payload);
    const outcome = await deliverWake(address.sessionId, wakes, payload);
    return outcome === "gone" || outcome === false ? "gone" : "delivered";
  } finally {
    await release?.();
  }
}
