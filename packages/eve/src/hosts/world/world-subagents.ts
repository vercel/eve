import type { ApprovalPolicy } from "#approval/definition.js";
import { contextStorage } from "#context/container.js";
import { mergeCoreHost } from "#context/core-host.js";
import { ContextKey } from "#context/key.js";
import { SessionIdKey } from "#context/keys.js";
import {
  composeModelResolver,
  coreAgentStepLifecycleOf,
  createCoreAgent,
  type CoreAgentInput,
  type CoreModelResolver,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createLogger } from "#context/logging.js";
import { isObject } from "#shared/guards.js";
import {
  childIdOf,
  CORE_SUBAGENT_CONTINUATION_KIND,
  createSubagentDriver,
  positiveUsageOf,
  SUBAGENT_SESSION_MARKER,
  withSubagentTasks,
  type CoreActorRuntime,
  type CoreSubagentDriver,
  type CoreTask,
  type SubagentTaskRef,
} from "#embed/core-subagents.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type { SessionRecord } from "#hosts/fenced/session-record.js";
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

const TASKS_KEY = new ContextKey<Record<string, CoreTask>>("eve.worldTasks");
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

export type WorldAgentRuntime = WorldActorRuntime & CoreActorRuntime;

const tasksIn = (record: SessionRecord | undefined): Readonly<Record<string, CoreTask>> =>
  (record?.harnessState?.[TASKS_KEY.name] as Record<string, CoreTask> | undefined) ?? {};

const isEnded = (record: SessionRecord | undefined) =>
  record?.state !== undefined && storedProjection(record.state).view.session.status === "ended";

const rootSessionIdOf = (sessionId: string): string | undefined => {
  const index = sessionId.indexOf(SUBAGENT_SESSION_MARKER);
  return index > 0 ? sessionId.slice(0, index) : undefined;
};

const USAGE_KEYS = ["cacheReadTokens", "cacheWriteTokens", "inputTokens", "outputTokens"] as const;

function subtractUsage(
  total: TokenUsage | undefined,
  charged: TokenUsage | undefined,
): TokenUsage | undefined {
  if (total === undefined) return undefined;
  const out: TokenUsage = {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  let any = false;
  for (const key of USAGE_KEYS) {
    const val = Math.max(0, total[key] - (charged?.[key] ?? 0));
    out[key] = val;
    if (val > 0) any = true;
  }
  const costUsd =
    total.costUsd === undefined ? undefined : Math.max(0, total.costUsd - (charged?.costUsd ?? 0));
  if (costUsd !== undefined) {
    out.costUsd = costUsd;
    if (costUsd > 0) any = true;
  }
  return any ? out : undefined;
}

function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const out: TokenUsage = {
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  for (const key of USAGE_KEYS) out[key] = a[key] + b[key];
  if (a.costUsd !== undefined || b.costUsd !== undefined) {
    out.costUsd = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  }
  return out;
}

export function createWorldSubagentDriver(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options: WorldAgentOptions,
  records: (sessionId: string) => Promise<SessionRecord | undefined>,
  limits: (sessionId: string) => WorldDriveLimits | undefined = () => undefined,
  parentApproval?: ApprovalPolicy,
): CoreSubagentDriver {
  const { continuations: _parentOnly, ...childOptions } = options;
  const activeContext = (sessionId: string) => {
    const ctx = contextStorage.getStore();
    return ctx !== undefined && ctx.get(SessionIdKey) === sessionId ? ctx : undefined;
  };
  return createSubagentDriver(
    subagents,
    {
      child: (_target, definition, route) =>
        createWorldAgentRuntime(definition, { ...childOptions, route }),
      childDriveOptions(parentSessionId, abortSignal): WorldDriveOptions {
        const parentCutoff = limits(parentSessionId)?.cutoffAt;
        const cap = parentCutoff === undefined ? undefined : parentCutoff - CHILD_CUTOFF_MARGIN_MS;
        return { abortSignal, ...(cap !== undefined && { cutoffAt: cap, deadlineAt: cap }) };
      },
      history: (child, childSessionId) => (child as WorldAgentRuntime).history(childSessionId),
      now: options.now,
      parentRecord: records,
      async readTasks(sessionId) {
        const ctx = activeContext(sessionId);
        return ctx === undefined ? tasksIn(await records(sessionId)) : (ctx.get(TASKS_KEY) ?? {});
      },
      async writeTask(sessionId, id, task) {
        const ctx = activeContext(sessionId);
        if (ctx === undefined) {
          throw new Error(
            `Cannot record background task "${id}" for session "${sessionId}" outside its running step; WorldActor keeps the task table in the parent's checkpoint.`,
          );
        }
        ctx.set(TASKS_KEY, (current) => ({ ...current, [id]: task }));
      },
    },
    options.route ?? [],
    parentApproval,
  );
}

export function createWorldAgentRuntime(
  agent: CoreAgentInput,
  options: WorldAgentOptions,
): WorldAgentRuntime {
  const core = createCoreAgent(agent);
  const continuations: ContinuationDriver[] = [...(options.continuations ?? [])];
  const route = options.route ?? [];
  let base!: WorldActorRuntime;
  const { channelHost: _childChannelHost, ...subagentOptions } = options;
  const driver =
    agent.subagents !== undefined && Object.keys(agent.subagents).length > 0
      ? createWorldSubagentDriver(
          agent.subagents,
          subagentOptions,
          (sessionId) => base.getRecord(sessionId),
          (sessionId) => base.driveLimits(sessionId),
          agent.approval,
        )
      : undefined;
  if (driver !== undefined) continuations.push(driver);
  const callerExternalUsage = options.externalUsage;
  const collectUnchargedWorldUsage = async (
    ownerId: string,
    visited: Set<string>,
  ): Promise<TokenUsage | undefined> => {
    if (driver === undefined || visited.has(ownerId)) return undefined;
    visited.add(ownerId);
    const activeCtx = contextStorage.getStore();
    const liveTasks =
      activeCtx !== undefined && activeCtx.get(SessionIdKey) === ownerId
        ? activeCtx.get(TASKS_KEY)
        : undefined;
    const tasks = liveTasks ?? tasksIn(await base.getRecord(ownerId));
    let total: TokenUsage | undefined;
    for (const [id, task] of Object.entries(tasks)) {
      const child = driver.subagent(task.target);
      if (child === undefined) continue;
      const childSessionId = task.childSessionId ?? childIdOf(ownerId, id);
      const childRecord = await child.getRecord(childSessionId);
      const delta = subtractUsage(positiveUsageOf(childRecord), task.chargedUsage);
      total = addUsage(total, delta);
      const nested = await unchargedUsageCollectors.get(child)?.(childSessionId, visited);
      total = addUsage(total, nested);
    }
    return total;
  };
  const externalUsage =
    driver === undefined
      ? callerExternalUsage
      : async (sid: string): Promise<TokenUsage | undefined> => {
          const [caller, children] = await Promise.all([
            callerExternalUsage?.(sid),
            collectUnchargedWorldUsage(sid, new Set()),
          ]);
          return addUsage(caller, children);
        };
  let stopIfEnded: (sessionId: string) => Promise<void> = async () => undefined;
  const boundStepLifecycle = coreAgentStepLifecycleOf(agent);
  const hostPorts =
    boundStepLifecycle === undefined
      ? options.hostPorts
      : mergeCoreHost(options.hostPorts ?? {}, { host: { stepLifecycle: boundStepLifecycle } });
  base = createWorldActorRuntime({
    ...options,
    ...(core.actorName !== undefined && { actorName: core.actorName }),
    agentIdentity: core.agentIdentity,
    cacheScope: core.cacheScope,
    continuations,
    ...(core.defaultSettings !== undefined && { defaultSettings: core.defaultSettings }),
    ...(core.eagerToolExecution === true && { eagerToolExecution: true }),
    ...(externalUsage !== undefined && { externalUsage }),
    harness: core.harness,
    ...(hostPorts !== undefined && { hostPorts }),
    onDetachedSettled: async (result) => {
      if (result.exit?.kind === "ended") await stopIfEnded(result.sessionId);
    },
    resolveModel: composeModelResolver(core.resolveModel, options.resolveModel),
    rootSessionIdOf: options.rootSessionIdOf ?? rootSessionIdOf,
    ...(core.sessionUsageLimit !== undefined && { sessionUsageLimit: core.sessionUsageLimit }),
  });
  if (driver === undefined) {
    return withSubagentTasks(base, {
      now: options.now,
      rootOf: async (id) => id,
      subagentRuntime: route.length > 0,
      tasksOf: async () => [],
    });
  }

  const tasksOf = async (sessionId: string): Promise<readonly SubagentTaskRef[]> => {
    const record = await base.getRecord(sessionId);
    if (record === undefined) return [];
    const refs: SubagentTaskRef[] = [];
    const seen = new Set<string>();
    const add = (target: string, childSessionId: string, taskId: string) => {
      const child = driver.subagent(target);
      if (child === undefined || seen.has(childSessionId)) return;
      seen.add(childSessionId);
      refs.push({ child, childSessionId, ownerId: sessionId, taskId });
    };
    for (const [id, task] of Object.entries(tasksIn(record))) {
      add(task.target, task.childSessionId ?? childIdOf(sessionId, id), id);
    }
    const open = sessionView(storedProjection(record.state), record.state).turn.continuations;
    for (const entry of open ?? []) {
      const state = isObject(entry.state) ? entry.state : undefined;
      if (entry.kind !== CORE_SUBAGENT_CONTINUATION_KIND || typeof state?.target !== "string") {
        continue;
      }
      add(
        state.target,
        typeof state.childSessionId === "string" && state.childSessionId.length > 0
          ? state.childSessionId
          : childIdOf(sessionId, entry.callId),
        entry.callId,
      );
    }
    return refs;
  };

  const wrapped = withSubagentTasks(base, {
    now: options.now,
    rootOf: async (id) => id.split(SUBAGENT_SESSION_MARKER)[0],
    subagent: (target) => driver.subagent(target),
    subagentRuntime: route.length > 0,
    tasksOf,
  });
  stopIfEnded = async (sessionId) => {
    const record = await base.getRecord(sessionId);
    if (isEnded(record) && Object.keys(tasksIn(record)).length > 0) {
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
    async end(sessionId, reason) {
      await wrapped.stopTasks(sessionId);
      return base.end(sessionId, reason);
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
      const child = driver.subagent(next) as WorldAgentRuntime | undefined;
      if (child === undefined) {
        log.warn("dropped a WorldActor queue message for an unknown subagent", {
          route: isWakeInput(input) ? input.route : undefined,
        });
        return undefined;
      }
      return child.handleQueueMessage(message, meta, driveOptions);
    },
    registerQueueHandler: (handler = (message, meta) => self.handleQueueMessage(message, meta)) =>
      base.registerQueueHandler(handler),
  };
  unchargedUsageCollectors.set(self, collectUnchargedWorldUsage);
  return self;
}
