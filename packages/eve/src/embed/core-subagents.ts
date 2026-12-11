import type { ToolResultPart } from "ai";

import { contextStorage, withoutActiveContextScope } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import {
  CORE_SUBAGENT_TOOL_NAME,
  CORE_TASK_CANCEL_TOOL_NAME,
  CORE_TASK_WAIT_TOOL_NAME,
  createCoreAgent,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import {
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  type ContinuationDriver,
} from "#execution/core/continuation-driver.js";
import type { HostPorts } from "#context/core-host.js";
import {
  answerOf,
  asksAbout,
  inspectHooked,
  openAsks,
  settleAsks,
  standingAnswer,
  withdrawAsks,
} from "#hosts/fenced/asks.js";
import {
  createBuiltinDurableDriver,
  extractBuiltinDurableBodies,
} from "#hosts/fenced/durable-tools.js";
import {
  createFencedActorRuntime,
  type ActorDeliverResult,
  type FencedActorConfig,
  type FencedActorRuntime,
} from "#hosts/fenced/fenced-actor.js";
import {
  isSessionDue,
  loadHistoryChunks,
  parseSessionRecord,
  sessionStorageKey,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { parkSession, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { resolveAssistantStepText, type HarnessModelMessage } from "#harness/messages.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { StepResult } from "#harness/types.js";
import { createLogger } from "#context/logging.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { askedCall, openRequests } from "#protocol/session-projection/reader.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";

export const CORE_SUBAGENT_CONTINUATION_KIND = "core-subagent";

const log = createLogger("execution.core-subagents");

const CANCELLED = "The subagent call was cancelled before it finished.";
const FAILED = "Subagent failed.";
export const SUBAGENT_SESSION_MARKER = "::sub::";
export const childIdOf = (parentId: string, callId: string) =>
  `${parentId}${SUBAGENT_SESSION_MARKER}${callId}`;
const rootSessionIdOf = (sessionId: string): string | undefined => {
  const index = sessionId.indexOf(SUBAGENT_SESSION_MARKER);
  return index > 0 ? sessionId.slice(0, index) : undefined;
};
export const positiveUsageOf = (record: SessionRecord | undefined): TokenUsage | undefined => {
  const u = record?.state ? storedProjection(record.state).view.usage.total : undefined;
  return u && Object.values(u).some((n) => typeof n === "number" && n > 0) ? u : undefined;
};
function subtractUsage(
  total: TokenUsage | undefined,
  charged: TokenUsage | undefined,
): TokenUsage | undefined {
  if (total === undefined) return undefined;
  const cacheReadTokens = Math.max(0, total.cacheReadTokens - (charged?.cacheReadTokens ?? 0));
  const cacheWriteTokens = Math.max(0, total.cacheWriteTokens - (charged?.cacheWriteTokens ?? 0));
  const inputTokens = Math.max(0, total.inputTokens - (charged?.inputTokens ?? 0));
  const outputTokens = Math.max(0, total.outputTokens - (charged?.outputTokens ?? 0));
  const costUsd =
    total.costUsd === undefined ? undefined : Math.max(0, total.costUsd - (charged?.costUsd ?? 0));
  if (
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    inputTokens === 0 &&
    outputTokens === 0 &&
    (costUsd === undefined || costUsd === 0)
  ) {
    return undefined;
  }
  return {
    cacheReadTokens,
    cacheWriteTokens,
    ...(costUsd !== undefined && { costUsd }),
    inputTokens,
    outputTokens,
  };
}
function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const costUsd =
    a.costUsd !== undefined || b.costUsd !== undefined
      ? (a.costUsd ?? 0) + (b.costUsd ?? 0)
      : undefined;
  return {
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    ...(costUsd !== undefined && { costUsd }),
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}
const err = (value: string): ToolResultPart["output"] => ({ type: "error-text", value });
const text = (value: string): ToolResultPart["output"] => ({ type: "text", value });
const tasksKey = (sessionId: string) => `tasks:${sessionId}`;

export interface CoreSubagentDriverOptions {
  readonly storage: SessionStorage;
  readonly capabilities?: FencedActorConfig["capabilities"];
  readonly hostPorts?: HostPorts;
  readonly leaseMs?: number;
  readonly lines?: FencedActorConfig["lines"];
  readonly now?: () => number;
  readonly onEvent?: FencedActorConfig["onEvent"];
}

export interface CorePendingRequest {
  readonly row: InteractionRow;
  readonly runtime: CoreActorRuntime;
  readonly sessionId: string;
  readonly targetInteractionId?: string;
}

export interface CoreActorRuntime extends FencedActorRuntime {
  pending(sessionId: string): Promise<readonly CorePendingRequest[]>;
  stopTasks(sessionId: string): Promise<boolean>;
  subagent?(target: string): CoreActorRuntime | undefined;
  wakeTasks(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult | undefined>;
}

export interface CoreSubagentDriver extends ContinuationDriver {
  subagent(target: string): CoreActorRuntime | undefined;
}

export interface CoreTask {
  readonly chargedUsage?: TokenUsage;
  readonly childSessionId?: string;
  readonly deliveryId?: string;
  readonly error?: string;
  readonly prompt: string;
  readonly route?: readonly string[];
  readonly target: string;
  readonly collected?: true;
}

export interface SubagentHost {
  readonly now?: () => number;
  readTasks(sessionId: string): Promise<Readonly<Record<string, CoreTask>>>;
  writeTask(sessionId: string, id: string, task: CoreTask): Promise<void>;
  parentRecord(sessionId: string): Promise<SessionRecord | undefined>;
  childDriveOptions?(
    parentSessionId: string,
    abortSignal: AbortSignal | undefined,
  ): { readonly abortSignal?: AbortSignal };
  history(
    child: CoreActorRuntime,
    childSessionId: string,
    record: SessionRecord,
  ): Promise<readonly HarnessModelMessage[]>;
  child(target: string, definition: CoreAgentInput, route: readonly string[]): CoreActorRuntime;
}

export interface SubagentTaskRef {
  readonly child: CoreActorRuntime;
  readonly childSessionId: string;
  readonly ownerId: string;
  readonly taskId: string;
}

interface SubagentCallState {
  readonly childSessionId?: string;
  readonly interactionIds?: readonly string[];
}

type SubagentState =
  | (SubagentCallState & { readonly op: "cancel" | "wait"; readonly taskId: string })
  | (SubagentCallState & {
      readonly background?: true;
      readonly op?: undefined;
      readonly prompt: string;
      readonly target: string;
      readonly turnId?: string;
    });

const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number";
const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(isString);
const optional = <T>(value: unknown, is: (candidate: unknown) => candidate is T) =>
  value === undefined || is(value);
const optionalTrue = (value: unknown) => value === undefined || value === true;

const isTokenUsage = (value: unknown): value is TokenUsage =>
  isObject(value) &&
  isNumber(value.cacheReadTokens) &&
  isNumber(value.cacheWriteTokens) &&
  isNumber(value.inputTokens) &&
  isNumber(value.outputTokens) &&
  optional(value.costUsd, isNumber);

const isCoreTask = (value: unknown): value is CoreTask =>
  isObject(value) &&
  isString(value.prompt) &&
  isString(value.target) &&
  optional(value.chargedUsage, isTokenUsage) &&
  optional(value.childSessionId, isString) &&
  optional(value.deliveryId, isString) &&
  optional(value.error, isString) &&
  optional(value.route, isStringArray) &&
  optionalTrue(value.collected);

function parseCoreTasks(raw: string, sessionId: string): Readonly<Record<string, CoreTask>> {
  const parsed: unknown = JSON.parse(raw);
  if (!isObject(parsed)) throw new Error(`Invalid task table for session "${sessionId}".`);
  return Object.fromEntries(
    Object.entries(parsed).map(([id, task]) => {
      if (!isCoreTask(task)) throw new Error(`Invalid task "${id}" for session "${sessionId}".`);
      return [id, task];
    }),
  );
}

const isSubagentState = (raw: unknown): raw is SubagentState =>
  isObject(raw) &&
  optional(raw.childSessionId, isString) &&
  optional(raw.interactionIds, isStringArray) &&
  (raw.op === "cancel" || raw.op === "wait"
    ? isString(raw.taskId)
    : raw.op === undefined &&
      isString(raw.prompt) &&
      isString(raw.target) &&
      optional(raw.turnId, isString) &&
      optionalTrue(raw.background));

const parseSubagentState = (raw: unknown): SubagentState | undefined =>
  isSubagentState(raw) ? raw : undefined;

const childRouteOf = new WeakMap<CoreSubagentDriverOptions, readonly string[]>();

async function readTasks(storage: SessionStorage, sessionId: string) {
  const entry = await storage.get(tasksKey(sessionId));
  return {
    tasks: entry === undefined ? {} : parseCoreTasks(entry.value, sessionId),
    version: entry?.version ?? null,
  };
}

async function writeTask(storage: SessionStorage, sessionId: string, id: string, task: CoreTask) {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const { tasks, version } = await readTasks(storage, sessionId);
    const next = JSON.stringify({ ...tasks, [id]: task });
    if ((await storage.cas(tasksKey(sessionId), version, next)).ok) return;
  }
  throw new Error(`Failed to record task "${id}" for session "${sessionId}".`);
}

const isRecordEnded = (record: SessionRecord | undefined) =>
  record !== undefined && storedProjection(record.state).view.session.status === "ended";

const isRecordDue = (record: SessionRecord | undefined, at: number) =>
  record !== undefined && !isRecordEnded(record) && isSessionDue(record, at);

async function backgroundRootOf(
  storage: SessionStorage,
  sessionId: string,
): Promise<string | undefined> {
  if (!sessionId.includes(SUBAGENT_SESSION_MARKER)) return sessionId;
  const split = sessionId.lastIndexOf(SUBAGENT_SESSION_MARKER);
  const owner = sessionId.slice(0, split);
  const taskId = sessionId.slice(split + SUBAGENT_SESSION_MARKER.length);
  const { tasks } = await readTasks(storage, owner);
  if (
    tasks[taskId] === undefined &&
    !Object.values(tasks).some((task) => task.childSessionId === sessionId)
  ) {
    return undefined;
  }
  let root = owner;
  while (root.includes(SUBAGENT_SESSION_MARKER)) {
    root = root.slice(0, root.lastIndexOf(SUBAGENT_SESSION_MARKER));
  }
  return root;
}

async function readRecordDirect(
  storage: SessionStorage,
  sessionId: string,
): Promise<SessionRecord | undefined> {
  const entry = await storage.get(sessionStorageKey(sessionId));
  return entry === undefined ? undefined : parseSessionRecord(entry.value);
}

async function unchargedTaskUsage(
  storage: SessionStorage,
  sessionId: string,
): Promise<TokenUsage | undefined> {
  const directPrefix = tasksKey(sessionId);
  const nestedPrefix = `${directPrefix}${SUBAGENT_SESSION_MARKER}`;
  const keys = (await storage.list(directPrefix)).filter(
    (key) => key === directPrefix || key.startsWith(nestedPrefix),
  );
  let total: TokenUsage | undefined;
  for (const key of keys) {
    const ownerId = key.slice("tasks:".length);
    const { tasks } = await readTasks(storage, ownerId);
    for (const [id, task] of Object.entries(tasks)) {
      const childSessionId = task.childSessionId ?? childIdOf(ownerId, id);
      const childTotal = positiveUsageOf(await readRecordDirect(storage, childSessionId));
      const delta = subtractUsage(childTotal, task.chargedUsage);
      total = addUsage(total, delta);
    }
  }
  return total;
}

async function stopChild(
  child: CoreActorRuntime,
  childSessionId: string,
  ownerContext?: unknown,
): Promise<boolean> {
  const stop = async (): Promise<boolean> => {
    const nestedStopped = await child.stopTasks(childSessionId);
    const record = await child.getRecord(childSessionId);
    if (
      record !== undefined &&
      (record.pendingInputs.length > 0 ||
        record.ownerId !== undefined ||
        activeTurnIdOf(storedProjection(record.state)) !== undefined)
    ) {
      const cancelled = await child.cancel(childSessionId);
      if (cancelled?.status === "running") return false;
    }
    return nestedStopped;
  };
  return ownerContext !== undefined ? await withoutActiveContextScope(stop, ownerContext) : await stop();
}

const untilSettledOrAborted = (work: Promise<unknown>, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    void work.finally(resolve);
    if (signal?.aborted === true) resolve();
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });

async function childOutputOf(
  history: (record: SessionRecord) => Promise<readonly HarnessModelMessage[]>,
  delivered: ActorDeliverResult,
  record: SessionRecord | undefined,
  view: ReturnType<typeof storedProjection>["view"] | undefined,
): Promise<ToolResultPart["output"]> {
  if (delivered.cancelled) return err(CANCELLED);
  const turn = delivered.settledTurn;
  if (turn) {
    return turn.isError
      ? err(typeof turn.output === "string" ? turn.output : JSON.stringify(turn.output ?? FAILED))
      : typeof turn.output === "string"
        ? text(turn.output)
        : { type: "json", value: (turn.output ?? null) as JsonValue };
  }
  const latest = view?.session.latestTurnId ? view.turns[view.session.latestTurnId] : undefined;
  if (latest?.outcome === "failed") return err(latest.error?.message ?? FAILED);
  if (latest?.outcome === "cancelled") return err(CANCELLED);
  return text(resolveAssistantStepText(record ? [...(await history(record))] : [], "") ?? "");
}

const driverOptionsOf = (options: CoreSubagentDriverOptions): CoreSubagentDriverOptions => ({
  capabilities: options.capabilities,
  hostPorts: options.hostPorts,
  leaseMs: options.leaseMs,
  lines: options.lines,
  now: options.now,
  onEvent: options.onEvent,
  storage: options.storage,
});

export function withSubagentTasks<R extends FencedActorRuntime>(
  base: R,
  options: {
    readonly now?: () => number;
    readonly rootOf: (sessionId: string) => Promise<string | undefined>;
    readonly subagent?: (target: string) => CoreActorRuntime | undefined;
    readonly subagentRuntime?: boolean;
    readonly tasksOf: (sessionId: string) => Promise<readonly SubagentTaskRef[]>;
  },
): R & CoreActorRuntime {
  const now = options.now ?? (() => Date.now());
  const { tasksOf } = options;
  const stopIfEnded = async <T extends ActorDeliverResult | undefined>(
    sessionId: string,
    result: T,
  ): Promise<T> => {
    if (result?.exit?.kind === "ended") await self.stopTasks(sessionId);
    return result;
  };
  const deliver = (async (sessionId, input, deliverOptions) =>
    await stopIfEnded(
      sessionId,
      await base.deliver(sessionId, input, deliverOptions),
    )) as R["deliver"];
  const self: R & CoreActorRuntime = {
    ...base,
    deliver,
    subagent: (target) => options.subagent?.(target),
    async pending(sessionId) {
      const record = await base.getRecord(sessionId);
      const own = record ? openRequests(storedProjection(record.state).view) : [];
      const adopted = new Set<string>();
      const seen = new Set<string>();
      const found: CorePendingRequest[] = [];
      for (const { child, childSessionId, ownerId, taskId } of await tasksOf(sessionId)) {
        const ownerPrefix =
          ownerId === sessionId
            ? ""
            : `${ownerId.slice(sessionId.length + SUBAGENT_SESSION_MARKER.length)}~`;
        const childRecord = await child.getRecord(childSessionId);
        const childView = childRecord?.state ? storedProjection(childRecord.state).view : undefined;
        for (const entry of await child.pending(childSessionId)) {
          const targetInteractionId = entry.targetInteractionId ?? entry.row.interactionId;
          const call =
            entry.row.origin?.call ??
            (childView !== undefined ? askedCall(childView, entry.row) : undefined);
          const origin = entry.row.origin ?? {
            ...(call !== undefined && { call }),
            interactionId: targetInteractionId,
            sessionId: entry.sessionId,
          };
          const key = `${origin.sessionId}:${origin.interactionId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const mirror = own.find(
            (row) =>
              row.origin?.sessionId === origin.sessionId &&
              row.origin.interactionId === origin.interactionId,
          );
          if (mirror !== undefined) adopted.add(mirror.interactionId);
          const row = {
            ...entry.row,
            interactionId: `${ownerPrefix}${taskId}~${entry.row.interactionId}`,
            origin,
          };
          found.push(
            mirror === undefined
              ? { ...entry, row, targetInteractionId }
              : { row, runtime: self, sessionId, targetInteractionId: mirror.interactionId },
          );
        }
      }
      return [
        ...own
          .filter((row) => !adopted.has(row.interactionId))
          .map((row) => ({ row, runtime: self, sessionId })),
        ...found,
      ];
    },
    async scanDueAlarms(at?: number) {
      const due = new Set<string>();
      for (const id of await base.scanDueAlarms(at)) {
        const root = await options.rootOf(id);
        if (root === undefined || due.has(root)) continue;
        if (root === id || !isRecordEnded(await base.getRecord(root))) due.add(root);
      }
      return [...due];
    },
    async stopTasks(sessionId) {
      let allStopped = true;
      for (const { child, childSessionId } of await tasksOf(sessionId)) {
        const stopped = await stopChild(child, childSessionId);
        if (!stopped) allStopped = false;
      }
      return allStopped;
    },
    async wake(sessionId, wakeOptions) {
      if (options.subagentRuntime !== true && sessionId.includes(SUBAGENT_SESSION_MARKER)) {
        throw new Error(
          `Cannot wake subagent session "${sessionId}" directly through a root actor runtime.`,
        );
      }
      const wokeChild = await self.wakeTasks(sessionId, wakeOptions);
      if (wokeChild !== undefined && !isRecordDue(await base.getRecord(sessionId), now())) {
        return wokeChild;
      }
      return await stopIfEnded(sessionId, (await base.wake(sessionId, wakeOptions)) ?? wokeChild);
    },
    async wakeTasks(sessionId, wakeOptions) {
      const tasks = await tasksOf(sessionId);
      if (tasks.length > 0 && isRecordEnded(await base.getRecord(sessionId))) {
        for (const { child, childSessionId } of tasks) await stopChild(child, childSessionId);
        return undefined;
      }
      let woke: ActorDeliverResult | undefined;
      const at = now();
      for (const { child, childSessionId } of tasks) {
        const childWoke = isRecordDue(await child.getRecord(childSessionId), at)
          ? await child.wake(childSessionId, wakeOptions)
          : await child.wakeTasks(childSessionId, wakeOptions);
        if (childWoke !== undefined) woke = childWoke;
      }
      return woke;
    },
  };
  return self;
}

export function createCoreActorRuntime(
  agent: CoreAgentInput,
  options: CoreSubagentDriverOptions & {
    readonly continuations?: readonly ContinuationDriver[];
    readonly subagentRuntime?: true;
  },
): CoreActorRuntime {
  const core = createCoreAgent(agent);
  const continuations = [...(options.continuations ?? [])];
  const durable = extractBuiltinDurableBodies(agent.tools);
  if (Object.keys(durable).length > 0) {
    continuations.push(createBuiltinDurableDriver(durable, { now: options.now }));
  }
  const subagentOpts = driverOptionsOf(options);
  const baseRoute = childRouteOf.get(options) ?? [];
  childRouteOf.set(subagentOpts, baseRoute);
  const subagents =
    agent.subagents && Object.keys(agent.subagents).length > 0
      ? createCoreSubagentDriver(agent.subagents, subagentOpts)
      : undefined;
  if (subagents) continuations.push(subagents);
  const fenced = createFencedActorRuntime({
    ...options,
    agent: core.agent,
    continuations,
    ...(subagents !== undefined && {
      externalUsage: (sid) => unchargedTaskUsage(options.storage, sid),
    }),
    resolveModel: core.resolveModel,
    rootSessionIdOf,
    tools: core.tools,
  });
  const resolveByRoute = (route: readonly string[]): CoreActorRuntime | undefined => {
    let cur: CoreActorRuntime | undefined = self;
    for (const step of route) cur = cur?.subagent?.(step);
    return cur;
  };
  const tasksOf = async (sessionId: string) => {
    const directPrefix = tasksKey(sessionId);
    const nestedPrefix = `${directPrefix}${SUBAGENT_SESSION_MARKER}`;
    const keys = (await options.storage.list(directPrefix)).filter(
      (key) => key === directPrefix || key.startsWith(nestedPrefix),
    );
    const found: SubagentTaskRef[] = [];
    for (const key of keys) {
      const ownerId = key.slice("tasks:".length);
      const { tasks } = await readTasks(options.storage, ownerId);
      for (const [id, task] of Object.entries(tasks)) {
        const relativeRoute =
          task.route !== undefined && task.route.length > baseRoute.length
            ? task.route.slice(baseRoute.length)
            : [task.target];
        const child = resolveByRoute(relativeRoute);
        if (child) {
          found.push({
            child,
            childSessionId: task.childSessionId ?? childIdOf(ownerId, id),
            ownerId,
            taskId: id,
          });
        }
      }
    }
    return found;
  };
  const self: CoreActorRuntime = withSubagentTasks(fenced, {
    now: options.now,
    rootOf: (id) => backgroundRootOf(options.storage, id),
    subagent: (target) => subagents?.subagent(target),
    subagentRuntime: options.subagentRuntime === true,
    tasksOf,
  });
  return self;
}

export function createCoreSubagentDriver(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options: CoreSubagentDriverOptions,
): CoreSubagentDriver {
  const childOptions = {
    ...driverOptionsOf(options),
    subagentRuntime: true as const,
  };
  return createSubagentDriver(
    subagents,
    {
      child(_target, definition, route) {
        const optsForChild: CoreSubagentDriverOptions = { ...childOptions };
        childRouteOf.set(optsForChild, route);
        return createCoreActorRuntime(definition, optsForChild);
      },
      history: (_child, _childSessionId, record) =>
        loadHistoryChunks(options.storage, record.historyChunkIds),
      now: options.now,
      parentRecord: (sessionId) => readRecordDirect(options.storage, sessionId),
      readTasks: async (sessionId) => (await readTasks(options.storage, sessionId)).tasks,
      writeTask: (sessionId, id, task) => writeTask(options.storage, sessionId, id, task),
    },
    childRouteOf.get(options) ?? [],
  );
}

export function createSubagentDriver(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  host: SubagentHost,
  baseRoute: readonly string[],
): CoreSubagentDriver {
  const runtimes = new Map<string, CoreActorRuntime>();
  const running = new Map<string, Promise<unknown>>();
  const now = host.now ?? (() => Date.now());

  function runtimeFor(target: string): CoreActorRuntime | undefined {
    if (!Object.hasOwn(subagents, target)) return undefined;
    let child = runtimes.get(target);
    if (!child) {
      const def = subagents[target]!;
      child = host.child(target, { ...def, id: def.id ?? target, name: def.name ?? target }, [
        ...baseRoute,
        target,
      ]);
      runtimes.set(target, child);
    }
    return child;
  }

  const stateOf = (store: SessionStore, callId: string) => {
    const entry = findContinuation(store, callId, CORE_SUBAGENT_CONTINUATION_KIND);
    const raw = entry && isObject(entry.state) ? entry.state : undefined;
    if (!entry || !raw) return undefined;
    const state = parseSubagentState(raw);
    const toolName =
      state?.op === "cancel"
        ? CORE_TASK_CANCEL_TOOL_NAME
        : state?.op === "wait"
          ? CORE_TASK_WAIT_TOOL_NAME
          : CORE_SUBAGENT_TOOL_NAME;
    return { entry, raw, state, toolName };
  };

  return {
    async cancel(runtime, store, callId) {
      await withdrawAsks(store, asksAbout(store, callId), CANCELLED);
      const found = stateOf(store, callId);
      const child =
        found?.state !== undefined && found.state.op === undefined
          ? runtimeFor(found.state.target)
          : undefined;
      const cid = found?.state?.childSessionId || childIdOf(store.session().sessionId, callId);
      let usage: TokenUsage | undefined;
      if (child) {
        await stopChild(child, cid, runtime.ctx);
        usage = positiveUsageOf(await child.getRecord(cid));
      }
      await settleContinuationCall(runtime, store, callId, found?.toolName, err(CANCELLED), usage);
    },

    inspect: (_runtime, store) => inspectHooked(store, CORE_SUBAGENT_CONTINUATION_KIND),

    kind: CORE_SUBAGENT_CONTINUATION_KIND,

    async resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult> {
      const found = stateOf(store, callId);
      if (!found) return { outcome: { kind: "continue" }, session: store.session() };
      const { entry, raw, state, toolName } = found;
      const parentId = store.session().sessionId;
      if (!parentId) throw new Error("Cannot run a core subagent without a parent sessionId.");
      const done = async (
        output: ToolResultPart["output"],
        usage?: TokenUsage,
      ): Promise<StepResult> => {
        await withdrawAsks(store, asksAbout(store, callId), "asker-ended");
        await settleContinuationCall(runtime, store, callId, toolName, output, usage);
        return { outcome: { kind: "continue" }, session: store.session() };
      };

      if (state === undefined) return await done(err(FAILED));
      let taskId = callId;
      let task: CoreTask | undefined;
      if (state.op !== undefined) {
        taskId = state.taskId;
        task = (await host.readTasks(parentId))[taskId];
        if (!task) return await done(err(`Unknown task "${taskId}".`));
      } else {
        task = { prompt: state.prompt, target: state.target };
      }
      const turnTag =
        (state.op === undefined && state.turnId) ||
        (store.position().turnId ?? `seq_${store.position().sequence}`);
      const promptDeliveryId = task.deliveryId ?? `subagent:${turnTag}:${taskId}`;
      let childSessionId =
        task.childSessionId ?? (state.childSessionId || childIdOf(parentId, taskId));
      const child = runtimeFor(task.target);
      if (!child) return await done(err(`Unknown subagent "${task.target}".`));

      if (state.op === undefined && state.childSessionId === undefined) {
        const existing = await child.getRecord(childSessionId);
        const belongsToOtherTurn =
          existing !== undefined &&
          existing.deliveredIds?.includes(promptDeliveryId) !== true &&
          !existing.pendingInputs.some(
            (pending) =>
              pending.deliveries?.some((d) => d.deliveryId === promptDeliveryId) === true,
          );
        if (belongsToOtherTurn) {
          childSessionId = childIdOf(parentId, `${turnTag}:${taskId}`);
          await replaceContinuation(store, {
            ...entry,
            state: { ...raw, childSessionId },
          });
        }
      }

      if (state.op === "cancel") {
        await stopChild(child, childSessionId, runtime.ctx);
        await withoutActiveContextScope(() => running.get(childSessionId), runtime.ctx);
        const childTotal = positiveUsageOf(await child.getRecord(childSessionId));
        const delta = subtractUsage(childTotal, task.chargedUsage);
        if (childTotal !== undefined) {
          await host.writeTask(parentId, taskId, {
            ...task,
            chargedUsage: childTotal,
            collected: true,
          });
        }
        return await done(text(`Cancelled task ${taskId}.`), delta);
      }
      if (state.op === undefined && state.background === true) {
        const isParentStopped = async () => {
          if (runtime.config.abortSignal?.aborted === true) return true;
          const parentRec = await host.parentRecord(parentId);
          return (
            parentRec !== undefined &&
            (parentRec.cancelRequested === true ||
              storedProjection(parentRec.state).view.session.status === "ended")
          );
        };
        if (await isParentStopped()) return await done(err(CANCELLED));
        const earlier = (await host.readTasks(parentId))[taskId];
        if (
          (earlier !== undefined && earlier.deliveryId !== promptDeliveryId) ||
          childSessionId !== childIdOf(parentId, taskId)
        ) {
          taskId = `${turnTag}:${callId}`;
          childSessionId = childIdOf(parentId, taskId);
        }
        const storedTask: CoreTask = {
          childSessionId,
          deliveryId: promptDeliveryId,
          prompt: task.prompt,
          route: [...baseRoute, task.target],
          target: task.target,
        };
        await host.writeTask(parentId, taskId, storedTask);
        if (await isParentStopped()) {
          await stopChild(child, childSessionId);
          return await done(err(CANCELLED));
        }
        if (!running.has(childSessionId)) {
          const fields = { sessionId: childSessionId, taskId };
          const recordFailure = async (error: unknown) => {
            log.error("a background subagent task failed", { ...fields, error });
            try {
              const latest = (await host.readTasks(parentId))[taskId];
              await host.writeTask(parentId, taskId, {
                ...(latest ?? storedTask),
                error: error instanceof Error ? error.message : String(error),
              });
            } catch (writeError) {
              log.error("failed to record a background subagent failure", {
                ...fields,
                error: writeError,
              });
            }
          };
          const work = child
            .deliver(childSessionId, {
              deliveries: [
                { deliveryId: promptDeliveryId, parts: [{ kind: "text", text: task.prompt }] },
              ],
              message: task.prompt,
            })
            .catch(recordFailure)
            .finally(() => running.delete(childSessionId));
          running.set(childSessionId, work);
        }
        return await done(
          text(
            `Task ${taskId} started. Call ${CORE_TASK_WAIT_TOOL_NAME} with its taskId for the result.`,
          ),
        );
      }

      const abortSignal = runtime.config.abortSignal;
      const opts = host.childDriveOptions?.(parentId, abortSignal) ?? { abortSignal };
      await withoutActiveContextScope(
        () => untilSettledOrAborted(running.get(childSessionId) ?? Promise.resolve(), abortSignal),
        runtime.ctx,
      );
      throwIfTurnAborted(abortSignal);
      const failed = state.op === "wait" ? (await host.readTasks(parentId))[taskId] : undefined;
      if (failed?.error !== undefined) {
        const childTotal = positiveUsageOf(await child.getRecord(childSessionId));
        await host.writeTask(parentId, taskId, {
          ...failed,
          ...(childTotal !== undefined && { chargedUsage: childTotal }),
          collected: true,
        });
        return await done(err(failed.error), subtractUsage(childTotal, failed.chargedUsage));
      }
      const prefix = `${callId}~`;
      const relayed = () =>
        asksAbout(store, callId).flatMap((row) =>
          row.interactionId.startsWith(prefix)
            ? [{ childId: row.interactionId.slice(prefix.length), row }]
            : [],
        );
      const answered = relayed().flatMap(({ childId, row }) => {
        const answer = standingAnswer(store, row.interactionId);
        return answer ? [{ answer, interactionId: childId }] : [];
      });
      const deliveryId = `relay:${answered[0]?.answer.responseId}`;
      let delivered = await withoutActiveContextScope(() =>
        child.deliver(
          childSessionId,
          answered.length === 0
            ? {
                deliveries: [
                  { deliveryId: promptDeliveryId, parts: [{ kind: "text", text: task.prompt }] },
                ],
                message: task.prompt,
              }
            : {
                answers: answered.map(({ answer, interactionId }) => ({
                  deliveryId,
                  interactionId,
                  responseId: answer.responseId,
                  ...answerOf(answer),
                })),
                deliveries: [{ deliveryId, parts: [] }],
              },
          opts,
        ),
      );
      throwIfTurnAborted(abortSignal);
      if (delivered.duplicate && delivered.status !== "idle") {
        const woken = await withoutActiveContextScope(() => child.wake(childSessionId, opts));
        throwIfTurnAborted(abortSignal);
        if (woken) delivered = woken;
      }

      const record = await child.getRecord(childSessionId);
      const view = record?.state ? storedProjection(record.state).view : undefined;
      const stillOpen = new Set(openRequests(view).map((row) => row.interactionId));
      await settleAsks(
        store,
        answered
          .filter(({ interactionId }) => !stillOpen.has(interactionId))
          .map(({ answer }) => answer),
      );
      if (delivered.status !== "idle") {
        const open = delivered.status === "running" ? [] : openRequests(view);
        const live = relayed();
        await withdrawAsks(
          store,
          live
            .filter(({ childId }) => !open.some((row) => row.interactionId === childId))
            .map(({ row }) => row),
          "asker-ended",
        );
        await openAsks(
          store,
          open
            .filter((row) => !live.some(({ childId }) => childId === row.interactionId))
            .map((row) => {
              const call = view !== undefined ? askedCall(view, row) : undefined;
              return {
                interactionId: prefix + row.interactionId,
                origin: row.origin ?? {
                  ...(call !== undefined && { call }),
                  interactionId: row.interactionId,
                  sessionId: childSessionId,
                },
                request: row.request,
                subject: { callId },
              };
            }),
        );
        const [hook, ...hooks] = open.map((row) => prefix + row.interactionId);
        const wakeAt =
          delivered.status === "running"
            ? (record?.leaseExpiresAt ?? now() + 1_000)
            : (delivered.wakeAt ?? record?.wakeAt);
        if (hook === undefined && wakeAt === undefined) {
          await child.cancel(childSessionId);
          return await done(
            err(`Subagent "${task.target}" stopped without a pending request.`),
            positiveUsageOf(await child.getRecord(childSessionId)),
          );
        }
        const { waiting: _stale, ...unparked } = entry;
        await replaceContinuation(store, {
          ...unparked,
          state: { ...raw, childSessionId, interactionIds: open.map((row) => row.interactionId) },
          waiting: hook === undefined ? { wakeAt: wakeAt! } : { hookTokens: [hook, ...hooks] },
        });
        return parkSession(runtime, store, hook === undefined ? wakeAt : undefined);
      }

      const childTotal = positiveUsageOf(record);
      const usage = state.op === "wait" ? subtractUsage(childTotal, task.chargedUsage) : childTotal;
      if (state.op === "wait" && childTotal !== undefined) {
        await host.writeTask(parentId, taskId, {
          ...task,
          chargedUsage: childTotal,
          collected: true,
        });
      } else if (state.op === "wait" && task.collected !== true) {
        await host.writeTask(parentId, taskId, { ...task, collected: true });
      }
      return await done(
        await childOutputOf(
          (settled) => host.history(child, childSessionId, settled),
          delivered,
          record,
          view,
        ),
        usage,
      );
    },

    start(input) {
      if (!isObject(input.input)) return undefined;
      const { background, prompt, target, taskId } = input.input;
      const op =
        input.toolName === CORE_TASK_WAIT_TOOL_NAME
          ? "wait"
          : input.toolName === CORE_TASK_CANCEL_TOOL_NAME
            ? "cancel"
            : undefined;
      let state: JsonValue | undefined;
      if (op !== undefined && typeof taskId === "string") {
        state = { op, taskId };
      } else if (
        input.toolName === CORE_SUBAGENT_TOOL_NAME &&
        typeof target === "string" &&
        typeof prompt === "string"
      ) {
        const parentId = contextStorage.getStore()?.get(SessionIdKey);
        if (!parentId) throw new Error("Cannot start a core subagent without a parent sessionId.");
        state = {
          prompt,
          target,
          turnId: input.event.turnId,
          ...(background === true && { background: true }),
        };
      }
      return state === undefined
        ? undefined
        : {
            callId: input.callId,
            kind: CORE_SUBAGENT_CONTINUATION_KIND,
            onSteer: "cancel",
            state,
            version: 1,
          };
    },

    subagent: runtimeFor,
  };
}
