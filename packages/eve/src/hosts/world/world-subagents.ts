import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { contextStorage } from "#context/container.js";
import { mergeCoreHost } from "#context/core-host.js";
import { SessionIdKey } from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import {
  bindCoreAgentStepLifecycle,
  composeModelResolver,
  coreAgentStepLifecycleOf,
  createCoreAgent,
  type CoreAgentInput,
  type CoreModelResolver,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { readRemoteChildBinding, type RemoteChildBinding } from "#execution/child-binding.js";
import { LiveStepScopeKey } from "#execution/core/step-session.js";
import { storedProjection } from "#harness/session-machine/view.js";
import {
  addUsage,
  createChildSessionsHost,
  positiveUsageOf,
  readChildSessionsState,
  rootSessionIdOf,
  SUBAGENT_SESSION_MARKER,
  subtractUsage,
  withSubagentTasks,
  type CoreActorRuntime,
  type SubagentTaskRef,
} from "#hosts/fenced/child-sessions.js";
import type { SessionRecord } from "#hosts/fenced/session-record.js";
import type { TokenUsage } from "#shared/token-usage.js";
import {
  CHILD_CUTOFF_MARGIN_MS,
  createWorldActorRuntime,
  isWakeInput,
  type WorldActorConfig,
  type WorldActorRuntime,
  type WorldDriveLimits,
  type WorldDriveOptions,
} from "./world-actor.js";

const log = createLogger("execution.world-subagents");

const unchargedUsageCollectors = new WeakMap<
  object,
  (ownerId: string, visited: Set<string>) => Promise<TokenUsage | undefined>
>();

export type WorldAgentOptions = Omit<
  WorldActorConfig,
  "harness" | "resolveModel" | "onDetachedSettled"
> & {
  readonly resolveModel?: CoreModelResolver;
};

export type WorldAgentRuntime = WorldActorRuntime &
  CoreActorRuntime & {
    readChildBinding(
      sessionId: string,
      childSessionId: string,
    ): Promise<RemoteChildBinding | undefined>;
  };

const isEnded = (record: SessionRecord | undefined) =>
  record?.state !== undefined && storedProjection(record.state).view.session.status === "ended";

async function lookupWorldChildBinding(
  sessionId: string,
  childSessionId: string,
  records: (sessionId: string) => Promise<SessionRecord | undefined>,
  runIdOf?: (sessionId: string) => Promise<string | undefined>,
): Promise<RemoteChildBinding | undefined> {
  const direct = await readRemoteChildBinding(sessionId, childSessionId);
  if (direct !== undefined) return direct;
  const runId = await runIdOf?.(sessionId);
  if (runId !== undefined && runId !== sessionId) {
    const byRun = await readRemoteChildBinding(runId, childSessionId);
    if (byRun !== undefined) return byRun;
  }
  const record = await records(sessionId);
  const children = readChildSessionsState(record?.state);
  for (const child of Object.values(children)) {
    if (child.childSessionId !== childSessionId) continue;
    const meta = child.metadata;
    if (
      meta !== undefined &&
      typeof meta.callId === "string" &&
      typeof meta.name === "string" &&
      typeof meta.streamPath === "string" &&
      typeof meta.url === "string"
    ) {
      return {
        callId: meta.callId,
        childSessionId,
        ...(meta.dynamicBinding !== undefined && { dynamicBinding: meta.dynamicBinding }),
        ...(typeof meta.earlierProtocol === "number" && {
          earlierProtocol: meta.earlierProtocol,
        }),
        name: meta.name,
        ...(typeof meta.resolverId === "string" && { resolverId: meta.resolverId }),
        streamPath: meta.streamPath,
        url: meta.url,
      };
    }
  }
  return undefined;
}

export function createWorldChildSessionsHost(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options: WorldAgentOptions,
  records: (sessionId: string) => Promise<SessionRecord | undefined>,
  limits: (sessionId: string) => WorldDriveLimits | undefined = () => undefined,
  parentApproval?: Approval,
  runIdOf?: (sessionId: string) => Promise<string | undefined>,
) {
  const { continuations: _parentOnly, ...childOptions } = options;
  const host = createChildSessionsHost(subagents, {
    baseRoute: options.route ?? [],
    child(target, definition, route) {
      const approval = combineApproval(parentApproval, definition.approval);
      const childDef = bindCoreAgentStepLifecycle(
        {
          ...definition,
          ...(approval && { approval }),
          id: definition.id ?? target,
          name: definition.name ?? target,
        },
        coreAgentStepLifecycleOf(definition),
      );
      return createWorldAgentRuntime(childDef, { ...childOptions, route });
    },
    childDriveOptions(parentSessionId, abortSignal): WorldDriveOptions {
      const parentCutoff = limits(parentSessionId)?.cutoffAt;
      const cap = parentCutoff === undefined ? undefined : parentCutoff - CHILD_CUTOFF_MARGIN_MS;
      return { abortSignal, ...(cap !== undefined && { cutoffAt: cap, deadlineAt: cap }) };
    },
    history: (child, childSessionId) => (child as WorldAgentRuntime).history(childSessionId),
    now: options.now,
    parentRecord: records,
  });
  return {
    ...host,
    readChildBinding: (sessionId: string, childSessionId: string) =>
      lookupWorldChildBinding(sessionId, childSessionId, records, runIdOf),
  };
}

export function createWorldAgentRuntime(
  agent: CoreAgentInput,
  options: WorldAgentOptions,
): WorldAgentRuntime {
  const core = createCoreAgent(agent);
  const route = options.route ?? [];
  let base!: WorldActorRuntime;
  const { channelHost: _childChannelHost, ...subagentOptions } = options;
  const sessionsHost = createWorldChildSessionsHost(
    agent.subagents ?? {},
    subagentOptions,
    (sessionId) => base.getRecord(sessionId),
    (sessionId) => base.driveLimits(sessionId),
    agent.approval,
    (sessionId) => base.runIdOf(sessionId),
  );
  const callerExternalUsage = options.externalUsage;
  const collectUnchargedWorldUsage = async (
    ownerId: string,
    visited: Set<string>,
  ): Promise<TokenUsage | undefined> => {
    if (visited.has(ownerId)) return undefined;
    visited.add(ownerId);
    const activeCtx = contextStorage.getStore();
    const liveState =
      activeCtx?.get(SessionIdKey) === ownerId
        ? activeCtx.get(LiveStepScopeKey)?.store.session().state
        : undefined;
    const children = readChildSessionsState(liveState ?? (await base.getRecord(ownerId))?.state);
    let total: TokenUsage | undefined;
    for (const rec of Object.values(children)) {
      const child = sessionsHost.subagent(rec.target) ?? sessionsHost.dynamicTarget(rec.target);
      if (!child) continue;
      const childRecord = await child.getRecord(rec.childSessionId);
      total = addUsage(total, subtractUsage(positiveUsageOf(childRecord), rec.chargedUsage));
      total = addUsage(
        total,
        await unchargedUsageCollectors.get(child)?.(rec.childSessionId, visited),
      );
    }
    return total;
  };
  const externalUsage: WorldActorConfig["externalUsage"] = async (sid) =>
    addUsage(await callerExternalUsage?.(sid), await collectUnchargedWorldUsage(sid, new Set()));

  let stopIfEnded: (sessionId: string) => Promise<void> = async () => undefined;
  const boundStepLifecycle = coreAgentStepLifecycleOf(agent);
  const hostPorts = mergeCoreHost(options.hostPorts ?? {}, {
    host: {
      sessions: sessionsHost,
      ...(boundStepLifecycle !== undefined && { stepLifecycle: boundStepLifecycle }),
    },
  });
  base = createWorldActorRuntime({
    ...options,
    ...(core.actorName !== undefined && { actorName: core.actorName }),
    agentIdentity: core.agentIdentity,
    cacheScope: core.cacheScope,
    ...(options.continuations !== undefined && { continuations: options.continuations }),
    ...(core.defaultSettings !== undefined && { defaultSettings: core.defaultSettings }),
    ...(core.eagerToolExecution === true && { eagerToolExecution: true }),
    externalUsage,
    harness: core.harness,
    hostPorts,
    onDetachedSettled: async (result) => {
      if (result.exit?.kind === "ended") await stopIfEnded(result.sessionId);
    },
    resolveModel: composeModelResolver(core.resolveModel, options.resolveModel),
    rootSessionIdOf: options.rootSessionIdOf ?? rootSessionIdOf,
    ...(core.sessionUsageLimit !== undefined && { sessionUsageLimit: core.sessionUsageLimit }),
  });

  const tasksOf = async (sessionId: string): Promise<readonly SubagentTaskRef[]> => {
    const record = await base.getRecord(sessionId);
    if (!record) return [];
    const refs: SubagentTaskRef[] = [];
    for (const [taskId, rec] of Object.entries(readChildSessionsState(record.state))) {
      if (rec.closed) continue;
      const child = sessionsHost.subagent(rec.target) ?? sessionsHost.dynamicTarget(rec.target);
      if (child) {
        refs.push({
          child,
          childSessionId: rec.childSessionId,
          ownerId: sessionId,
          relayApprovals: rec.relayApprovals,
          taskId,
        });
      }
    }
    return refs;
  };

  const wrapped = withSubagentTasks(base, {
    now: options.now,
    rootOf: async (id) => id.split(SUBAGENT_SESSION_MARKER)[0],
    subagent: (target) => sessionsHost.subagent(target) ?? sessionsHost.dynamicTarget(target),
    subagentRuntime: route.length > 0,
    tasksOf,
  });
  stopIfEnded = async (sessionId) => {
    const record = await base.getRecord(sessionId).catch(() => undefined);
    if (isEnded(record) && Object.keys(readChildSessionsState(record?.state)).length > 0) {
      await wrapped.stopTasks(sessionId);
    }
  };
  const self: WorldAgentRuntime = {
    ...wrapped,
    async cancel(sessionId, cancelOptions) {
      let matched = false;
      const result = await base.cancel(sessionId, {
        ...cancelOptions,
        onMatch: () => {
          matched = true;
          cancelOptions?.onMatch?.();
        },
      });
      if (matched) await wrapped.stopTasks(sessionId);
      return result;
    },
    async end(sessionId, reason, endOptions) {
      await wrapped.stopTasks(sessionId);
      return base.end(sessionId, reason, endOptions);
    },
    async handleQueueMessage(message, meta, driveOptions) {
      const input = (message as { readonly input?: unknown } | null)?.input;
      const next = isWakeInput(input) ? input.route?.[route.length] : undefined;
      if (next === undefined) {
        const result = await base.handleQueueMessage(message, meta, driveOptions);
        if (isWakeInput(input) && input.agentKey === options.agentKey) {
          await stopIfEnded(input.sessionId);
        }
        return result;
      }
      const child = (sessionsHost.subagent(next) ?? sessionsHost.dynamicTarget(next)) as
        | WorldAgentRuntime
        | undefined;
      if (!child) {
        log.warn("dropped a WorldActor queue message for an unknown subagent", {
          route: isWakeInput(input) ? input.route : undefined,
        });
        return undefined;
      }
      return child.handleQueueMessage(message, meta, driveOptions);
    },
    readChildBinding: (sessionId, childSessionId) =>
      sessionsHost.readChildBinding(sessionId, childSessionId),
    registerQueueHandler: (handler = (message, meta) => self.handleQueueMessage(message, meta)) =>
      base.registerQueueHandler(handler),
  };
  unchargedUsageCollectors.set(self, collectUnchargedWorldUsage);
  return self;
}
