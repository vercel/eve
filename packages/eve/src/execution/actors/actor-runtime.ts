import type {
  DispatchContinuationInput,
  DispatchSessionInput,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import {
  createActorsSessionHost,
  createActorsSessionWritable,
} from "#execution/actors/actors-session-host.js";
import { createStoreLineStore } from "#execution/actors/store-durable.js";
import {
  TakenOverError,
  type ActorActivation,
  type ActorAlarm,
  type ActorEnvelope,
  type Actors,
} from "#execution/actors/types.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { dispatchCoordinationOn } from "#execution/coordination-dispatch-step.js";
import { createHookConflictError } from "#execution/hook-ownership.js";
import { hasSessionLineStore, registerHost, registerSessionLineStore } from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import {
  readSessionEventHistory,
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionRecords,
  readSessionStreamTailIndex,
} from "#execution/session-event-stream.js";
import {
  isSessionCommandHookToken,
  logicalSessionInboxToken,
  sessionCommandHookToken,
} from "#execution/session-inbox/address.js";
import {
  createSessionInbox,
  type InboxHook,
  type SessionInboxPayload,
  type SessionInboxTransport,
} from "#execution/session-inbox/inbox.js";
import type { SessionLineStore } from "#execution/session-line-store.js";
import { bootFromCheckpoint } from "#execution/session/checkpoint-boot.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { bootInitialOwner } from "#execution/session/owner-boot.js";
import {
  runPreparedSession,
  type SessionBoot,
  type SessionHost,
  type SessionStart,
} from "#execution/session/program.js";
import {
  readSessionRecord,
  type HistoryChunkStore,
  type SessionRecordHead,
} from "#execution/session/record.js";
import type {
  SessionTimeoutControl,
  SessionTimeoutInput,
} from "#execution/session/timeout-control.js";
import { turnStepOn } from "#execution/session/turn-step.js";
import { applyRunMessagesOn } from "#execution/tools/workflow/apply-run-messages.js";
import { agentSessionsOver } from "#execution/agent-sessions/sessions-over.js";
import { createMemoryInboxRegistry } from "#execution/in-process/inbox-transport.js";
import { createInProcessRuns, type InProcessRuns } from "#execution/in-process/runs.js";
import { structuredCloneBoundary } from "#execution/in-process/step-boundary.js";
import { createInProcessTimers } from "#execution/in-process/timers.js";
import { createInProcessToolStubs } from "#execution/in-process/tool-stubs.js";
import { readAgentReference, writeAgentReference } from "#runtime/sessions/runtime-context-keys.js";
import { holdSessionAgent, type SessionAgent } from "#runtime/sessions/session-agent.js";
import { createUlid } from "#shared/ulid.js";

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_SCAN_INTERVAL_MS = 5_000;
const SESSION_TIMEOUT_ALARM = "session-timeout";
const LEASE_ALARM = "lease";

export interface ActorSessionHost {
  readonly actors: Actors;
  readonly chunks: HistoryChunkStore;
  readonly deploymentId: string;
  readonly wake?: (actorId: string, options?: { readonly at?: number }) => Promise<void>;
  readonly keepAlive?: (task: Promise<unknown>) => void;
  readonly leaseMs?: number;
  readonly scanIntervalMs?: number;
  readonly now?: () => number;
}

interface BootEnvelope {
  readonly sessionId: string;
  readonly entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">;
}

interface AliasState {
  readonly sessionId?: string;
}

interface HostState {
  readonly lineStore: SessionLineStore;
  readonly registeredLineStores: Set<string>;
  readonly active: Map<string, Promise<void>>;
  readonly again: Set<string>;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly runs: InProcessRuns;
  readonly stopLate: ReturnType<typeof agentSessionsOver>["stopLate"];
  defaultConfig?: SessionRuntimeConfig;
  readonly configs: Map<string, SessionRuntimeConfig>;
  readonly heldAgents: Set<SessionAgent>;
  scanner?: ReturnType<typeof setInterval>;
}

function rebindAgentContext(
  serializedContext: Record<string, unknown>,
  config: SessionRuntimeConfig | undefined,
  explicit: boolean,
): Record<string, unknown> {
  if (config?.agent === undefined) return serializedContext;
  if (!explicit) {
    const stored = readAgentReference(serializedContext);
    if (stored !== undefined) {
      const target = config.agent.reference;
      const matchesDefault =
        stored.kind === "runtime"
          ? target.kind === "runtime" && stored.id === target.id
          : stored.nodeId === undefined || stored.nodeId === config.agent.nodeId;
      if (!matchesDefault) return serializedContext;
    }
  }
  const [key, value] = writeAgentReference(config.agent.reference);
  return { ...serializedContext, [key]: value };
}

const sessionActorId = (sessionId: string) => `session:${sessionId}`;
const aliasActorId = (token: string) => `continuation:${token}`;
const states = new WeakMap<ActorSessionHost, HostState>();

function stateOf(host: ActorSessionHost): HostState {
  let state = states.get(host);
  if (state === undefined) {
    const inboxes = createMemoryInboxRegistry(structuredCloneBoundary);
    const dispatchSession: Runtime["dispatchSession"] = async ({ command, sessionId }) =>
      await deliverCommand(host, sessionId, command);
    const runs = createInProcessRuns({
      dispatchSession,
      inboxes,
      ...(host.keepAlive !== undefined && { onStart: (finished) => host.keepAlive?.(finished) }),
      runtimeFor: (config) => createActorRuntime(config, host),
      stepBoundary: structuredCloneBoundary,
      timers: createInProcessTimers(),
      toolStubs: createInProcessToolStubs(),
    });
    const { stopLate } = agentSessionsOver({
      deliveryId: (kind, sessionId) => `agent-session:late:${createUlid()}:${sessionId}:${kind}`,
      local: {
        start: async () => {
          throw new Error("A session's children are opened by its runs.");
        },
        command: async (session, command) =>
          await dispatchSession({ command, sessionId: session.address.sessionId }),
        async commandLate(sessionId, command) {
          await dispatchSession({ command, sessionId });
        },
      },
      remote: undefined,
    });
    state = {
      lineStore: createStoreLineStore(host.actors),
      registeredLineStores: new Set(),
      active: new Map(),
      again: new Set(),
      timers: new Map(),
      runs,
      stopLate,
      configs: new Map(),
      heldAgents: new Set(),
    };
    states.set(host, state);
    registerHost({
      async deliver(token, payload) {
        const logical = logicalSessionInboxToken(token) ?? token;
        if (isSessionCommandHookToken(logical)) {
          const sessionId = logical.slice("eve:session:".length, -":inbox".length);
          const actorId = sessionActorId(sessionId);
          const snapshot = await host.actors.readState(actorId);
          if (
            (snapshot !== undefined && snapshot.status !== "completed") ||
            state!.active.has(actorId)
          ) {
            await host.actors.deliver(actorId, { kind: "message", payload });
            requestWake(host, actorId);
            return "delivered";
          }
        }
        return (await inboxes.deliver(logical, payload))?.kind;
      },
      runEnded: (runId) => runs.runEnded(runId),
      cancelRun: (runId, reason) => runs.cancelRun(runId, reason),
    });
    startScanner(host, state);
  }
  return state;
}

function startScanner(host: ActorSessionHost, state: HostState): void {
  const { dueAlarms } = host.actors;
  if (host.wake !== undefined || dueAlarms === undefined) return;
  const scan = async () => {
    for (const actorId of await dueAlarms.call(host.actors, (host.now ?? Date.now)())) {
      requestWake(host, actorId);
    }
  };
  void scan().catch((error: unknown) => console.error("[eve] actor alarm scan failed", error));
  state.scanner = setInterval(() => {
    void scan().catch((error: unknown) => console.error("[eve] actor alarm scan failed", error));
  }, host.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS);
  state.scanner.unref?.();
}

function ensureLineStore(host: ActorSessionHost, sessionId: string): void {
  const state = stateOf(host);
  if (state.registeredLineStores.has(sessionId)) return;
  state.registeredLineStores.add(sessionId);
  if (!hasSessionLineStore(sessionId)) registerSessionLineStore(sessionId, state.lineStore);
}

function scheduleAlarm(host: ActorSessionHost, actorId: string, at: number | undefined): void {
  if (host.wake !== undefined) {
    if (at !== undefined) void host.wake(actorId, { at }).catch(() => undefined);
    return;
  }
  const { timers } = stateOf(host);
  clearTimeout(timers.get(actorId));
  timers.delete(actorId);
  if (at === undefined) return;
  const delay = Math.min(2_147_483_647, Math.max(0, at - (host.now ?? Date.now)()));
  const timer = setTimeout(() => {
    timers.delete(actorId);
    requestWake(host, actorId);
  }, delay);
  timer.unref?.();
  timers.set(actorId, timer);
}

function requestWake(host: ActorSessionHost, actorId: string): void {
  if (host.wake !== undefined) {
    void host.wake(actorId).catch(() => undefined);
    return;
  }
  const task = wakeActorSession(host, actorId).catch((error: unknown) =>
    console.error(`[eve] waking ${actorId} failed`, error),
  );
  host.keepAlive?.(task);
}

export async function wakeActorSession(host: ActorSessionHost, actorId: string): Promise<void> {
  const state = stateOf(host);
  const running = state.active.get(actorId);
  if (running !== undefined) {
    state.again.add(actorId);
    return await running;
  }
  const run = (async () => {
    do {
      state.again.delete(actorId);
      await activateOnce(host, actorId);
    } while (state.again.has(actorId));
  })().finally(() => state.active.delete(actorId));
  state.active.set(actorId, run);
  await run;
}

async function activateOnce(host: ActorSessionHost, actorId: string): Promise<void> {
  const now = host.now ?? Date.now;
  let alarmAfter: number | undefined;
  let pendingAfter = false;
  const before = (await host.actors.readState<SessionRecordHead>(actorId))?.alarm;
  const leaseMs = host.leaseMs ?? DEFAULT_LEASE_MS;
  const startedAt = now();
  const initialLeaseUntil = startedAt + leaseMs;
  try {
    const claimed = await host.actors.activate<SessionRecordHead>(
      actorId,
      async (activation) => {
        if (host.wake !== undefined) {
          void host.wake(actorId, { at: initialLeaseUntil }).catch(() => undefined);
        }
        const outcome = await runActivation(host, activation, before, now);
        alarmAfter = outcome.alarm;
        pendingAfter =
          outcome.kind === "parked" &&
          (await activation.readInbox(activation.consumedThrough)).length > 0;
      },
      { lease: { token: LEASE_ALARM, now: startedAt, until: initialLeaseUntil } },
    );
    if (!claimed) return;
  } catch (error) {
    if (error instanceof TakenOverError) return;
    throw error;
  }
  scheduleAlarm(host, actorId, alarmAfter);
  if (pendingAfter) stateOf(host).again.add(actorId);
}

async function runActivation(
  host: ActorSessionHost,
  activation: ActorActivation<SessionRecordHead>,
  alarm: ActorAlarm | undefined,
  now: () => number,
): Promise<{ readonly kind: "idle" | "parked" | "ended"; readonly alarm?: number }> {
  const { actorId } = activation;
  const sessionId = actorId.slice("session:".length);
  const pending = await activation.readInbox(activation.consumedThrough);
  const alarmDue = alarm !== undefined && alarm.at <= now();
  if (activation.status === "completed") return { kind: "ended" };
  if (pending.length === 0 && !alarmDue && activation.state?.open === undefined) {
    await activation.checkpoint({
      state: activation.state as SessionRecordHead,
      consumedThrough: activation.consumedThrough,
      alarm: alarm?.token === SESSION_TIMEOUT_ALARM ? alarm : null,
      releaseLease: true,
    });
    return {
      kind: "idle",
      ...(alarm?.token === SESSION_TIMEOUT_ALARM && { alarm: alarm.at }),
    };
  }
  if (alarmDue && alarm.token === SESSION_TIMEOUT_ALARM) {
    await host.actors.deliver(actorId, {
      kind: "command",
      payload: { kind: "session-timeout", ownerRunId: sessionId },
    });
  }

  let observedSeq = activation.consumedThrough;
  let idle = false;
  const idleListeners = new Set<() => void>();
  const setIdle = (value: boolean) => {
    idle = value;
    if (value) for (const listener of [...idleListeners]) listener();
  };
  let parked = false;
  const transport = createParkingInboxTransport(activation, sessionId, {
    observe(seq) {
      if (seq > observedSeq) observedSeq = seq;
      setIdle(false);
    },
    idle: () => idle,
    onIdle(listener) {
      idleListeners.add(listener);
      return () => idleListeners.delete(listener);
    },
  });
  const sessionWritable = createActorsSessionWritable(activation);
  const timeouts = createActorTimeoutControls(host, actorId, now);

  let boot: SessionBoot | undefined;
  let inbox: ReturnType<typeof createSessionInbox> | undefined;
  let sessionTimeoutMs: number | false = false;
  let admittedKeys: readonly string[] = [];
  let caller: SessionBoot["caller"];

  if (activation.state === undefined) {
    const envelope = (await activation.readInbox(0)).find((item) => item.kind === "boot");
    if (envelope === undefined) return { kind: "idle" };
    const booted = envelope.payload as BootEnvelope;
    observedSeq = Math.max(observedSeq, envelope.seq);
    const initial = await bootInitialOwner(
      { ...booted.entry, ownerDeploymentId: host.deploymentId },
      sessionId,
      {
        inboxTransport: transport,
        sessionWritable,
        timeouts: (input) => timeouts.control(input),
        async settleContinuationConflict({ command, continuationToken }) {
          const holder = await aliasHolder(host, continuationToken);
          if (holder === undefined) {
            throw new Error(`No session holds continuation "${continuationToken}".`);
          }
          await deliverCommand(host, holder, command);
        },
      },
    );
    if (initial === undefined) {
      await activation.complete({ state: undefined as never, consumedThrough: observedSeq });
      return { kind: "ended" };
    }
    setIdle(false);
    boot = initial.session;
    inbox = initial.inbox;
    sessionTimeoutMs = boot.sessionTimeoutMs;
    admittedKeys = boot.admittedDeliveryKeys;
  } else {
    const loaded = await readSessionRecord({
      sessionId,
      head: activation.state,
      chunks: host.chunks,
    });
    sessionTimeoutMs = loaded.checkpoint.sessionTimeoutMs;
    admittedKeys = loaded.checkpoint.admittedDeliveryKeys;
    const start: SessionStart =
      loaded.open !== undefined ? { kind: "resume", from: loaded.open } : { kind: "parked" };
    const timeoutControl = timeouts.control({
      sessionId,
      timeoutMs: sessionTimeoutMs,
      ...(alarm?.token === SESSION_TIMEOUT_ALARM && { deadline: new Date(alarm.at) }),
    });
    const sessionConfig = stateOf(host).configs.get(sessionId);
    boot = bootFromCheckpoint(loaded.checkpoint, {
      sessionId,
      serializedContext: rebindAgentContext(
        loaded.checkpoint.serializedContext,
        sessionConfig ?? stateOf(host).defaultConfig,
        sessionConfig !== undefined,
      ),
      anchor: { kind: "self" },
      deploymentId: host.deploymentId,
      start,
      sessionWritable,
      ...(timeoutControl !== undefined && { sessionTimeoutControl: timeoutControl }),
    });
    inbox = createSessionInbox(transport);
    await inbox.claimSessionHook(sessionCommandHookToken(sessionId));
    if (loaded.open === undefined && pending.length === 0) setIdle(true);
  }
  caller = boot.caller;

  const lease = startLease(host, activation, now);
  const base = createActorsSessionHost({
    sessionId,
    activation: {
      ...activation,
      get state() {
        return activation.state;
      },
      get consumedThrough() {
        return activation.consumedThrough;
      },
      async checkpoint(input) {
        await activation.checkpoint(input);
        if (input.state.open === undefined) setIdle(true);
      },
    },
    chunks: host.chunks,
    getObservedSeq: () => observedSeq,
    capabilities: boot.capabilities,
    sessionTimeoutMs,
    admittedDeliveryKeys: () => admittedKeys,
    turnHost: actorTurnHost(host),
  });
  const sessionHost: SessionHost = {
    ...base,
    moves: {
      adoptTakeover: async () => {
        parked = true;
        return { kind: "transferred" };
      },
      awaitAnchoredResult: async () => ({ output: "" }),
      disposeAnchor: async () => {},
      tryCompactionTransfer: async () => ({ kind: "retained", reason: "same-deployment" }),
      tryPrewarmTransfer: async () => ({ kind: "retained", reason: "same-deployment" }),
      tryTransfer: async () => ({ kind: "retained", reason: "same-deployment" }),
    },
  };

  try {
    await runPreparedSession({ ...boot, caller }, inbox, sessionHost);
  } finally {
    lease.stop();
  }

  if (!parked) {
    const token = boot.serializedContext["eve.continuationToken"];
    if (typeof token === "string" && token !== "") await releaseAlias(host, sessionId, token);
    await activation.complete({
      state: activation.state ?? (undefined as never),
      consumedThrough: observedSeq,
    });
    timeouts.dispose();
    return { kind: "ended" };
  }
  const deadline = timeouts.deadline();
  if (activation.state !== undefined) {
    await activation.checkpoint({
      state: activation.state,
      consumedThrough: activation.consumedThrough,
      alarm: deadline === undefined ? null : { at: deadline, token: SESSION_TIMEOUT_ALARM },
      releaseLease: true,
    });
  }
  timeouts.dispose();
  return { kind: "parked", ...(deadline !== undefined && { alarm: deadline }) };
}

function startLease(
  host: ActorSessionHost,
  activation: ActorActivation<SessionRecordHead>,
  now: () => number,
): { readonly stop: () => void } {
  const leaseMs = host.leaseMs ?? DEFAULT_LEASE_MS;
  const renew = () => {
    const at = now() + leaseMs;
    void activation
      .renewLease(at)
      .then(() => {
        if (host.wake !== undefined)
          void host.wake(activation.actorId, { at }).catch(() => undefined);
      })
      .catch(() => undefined);
  };
  const timer = setInterval(renew, Math.max(1, Math.floor(leaseMs / 3)));
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

function createParkingInboxTransport(
  activation: ActorActivation<SessionRecordHead>,
  sessionId: string,
  ports: {
    readonly observe: (seq: number) => void;
    readonly idle: () => boolean;
    readonly onIdle: (listener: () => void) => () => void;
  },
): SessionInboxTransport<InboxHook & { readonly controller: AbortController }> {
  const commandToken = sessionCommandHookToken(sessionId);
  const parking = new AbortController();
  const parked = () =>
    new TakenOverError(activation.actorId, activation.generation, activation.generation);
  return {
    open(token) {
      const controller = new AbortController();
      return {
        token,
        controller,
        async *[Symbol.asyncIterator]() {
          const aborted = new Promise<void>((resolve) =>
            controller.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          if (token !== commandToken) {
            await Promise.race([
              aborted,
              new Promise<void>((resolve) =>
                parking.signal.addEventListener("abort", () => resolve(), { once: true }),
              ),
            ]);
            if (parking.signal.aborted) throw parked();
            return;
          }
          let cursor = activation.consumedThrough;
          const arrived: ActorEnvelope[] = [];
          let signal: (() => void) | undefined;
          const notify = () => signal?.();
          const stopIdle = ports.onIdle(notify);
          const pump = (async () => {
            for await (const envelope of activation.watchInbox(cursor, controller.signal)) {
              arrived.push(envelope);
              notify();
            }
          })().catch(() => undefined);
          try {
            while (!controller.signal.aborted) {
              const envelope = arrived.shift();
              if (envelope !== undefined) {
                cursor = envelope.seq;
                ports.observe(envelope.seq);
                if (envelope.kind !== "boot") yield envelope.payload as SessionInboxPayload;
                continue;
              }
              if (ports.idle()) {
                const late = await activation.readInbox(cursor);
                if (late.length === 0) {
                  parking.abort();
                  throw parked();
                }
                continue;
              }
              await Promise.race([new Promise<void>((resolve) => (signal = resolve)), aborted]);
            }
          } finally {
            stopIdle();
            controller.abort();
            await pump;
          }
        },
      };
    },
    async confirm() {},
    async dispose(hook) {
      hook.controller.abort();
    },
    isTakenOver: (error) => error instanceof TakenOverError,
    ownerRunId: () => sessionId,
  };
}

function createActorTimeoutControls(host: ActorSessionHost, actorId: string, now: () => number) {
  let current:
    | { readonly control: SessionTimeoutControl; readonly deadline: () => number }
    | undefined;
  return {
    control(input: SessionTimeoutInput): SessionTimeoutControl | undefined {
      const { timeoutMs } = input;
      if (timeoutMs === false) return undefined;
      let lastActivityAt =
        input.deadline === undefined ? now() : input.deadline.getTime() - timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = () => lastActivityAt + timeoutMs;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => {
            void host.actors
              .deliver(actorId, {
                kind: "command",
                payload: { kind: "session-timeout", ownerRunId: input.sessionId },
              })
              .catch(() => undefined);
          },
          Math.min(2_147_483_647, Math.max(0, deadline() - now())),
        );
        timer.unref?.();
      };
      const control: SessionTimeoutControl = {
        getDeadline: () => new Date(deadline()),
        recordActivity() {
          lastActivityAt = now();
        },
        async start() {
          arm();
        },
        async handleTimerElapsed() {
          if (now() < deadline()) {
            arm();
            return "extended";
          }
          return "expired";
        },
        async dispose() {
          clearTimeout(timer);
        },
      };
      current = { control, deadline };
      return control;
    },
    deadline: () => current?.deadline(),
    dispose() {
      void current?.control.dispose();
    },
  };
}

function actorTurnHost(host: ActorSessionHost) {
  const { runs, stopLate } = stateOf(host);
  return {
    runTurnStep: turnStepOn({
      createRuntime: (config) => createActorRuntime(config, host),
      setAttributes: async () => {},
    }),
    dispatchRuns: dispatchCoordinationOn(runs.startRun),
    applyRunMessages: applyRunMessagesOn({
      recordRemoteBinding: async () => {
        throw new Error(
          "Remote agents need a deployment callback URL, which this host has none of.",
        );
      },
      stopLate,
    }),
  };
}

async function aliasHolder(host: ActorSessionHost, token: string): Promise<string | undefined> {
  const holder = (await host.actors.readState<AliasState>(aliasActorId(token)))?.state.sessionId;
  if (holder === undefined) return undefined;
  const session = await host.actors.readState(sessionActorId(holder));
  return session?.status === "completed" ? undefined : holder;
}

async function claimAlias(host: ActorSessionHost, token: string, sessionId: string): Promise<void> {
  await host.actors.activate<AliasState>(aliasActorId(token), async (alias) => {
    const holder = alias.state?.sessionId;
    if (holder !== undefined && holder !== sessionId) {
      const session = await host.actors.readState(sessionActorId(holder));
      if (session?.status !== "completed") throw createHookConflictError(token, holder);
    }
    await alias.checkpoint({ state: { sessionId }, consumedThrough: alias.consumedThrough });
  });
}

async function releaseAlias(
  host: ActorSessionHost,
  sessionId: string,
  token: string,
): Promise<void> {
  await host.actors.activate<AliasState>(aliasActorId(token), async (alias) => {
    if (alias.state?.sessionId !== sessionId) return;
    await alias.checkpoint({ state: {}, consumedThrough: alias.consumedThrough });
  });
}

async function deliverCommand<TCommand extends SessionCommand>(
  host: ActorSessionHost,
  sessionId: string,
  command: TCommand,
): Promise<SessionCommandResult<TCommand>> {
  const actorId = sessionActorId(sessionId);
  const snapshot = await host.actors.readState(actorId);
  if (snapshot?.status === "completed") {
    return inactiveCommandResult(command);
  }
  const identified = identifyCommand(command);
  await host.actors.deliver(actorId, { kind: "command", payload: identified });
  requestWake(host, actorId);
  return activeCommandResult(identified, sessionId) as SessionCommandResult<TCommand>;
}

export function createActorRuntime(config: SessionRuntimeConfig, host: ActorSessionHost): Runtime {
  const hostState = stateOf(host);
  if (
    config.agent !== undefined &&
    config.agent.reference.kind === "runtime" &&
    !hostState.heldAgents.has(config.agent)
  ) {
    holdSessionAgent(config.agent);
    hostState.heldAgents.add(config.agent);
  }
  hostState.defaultConfig ??= config;
  return {
    async createSession(input: RunInput): Promise<RunHandle> {
      const prepared = await prepareInitialEntry(config, input);
      const sessionId = `session_${createUlid()}`;
      hostState.configs.set(sessionId, config);
      const token = input.continuationToken;
      if (token !== undefined) {
        try {
          await claimAlias(host, token, sessionId);
        } catch (error) {
          const holder = await aliasHolder(host, token);
          if (holder === undefined) throw error;
          if (prepared.entry.continuationConflictCommand !== undefined) {
            await deliverCommand(host, holder, prepared.entry.continuationConflictCommand);
          }
          ensureLineStore(host, holder);
          return {
            claimedContinuation: false,
            events: readSessionEventStream(holder),
            sessionId: holder,
          };
        }
      }
      ensureLineStore(host, sessionId);
      const boot: BootEnvelope = { sessionId, entry: prepared.entry };
      await host.actors.deliver(sessionActorId(sessionId), { kind: "boot", payload: boot });
      requestWake(host, sessionActorId(sessionId));
      const delivery = prepared.input.delivery;
      let events: ReadableStream | undefined;
      return {
        get events() {
          return (events ??= readSessionEventStream(sessionId));
        },
        sessionId,
        ...(delivery !== undefined && { deliveryId: delivery.deliveryId }),
      };
    },

    async dispatchContinuation<TCommand extends SessionCommand>(
      input: DispatchContinuationInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      if (input.command.kind === "prewarm") {
        return { status: "unsupported" } as SessionCommandResult<TCommand>;
      }
      const sessionId = await aliasHolder(host, input.continuationToken);
      if (sessionId === undefined) {
        return { status: "no_active_session" } as SessionCommandResult<TCommand>;
      }
      return await deliverCommand(host, sessionId, input.command);
    },

    async dispatchSession<TCommand extends SessionCommand>(
      input: DispatchSessionInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      const session = await host.actors.readState(sessionActorId(input.sessionId));
      if (input.command.kind === "prewarm") {
        const status =
          session !== undefined && session.status !== "completed" ? "ready" : "no_active_session";
        return { status } as SessionCommandResult<TCommand>;
      }
      if (session?.status === "completed") {
        return { status: "no_active_session" } as SessionCommandResult<TCommand>;
      }
      return await deliverCommand(host, input.sessionId, input.command);
    },

    async resolveContinuation(continuationToken) {
      const sessionId = await aliasHolder(host, continuationToken);
      return sessionId === undefined ? undefined : { sessionId };
    },

    async getEventStream(sessionId, options) {
      ensureLineStore(host, sessionId);
      return options?.follow === false
        ? readSessionEventHistory(sessionId, options.startIndex, options.signal)
        : readSessionEventStream(sessionId, options?.startIndex, options?.signal);
    },

    async getLineStream(sessionId, options) {
      ensureLineStore(host, sessionId);
      return options?.follow === false
        ? readSessionRecordHistory(sessionId, options.startIndex, options.tailIndex)
        : readSessionRecords(sessionId, options?.startIndex);
    },

    async getStreamTailIndex(sessionId) {
      ensureLineStore(host, sessionId);
      return await readSessionStreamTailIndex(sessionId);
    },

    async readChildBinding(parentSessionId, childSessionId) {
      return await readRemoteChildBinding(parentSessionId, childSessionId);
    },
  };
}
