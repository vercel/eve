import {
  projectAndFinalizeToolOutput,
  toolOutputScope,
} from "#execution/tool-port/project-tool-output.js";
import { settleMirroredInteractions } from "#harness/session-machine/transitions.js";
import type { ToolResultPart } from "ai";

import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { withoutActiveContextScope } from "#context/container.js";
import {
  bindCoreAgentStepLifecycle,
  composeModelResolver,
  CORE_SUBAGENT_TOOL_NAME,
  CORE_TASK_CANCEL_TOOL_NAME,
  CORE_TASK_WAIT_TOOL_NAME,
  coreAgentStepLifecycleOf,
  type CoreAgent,
  type CoreAgentInput,
  type CoreModelResolver,
  type CoreSubagentDefinition,
} from "#embed/bare-core-agent.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { subagentToolsHarness } from "#embed/subagents-harness.js";
import {
  findContinuation,
  replaceContinuation,
  settleContinuationCall,
  type ContinuationDriver,
  type StackContinuationBuilder,
} from "#execution/core/continuation-driver.js";
import { registrations } from "#execution/core/tool-registration.js";
import { mergeCoreHost, type HostPorts } from "#context/core-host.js";
import {
  answerOf,
  asksAbout,
  inspectHooked,
  openAsks,
  refuseAsks,
  settleAsks,
  standingAnswer,
  withdrawAsks,
} from "#hosts/fenced/asks.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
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
import { AnswerRespondersKey, AuthKey, InitiatorAuthKey, SteeredByKey } from "#context/keys.js";
import { RelayedAuthorizationCallbacksKey } from "#execution/core/core-step.js";
import { parkSession, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { resolveAssistantStepText, type HarnessModelMessage } from "#harness/messages.js";
import { openChild } from "#harness/session-machine/children.js";
import { unchangedBy } from "#harness/session-machine/commit.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import type { AuthorizationCallbackInput, HarnessStepInput, StepResult } from "#harness/types.js";
import type { Harness } from "#shared/harness-definition.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { createLogger } from "#context/logging.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { askedCall } from "#protocol/session-projection/reader.js";
import {
  answeredInteractionIds,
  openInteractions,
} from "#protocol/session-projection/selectors.js";
import type { CallRow, InteractionRow, SessionView } from "#protocol/session-projection/tables.js";
import { isObject } from "#shared/guards.js";
import type { JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { addTokenUsage } from "#shared/token-usage-math.js";

export const CORE_SUBAGENT_CONTINUATION_KIND = "core-subagent";

const log = /*#__PURE__*/ createLogger("execution.core-subagents");

const CANCELLED = "The subagent call was cancelled before it finished.";
const FAILED = "Subagent failed.";

function matchesSignInRow(
  row: InteractionRow,
  childId: string,
  callback: AuthorizationCallbackInput,
): boolean {
  if (row.request.kind !== "sign-in") return false;
  const targetId = row.origin?.interactionId ?? childId;
  return (
    targetId === callback.attemptId ||
    (targetId === callback.connectionName && row.request.signIn?.name === callback.connectionName)
  );
}
export const SUBAGENT_SESSION_MARKER = "::sub::";
export const childIdOf = (parentId: string, callId: string) =>
  `${parentId}${SUBAGENT_SESSION_MARKER}${callId}`;
const rootSessionIdOf = (sessionId: string): string | undefined => {
  const index = sessionId.indexOf(SUBAGENT_SESSION_MARKER);
  return index > 0 ? sessionId.slice(0, index) : undefined;
};
const USAGE_KEYS = ["cacheReadTokens", "cacheWriteTokens", "inputTokens", "outputTokens"] as const;
const hasPositiveUsage = (u: TokenUsage | undefined): u is TokenUsage =>
  u !== undefined && Object.values(u).some((n) => typeof n === "number" && n > 0);
export const positiveUsageOf = (record: SessionRecord | undefined): TokenUsage | undefined => {
  const u = record?.state ? storedProjection(record.state).view.usage.total : undefined;
  return hasPositiveUsage(u) ? u : undefined;
};

function maxUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const out = {} as { -readonly [K in keyof TokenUsage]: TokenUsage[K] };
  for (const key of USAGE_KEYS) out[key] = Math.max(a[key], b[key]);
  if (a.costUsd !== undefined || b.costUsd !== undefined) {
    out.costUsd = Math.max(a.costUsd ?? 0, b.costUsd ?? 0);
  }
  return out;
}

function subtractUsage(
  total: TokenUsage | undefined,
  charged: TokenUsage | undefined,
): TokenUsage | undefined {
  if (total === undefined) return undefined;
  const out = {} as { -readonly [K in keyof TokenUsage]: TokenUsage[K] };
  let any = false;
  for (const key of USAGE_KEYS) {
    const val = Math.max(0, total[key] - (charged?.[key] ?? 0));
    out[key] = val;
    if (val > 0) any = true;
  }
  if (total.costUsd !== undefined) {
    const costUsd = Math.max(0, total.costUsd - (charged?.costUsd ?? 0));
    out.costUsd = costUsd;
    if (costUsd > 0) any = true;
  }
  return any ? out : undefined;
}
const addUsage = (a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined =>
  a === undefined ? b : b === undefined ? a : addTokenUsage(a, b);
const originOf = (
  row: InteractionRow,
  view: ReturnType<typeof storedProjection>["view"] | undefined,
  sessionId: string,
  interactionId: string,
) => {
  if (row.origin !== undefined) return row.origin;
  const call = view !== undefined ? askedCall(view, row) : undefined;
  return { ...(call !== undefined && { call }), interactionId, sessionId };
};
const err = (value: string): ToolResultPart["output"] => ({ type: "error-text", value });
const text = (value: string): ToolResultPart["output"] => ({ type: "text", value });
const tasksKey = (sessionId: string) => `tasks:${sessionId}`;

export interface ChildUsageAttribution {
  readonly childSessionId: string;
  readonly delta: TokenUsage;
  readonly parentSessionId: string;
  readonly rootSessionId: string;
}

export interface CoreSubagentDriverOptions {
  readonly storage: SessionStorage;
  readonly capabilities?: FencedActorConfig["capabilities"];
  readonly createAgent?: (input: CoreAgentInput) => CoreAgent;
  readonly externalUsage?: FencedActorConfig["externalUsage"];
  readonly handoverReserveMs?: number;
  readonly hostPorts?: HostPorts;
  readonly isOwnerAlive?: FencedActorConfig["isOwnerAlive"];
  readonly leaseMs?: number;
  readonly lines?: FencedActorConfig["lines"];
  readonly maxDurationMs?: number;
  readonly now?: () => number;
  readonly onChildUsage?: (attribution: ChildUsageAttribution) => void;
  readonly onEvent?: FencedActorConfig["onEvent"];
  readonly onHandover?: FencedActorConfig["onHandover"];
  readonly ownerId?: string;
  readonly resolveModel?: CoreModelResolver;
  readonly shutdownSignal?: AbortSignal;
}

export interface SubagentsHarnessOptions extends Partial<CoreSubagentDriverOptions> {
  readonly parentApproval?: Approval;
}

export interface CorePendingRequest {
  readonly call?: CallRow;
  readonly row: InteractionRow;
  readonly runtime: CoreActorRuntime;
  readonly sessionId: string;
  readonly targetInteractionId?: string;
}

export interface CoreActorRuntime extends FencedActorRuntime {
  readonly externalUsage?: FencedActorConfig["externalUsage"];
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
  readonly auth?: SessionAuthContext | null;
  readonly chargedUsage?: TokenUsage;
  readonly childSessionId?: string;
  readonly deliveryId?: string;
  readonly error?: string;
  readonly metadata?: JsonObject;
  readonly initiator?: SessionAuthContext | null;
  readonly prompt: string;
  readonly route?: readonly string[];
  readonly steeredBy?: readonly SessionAuthContext[];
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
  onUsageCharged?(
    parentSessionId: string,
    callId: string,
    childSessionId: string,
    usage: TokenUsage,
  ): void;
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
  | (SubagentCallState & { readonly op: "cancel"; readonly taskId: string })
  | (SubagentCallState & {
      readonly deadlineAt?: number;
      readonly op: "wait";
      readonly taskId?: string;
      readonly timeoutSeconds?: number;
    })
  | (SubagentCallState & {
      readonly background?: true;
      readonly op?: undefined;
      readonly prompt: string;
      readonly target: string;
      readonly turnId?: string;
    });

const isString = (v: unknown): v is string => typeof v === "string";
const isStringArray = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every(isString);
const opt = <T>(v: unknown, fn: (c: unknown) => c is T) => v === undefined || fn(v);
const isTokenUsage = (v: unknown): v is TokenUsage =>
  isObject(v) &&
  USAGE_KEYS.every((k) => typeof v[k] === "number") &&
  (v.costUsd === undefined || typeof v.costUsd === "number");

const isCoreTask = (v: unknown): v is CoreTask =>
  isObject(v) &&
  isString(v.prompt) &&
  isString(v.target) &&
  opt(v.chargedUsage, isTokenUsage) &&
  opt(v.childSessionId, isString) &&
  opt(v.deliveryId, isString) &&
  opt(v.error, isString) &&
  opt(v.route, isStringArray) &&
  (v.collected === undefined || v.collected === true);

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
  opt(raw.childSessionId, isString) &&
  opt(raw.interactionIds, isStringArray) &&
  (raw.op === "cancel"
    ? isString(raw.taskId)
    : raw.op === "wait"
      ? opt(raw.taskId, isString) &&
        (raw.deadlineAt === undefined ||
          (typeof raw.deadlineAt === "number" && Number.isFinite(raw.deadlineAt))) &&
        (raw.timeoutSeconds === undefined ||
          (typeof raw.timeoutSeconds === "number" &&
            Number.isInteger(raw.timeoutSeconds) &&
            raw.timeoutSeconds >= 1))
      : raw.op === undefined &&
        isString(raw.prompt) &&
        isString(raw.target) &&
        opt(raw.turnId, isString) &&
        (raw.background === undefined || raw.background === true));

const parseSubagentState = (raw: unknown): SubagentState | undefined =>
  isSubagentState(raw) ? raw : undefined;

interface ChildUsageEntry {
  observed?: TokenUsage;
  charged?: TokenUsage;
}

interface ChildUsageLedger {
  readonly byChild: ReadonlyMap<string, ChildUsageEntry>;
  markCharged(
    parentSessionId: string,
    callId: string,
    childSessionId: string,
    usage: TokenUsage,
  ): void;
  observeCommit(childSessionId: string, facts: readonly SessionEvent[]): void;
}

function createChildUsageLedger(
  onChildUsage?: (attribution: ChildUsageAttribution) => void,
): ChildUsageLedger {
  const byChild = new Map<string, ChildUsageEntry>();
  const transferred = new Set<string>();
  const entryOf = (id: string) => {
    let entry = byChild.get(id);
    if (entry === undefined) byChild.set(id, (entry = {}));
    return entry;
  };
  return {
    byChild,
    markCharged(parentId, callId, childId, usage) {
      if (!hasPositiveUsage(usage)) return;
      const entry = entryOf(childId);
      entry.charged = addUsage(entry.charged, usage);
      entry.observed = maxUsage(entry.observed, entry.charged);
      if (subtractUsage(entry.observed, entry.charged) === undefined) {
        byChild.delete(childId);
      }
      if (parentId.includes(SUBAGENT_SESSION_MARKER)) {
        const parentEntry = entryOf(parentId);
        parentEntry.observed = addUsage(parentEntry.observed, usage);
        transferred.add(`${parentId}\0${callId}`);
      }
    },
    observeCommit(childId, facts) {
      const split = childId.lastIndexOf(SUBAGENT_SESSION_MARKER);
      const rootSessionId = rootSessionIdOf(childId);
      if (split <= 0 || rootSessionId === undefined) return;
      let delta: TokenUsage | undefined;
      for (const fact of facts) {
        if (fact.type !== "usage.recorded") continue;
        const { owner, usage } = fact.data;
        if (
          owner !== undefined &&
          "callId" in owner &&
          transferred.delete(`${childId}\0${owner.callId}`)
        ) {
          continue;
        }
        if (hasPositiveUsage(usage)) delta = addUsage(delta, usage);
      }
      if (delta === undefined) return;
      const entry = entryOf(childId);
      entry.observed = addUsage(entry.observed, delta);
      try {
        onChildUsage?.({
          childSessionId: childId,
          delta,
          parentSessionId: childId.slice(0, split),
          rootSessionId,
        });
      } catch (error) {
        log.warn("a child usage observer failed", {
          childSessionId: childId,
          error,
          rootSessionId,
        });
      }
    },
  };
}

const childRouteOf = /*#__PURE__*/ new WeakMap<CoreSubagentDriverOptions, readonly string[]>();
const childLedgerOf = /*#__PURE__*/ new WeakMap<CoreSubagentDriverOptions, ChildUsageLedger>();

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
  return rootSessionIdOf(owner) ?? owner;
}

async function readRecordDirect(
  storage: SessionStorage,
  sessionId: string,
): Promise<SessionRecord | undefined> {
  const entry = await storage.get(sessionStorageKey(sessionId));
  return entry === undefined ? undefined : parseSessionRecord(entry.value);
}

async function listTaskGroups(storage: SessionStorage, sessionId: string) {
  const directPrefix = tasksKey(sessionId);
  const nestedPrefix = `${directPrefix}${SUBAGENT_SESSION_MARKER}`;
  const keys = (await storage.list(directPrefix)).filter(
    (key) => key === directPrefix || key.startsWith(nestedPrefix),
  );
  return await Promise.all(
    keys.map(async (key) => {
      const ownerId = key.slice("tasks:".length);
      return { ownerId, tasks: (await readTasks(storage, ownerId)).tasks };
    }),
  );
}

async function unchargedSubagentUsage(
  storage: SessionStorage,
  ledger: ChildUsageLedger | undefined,
  sessionId: string,
): Promise<TokenUsage | undefined> {
  const byChild = new Map<string, ChildUsageEntry>();
  const merge = (
    childSessionId: string,
    observed: TokenUsage | undefined,
    charged: TokenUsage | undefined,
  ) => {
    const prev = byChild.get(childSessionId);
    byChild.set(childSessionId, {
      charged: maxUsage(prev?.charged, charged),
      observed: maxUsage(prev?.observed, observed),
    });
  };
  const prefix = `${sessionId}${SUBAGENT_SESSION_MARKER}`;
  for (const [childSessionId, entry] of ledger?.byChild ?? []) {
    if (childSessionId.startsWith(prefix)) merge(childSessionId, entry.observed, entry.charged);
  }
  const visited = new Set<string>([sessionId]);
  const records = new Map<string, SessionRecord>();
  const queue: string[] = [sessionId];
  for (const { ownerId, tasks } of await listTaskGroups(storage, sessionId)) {
    for (const [id, task] of Object.entries(tasks)) {
      const childSessionId = task.childSessionId ?? childIdOf(ownerId, id);
      const childRec = await readRecordDirect(storage, childSessionId);
      merge(childSessionId, positiveUsageOf(childRec), task.chargedUsage);
      if (childRec !== undefined && task.collected !== true && !visited.has(childSessionId)) {
        visited.add(childSessionId);
        records.set(childSessionId, childRec);
        queue.push(childSessionId);
      }
    }
  }
  while (queue.length > 0) {
    const owner = queue.shift()!;
    const ownerRecord = records.get(owner) ?? (await readRecordDirect(storage, owner));
    if (ownerRecord?.state === undefined) continue;
    const ownerView = storedProjection(ownerRecord.state).view;
    for (const child of Object.values(ownerView.children)) {
      if (visited.has(child.sessionId)) continue;
      const hasOpenCall =
        child.deliveries?.some((d) => ownerView.calls[d.callId]?.status !== "settled") === true ||
        ("callId" in child.owner && ownerView.calls[child.owner.callId]?.status !== "settled");
      if (!hasOpenCall) continue;
      visited.add(child.sessionId);
      const childRec =
        records.get(child.sessionId) ?? (await readRecordDirect(storage, child.sessionId));
      if (childRec !== undefined) records.set(child.sessionId, childRec);
      merge(child.sessionId, positiveUsageOf(childRec), undefined);
      queue.push(child.sessionId);
    }
  }
  let total: TokenUsage | undefined;
  for (const entry of byChild.values()) {
    total = addUsage(total, subtractUsage(entry.observed, entry.charged));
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
  return ownerContext !== undefined
    ? await withoutActiveContextScope(stop, ownerContext)
    : await stop();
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

const driverOptionsOf = (
  options: CoreSubagentDriverOptions & {
    readonly channelHost?: unknown;
    readonly continuations?: unknown;
    readonly subagentRuntime?: unknown;
  },
): CoreSubagentDriverOptions => {
  const {
    channelHost: _ch,
    continuations: _co,
    externalUsage: _eu,
    onChildUsage: _cu,
    subagentRuntime: _sr,
    ...rest
  } = options;
  return rest;
};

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
  const deliver = (async (sessionId, input, deliverOptions) => {
    const cbs = input.authorizationCallbacks;
    if (cbs?.length) {
      const pending = await self.pending(sessionId);
      const own: AuthorizationCallbackInput[] = [];
      const byTarget = new Map<
        string,
        { readonly callbacks: AuthorizationCallbackInput[]; readonly runtime: CoreActorRuntime }
      >();
      for (const cb of cbs) {
        const owner = pending.find(
          (e) =>
            e.sessionId !== sessionId &&
            matchesSignInRow(e.row, e.targetInteractionId ?? e.row.interactionId, cb),
        );
        if (!owner) {
          own.push(cb);
        } else {
          const existing = byTarget.get(owner.sessionId);
          if (existing !== undefined) existing.callbacks.push(cb);
          else byTarget.set(owner.sessionId, { callbacks: [cb], runtime: owner.runtime });
        }
      }
      let last: ActorDeliverResult | undefined;
      for (const [targetSessionId, group] of byTarget) {
        last = await group.runtime.deliver(
          targetSessionId,
          { authorizationCallbacks: group.callbacks },
          deliverOptions,
        );
      }
      if (last !== undefined) {
        const { authorizationCallbacks: _, ...rest } = input;
        if (
          !own.length &&
          rest.message === undefined &&
          !rest.answers?.length &&
          !rest.runtimeActionResults?.length &&
          rest.delegatedUsage === undefined
        ) {
          return last;
        }
        input = own.length ? { ...rest, authorizationCallbacks: own } : rest;
      }
    }
    return await stopIfEnded(sessionId, await base.deliver(sessionId, input, deliverOptions));
  }) as R["deliver"];
  const self: R & CoreActorRuntime = {
    ...base,
    deliver,
    subagent: (target) => options.subagent?.(target),
    async pending(sessionId) {
      const record = await base.getRecord(sessionId);
      const ownView = record ? storedProjection(record.state).view : undefined;
      const own = ownView ? openInteractions(ownView) : [];
      const callFor = (view: SessionView | undefined, row: InteractionRow): CallRow | undefined =>
        "callId" in row.subject ? view?.calls[row.subject.callId] : undefined;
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
          const { row: childRow } = entry;
          const targetInteractionId = entry.targetInteractionId ?? childRow.interactionId;
          const origin = originOf(childRow, childView, entry.sessionId, targetInteractionId);
          const key = `${origin.sessionId}:${origin.interactionId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const mirror = own.find(
            (r) =>
              r.origin?.sessionId === origin.sessionId &&
              r.origin.interactionId === origin.interactionId,
          );
          if (mirror !== undefined) adopted.add(mirror.interactionId);
          const row = {
            ...childRow,
            interactionId: `${ownerPrefix}${taskId}~${childRow.interactionId}`,
            origin,
          };
          const mirrorCall =
            mirror === undefined ? undefined : (entry.call ?? callFor(ownView, mirror));
          found.push(
            mirror === undefined
              ? { ...entry, row, targetInteractionId }
              : {
                  ...(mirrorCall !== undefined && { call: mirrorCall }),
                  row,
                  runtime: self,
                  sessionId,
                  targetInteractionId: mirror.interactionId,
                },
          );
        }
      }
      return [
        ...own
          .filter((row) => !adopted.has(row.interactionId))
          .map((row) => {
            const call = callFor(ownView, row);
            return { ...(call !== undefined && { call }), row, runtime: self, sessionId };
          }),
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
        if (!(await stopChild(child, childSessionId))) allStopped = false;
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
    readonly channelHost?: FencedActorConfig["channelHost"];
    readonly continuations?: readonly ContinuationDriver[];
    readonly subagentRuntime?: true;
  },
): CoreActorRuntime {
  const { createAgent, hostPorts: optHostPorts, now, resolveModel, storage } = options;
  const buildAgent = createAgent ?? createCoreAgent;
  const core = buildAgent(agent);
  const continuations = [...(options.continuations ?? [])];
  const subagentOpts = driverOptionsOf({ ...options, createAgent: buildAgent });
  const baseRoute = childRouteOf.get(options) ?? [];
  childRouteOf.set(subagentOpts, baseRoute);
  let extractedTargets: Record<string, CoreSubagentDefinition> | undefined;
  let extractedApproval: Approval | undefined;
  for (const { registration } of registrations(core.harness)) {
    if (registration.kind !== "delegate") continue;
    extractedTargets = { ...registration.delegation.targets, ...extractedTargets };
    extractedApproval = combineApproval(extractedApproval, registration.delegation.parentApproval);
  }
  const subagentDefs =
    agent.subagents && Object.keys(agent.subagents).length > 0 ? agent.subagents : extractedTargets;
  const hasSubagents = subagentDefs !== undefined && Object.keys(subagentDefs).length > 0;
  const inheritedLedger = childLedgerOf.get(options);
  const ledger =
    inheritedLedger ??
    (hasSubagents || options.onChildUsage !== undefined
      ? createChildUsageLedger(options.onChildUsage)
      : undefined);
  const harnessOpts =
    subagentDefs !== undefined ? subagentsHarnessOptions.get(subagentDefs) : undefined;
  const mergedSubagentOpts =
    harnessOpts !== undefined ? driverOptionsOf({ ...subagentOpts, ...harnessOpts }) : subagentOpts;
  childRouteOf.set(mergedSubagentOpts, baseRoute);
  if (ledger !== undefined) childLedgerOf.set(mergedSubagentOpts, ledger);
  const subagents =
    subagentDefs && Object.keys(subagentDefs).length > 0
      ? createCoreSubagentDriver(
          subagentDefs,
          mergedSubagentOpts,
          combineApproval(agent.approval, extractedApproval),
        )
      : undefined;
  if (subagents) continuations.push(subagents);
  const boundStepLifecycle = coreAgentStepLifecycleOf(agent);
  const hostPorts =
    boundStepLifecycle === undefined
      ? optHostPorts
      : mergeCoreHost(optHostPorts ?? {}, { host: { stepLifecycle: boundStepLifecycle } });
  const callerExternalUsage = options.externalUsage;
  const effectiveExternalUsage: FencedActorConfig["externalUsage"] =
    callerExternalUsage === undefined && subagents === undefined
      ? undefined
      : async (sid) => {
          const [caller, children] = await Promise.all([
            callerExternalUsage?.(sid),
            subagents !== undefined ? unchargedSubagentUsage(storage, ledger, sid) : undefined,
          ]);
          return addUsage(caller, children);
        };
  const observedOnEvent: FencedActorConfig["onEvent"] = async (
    sid,
    publication,
    messages,
    context,
  ) => {
    if (!("type" in publication)) {
      if (options.subagentRuntime === true && ledger !== undefined) {
        ledger.observeCommit(sid, publication);
      }
      if (publication.some((fact) => fact.type === "session.ended")) {
        await self.stopTasks(sid).catch((error: unknown) => {
          log.warn("failed to stop subagent tasks after session end", { error, sessionId: sid });
        });
      }
    }
    return await options.onEvent?.(sid, publication, messages, context);
  };
  const fenced = createFencedActorRuntime({
    ...options,
    ...core,
    continuations,
    externalUsage: effectiveExternalUsage,
    hitl: core.harness.hitl ?? defaultHitlHandlers,
    hostPorts,
    onEvent: observedOnEvent,
    resolveModel: composeModelResolver(core.resolveModel, resolveModel),
    rootSessionIdOf,
  });
  const tasksOf = async (sessionId: string) =>
    (await listTaskGroups(storage, sessionId)).flatMap(({ ownerId, tasks }) =>
      Object.entries(tasks).flatMap(([taskId, task]) => {
        const route =
          task.route !== undefined && task.route.length > baseRoute.length
            ? task.route.slice(baseRoute.length)
            : [task.target];
        const child = route.reduce<CoreActorRuntime | undefined>((c, s) => c?.subagent?.(s), self);
        return child
          ? [
              {
                child,
                childSessionId: task.childSessionId ?? childIdOf(ownerId, taskId),
                ownerId,
                taskId,
              },
            ]
          : [];
      }),
    );
  const self: CoreActorRuntime = {
    ...withSubagentTasks(fenced, {
      now,
      rootOf: (id) => backgroundRootOf(storage, id),
      subagent: (target) => subagents?.subagent(target),
      subagentRuntime: options.subagentRuntime === true,
      tasksOf,
    }),
    ...(effectiveExternalUsage !== undefined && { externalUsage: effectiveExternalUsage }),
  };
  return self;
}

export function createCoreSubagentDriver(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options: CoreSubagentDriverOptions,
  parentApproval?: Approval,
): CoreSubagentDriver {
  const ledger =
    childLedgerOf.get(options) ??
    (options.onChildUsage !== undefined ? createChildUsageLedger(options.onChildUsage) : undefined);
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
        if (ledger !== undefined) childLedgerOf.set(optsForChild, ledger);
        return createCoreActorRuntime(definition, optsForChild);
      },
      history: (_child, _childSessionId, record) =>
        loadHistoryChunks(options.storage, record.historyChunkIds),
      now: options.now,
      onUsageCharged:
        ledger === undefined
          ? undefined
          : (parentSessionId, callId, childSessionId, usage) =>
              ledger.markCharged(parentSessionId, callId, childSessionId, usage),
      parentRecord: (sessionId) => readRecordDirect(options.storage, sessionId),
      readTasks: async (sessionId) => (await readTasks(options.storage, sessionId)).tasks,
      writeTask: (sessionId, id, task) => writeTask(options.storage, sessionId, id, task),
    },
    childRouteOf.get(options) ?? [],
    parentApproval,
  );
}

export function createSubagentDriver(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  host: SubagentHost,
  baseRoute: readonly string[],
  parentApproval?: Approval,
): CoreSubagentDriver {
  const runtimes = new Map<string, CoreActorRuntime>();
  const running = new Map<string, Promise<unknown>>();
  const claimedWaits = new Set<string>();
  const now = host.now ?? (() => Date.now());

  function runtimeFor(target: string): CoreActorRuntime | undefined {
    if (!Object.hasOwn(subagents, target)) return undefined;
    let child = runtimes.get(target);
    if (!child) {
      const def = subagents[target]!;
      const approval = combineApproval(parentApproval, def.approval);
      child = host.child(
        target,
        bindCoreAgentStepLifecycle(
          {
            ...def,
            ...(approval !== undefined && { approval }),
            id: def.id ?? target,
            name: def.name ?? target,
          },
          coreAgentStepLifecycleOf(def),
        ),
        [...baseRoute, target],
      );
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
          : (state?.target ?? CORE_SUBAGENT_TOOL_NAME);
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
      const cancelledOut = err(CANCELLED);
      const projectedCancel =
        runtime.config?.harness && runtime.hostPorts
          ? await projectAndFinalizeToolOutput(toolOutputScope(runtime, store), {
              authoredProjection: false,
              callId,
              output: cancelledOut,
              toolName: found?.toolName ?? "",
            })
          : cancelledOut;
      await settleContinuationCall(runtime, store, callId, found?.toolName, projectedCancel, usage);
      if (usage !== undefined) {
        host.onUsageCharged?.(store.session().sessionId, callId, cid, usage);
      }
    },

    inspect: (runtime, store) => {
      const summaries = inspectHooked(store, CORE_SUBAGENT_CONTINUATION_KIND);
      const cbs = runtime.ctx.get(RelayedAuthorizationCallbacksKey);
      if (!cbs?.length) return summaries;
      const { interactions } = store.view().projection.view;
      return summaries.map((s) => {
        const p = `${s.callId}~`;
        if (
          !s.waiting?.hookTokens?.some((id) => {
            const row = interactions[id];
            return (
              row?.status === "open" &&
              cbs.some((cb) =>
                matchesSignInRow(row, id.startsWith(p) ? id.slice(p.length) : id, cb),
              )
            );
          })
        ) {
          return s;
        }
        const { waiting: _, ...runnable } = s;
        return runnable;
      });
    },

    hitl: defaultHitlHandlers,

    kind: CORE_SUBAGENT_CONTINUATION_KIND,

    async resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult> {
      const found = stateOf(store, callId);
      if (!found) return { outcome: { kind: "continue" }, session: store.session() };
      const { entry, state, toolName } = found;
      let raw = found.raw;
      const parentId = store.session().sessionId;
      if (!parentId) throw new Error("Cannot run a core subagent without a parent sessionId.");
      const mirrorOrWithdraw = async (
        rows: readonly { readonly childId: string; readonly row: InteractionRow }[],
        childView: SessionView | undefined,
      ): Promise<void> => {
        const toWithdraw: InteractionRow[] = [];
        const mirrored: {
          readonly interactionId: string;
          readonly outcome: NonNullable<InteractionRow["outcome"]>;
          readonly reason?: string;
        }[] = [];
        for (const { childId, row } of rows) {
          const c = childView?.interactions[childId];
          if (
            row.request.kind === "sign-in" &&
            c?.status === "settled" &&
            c.outcome &&
            c.outcome !== "withdrawn"
          ) {
            mirrored.push({
              interactionId: row.interactionId,
              outcome: c.outcome,
              ...(c.reason !== undefined && { reason: c.reason }),
            });
          } else {
            toWithdraw.push(row);
          }
        }
        if (mirrored.length) {
          await store.apply(settleMirroredInteractions(store.view(), mirrored));
        }
        await withdrawAsks(store, toWithdraw, "asker-ended");
      };
      const done = async (
        output: ToolResultPart["output"],
        usage?: TokenUsage,
        settledChildId?: string,
        childView?: SessionView,
      ): Promise<StepResult> => {
        const prefix = `${callId}~`;
        const openRows = asksAbout(store, callId).map((row) => ({
          childId: row.interactionId.startsWith(prefix)
            ? row.interactionId.slice(prefix.length)
            : row.interactionId,
          row,
        }));
        await mirrorOrWithdraw(openRows, childView);
        const projected =
          runtime.config?.harness && runtime.hostPorts
            ? await projectAndFinalizeToolOutput(toolOutputScope(runtime, store), {
                authoredProjection: false,
                callId,
                output,
                toolName,
              })
            : output;
        await settleContinuationCall(runtime, store, callId, toolName, projected, usage);
        if (usage !== undefined && settledChildId !== undefined) {
          host.onUsageCharged?.(parentId, callId, settledChildId, usage);
        }
        if (state?.op === "wait") {
          const latest = (await host.readTasks(parentId))[taskId];
          if (latest !== undefined && latest.collected !== true) {
            await host.writeTask(parentId, taskId, { ...latest, collected: true });
          }
        }
        return { outcome: { kind: "continue" }, session: store.session() };
      };

      if (state === undefined) return await done(err(FAILED));
      const outside = <T>(fn: () => T) => withoutActiveContextScope(fn, runtime.ctx);
      let taskId = callId;
      let task: CoreTask | undefined;
      if (state.op === "cancel") {
        taskId = state.taskId;
        task = (await host.readTasks(parentId))[taskId];
        if (!task) return await done(err(`Unknown task "${taskId}".`));
      } else if (state.op === "wait") {
        const waitSeconds = state.timeoutSeconds ?? 1_800;
        const deadlineAt = state.deadlineAt ?? Date.now() + waitSeconds * 1_000;
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          return await done(text(`Still running after ${waitSeconds}s.`));
        }
        const allTasks = await host.readTasks(parentId);
        if (state.taskId !== undefined) {
          taskId = state.taskId;
          task = allTasks[taskId];
          if (!task) return await done(err(`Unknown task "${taskId}".`));
        } else {
          const claimed = new Set(
            (store.view().turn.continuations ?? []).flatMap((c) =>
              c.callId !== callId &&
              c.kind === CORE_SUBAGENT_CONTINUATION_KIND &&
              isObject(c.state) &&
              c.state.op === "wait" &&
              typeof c.state.taskId === "string"
                ? [c.state.taskId]
                : [],
            ),
          );
          const active = Object.entries(allTasks).filter(
            ([id, t]) =>
              t.collected !== true && !claimed.has(id) && !claimedWaits.has(`${parentId}:${id}`),
          );
          if (active.length === 0) return await done(text("No background tasks are running."));
          const ready = active.find(([id, t]) => {
            const cid = t.childSessionId ?? childIdOf(parentId, id);
            return t.error !== undefined || !running.has(cid);
          });
          if (ready) {
            [taskId, task] = ready;
            claimedWaits.add(`${parentId}:${taskId}`);
          } else {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              const races: Promise<readonly [string, CoreTask] | "timeout">[] = active.map(
                ([id, t]) =>
                  (running.get(t.childSessionId ?? childIdOf(parentId, id)) ?? Promise.resolve())
                    .catch(() => {})
                    .then(() => [id, t] as const),
              );
              const MAX_TIMEOUT_MS = 2_147_483_647;
              races.push(
                new Promise<"timeout">((r) => {
                  const arm = () => {
                    const left = deadlineAt - Date.now();
                    if (left <= 0) {
                      r("timeout");
                      return;
                    }
                    timer = setTimeout(arm, Math.min(left, MAX_TIMEOUT_MS));
                    if (typeof timer === "object" && timer !== null && "unref" in timer) {
                      (timer as { unref?: () => void }).unref?.();
                    }
                  };
                  arm();
                }),
              );
              let w: readonly [string, CoreTask] | "timeout" | undefined;
              await outside(() =>
                untilSettledOrAborted(
                  Promise.race(races).then((res) => {
                    w = res;
                  }),
                  runtime.config.abortSignal,
                ),
              );
              throwIfTurnAborted(runtime.config.abortSignal);
              if (w === "timeout") {
                return await done(
                  text(
                    `Still running after ${waitSeconds}s: ${active.map(([i]) => i).join(", ")}.`,
                  ),
                );
              }
              const candidate =
                w !== undefined && !claimedWaits.has(`${parentId}:${w[0]}`)
                  ? w
                  : (active.find(([id]) => !claimedWaits.has(`${parentId}:${id}`)) ?? active[0]!);
              [taskId, task] = candidate;
              claimedWaits.add(`${parentId}:${taskId}`);
              task = (await host.readTasks(parentId))[taskId] ?? task;
            } finally {
              clearTimeout(timer);
            }
          }
          raw = { ...raw, deadlineAt, taskId };
          try {
            await replaceContinuation(store, { ...entry, state: raw });
          } finally {
            claimedWaits.delete(`${parentId}:${taskId}`);
          }
        }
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

      const collectTaskUsage = async (
        targetTask: CoreTask,
        rec?: SessionRecord,
        writeEmpty = true,
      ) => {
        const childTotal = positiveUsageOf(rec ?? (await child.getRecord(childSessionId)));
        if (childTotal !== undefined || (writeEmpty && targetTask.collected !== true)) {
          await host.writeTask(parentId, taskId, {
            ...targetTask,
            ...(childTotal !== undefined && { chargedUsage: childTotal }),
            collected: true,
          });
        }
        return subtractUsage(childTotal, targetTask.chargedUsage);
      };
      const parentAuth = runtime.ctx.get(AuthKey);
      const inheritedAuth = task.auth !== undefined ? task.auth : parentAuth;
      const inheritedInitiator =
        task.initiator !== undefined
          ? task.initiator
          : runtime.ctx.has(InitiatorAuthKey)
            ? (runtime.ctx.get(InitiatorAuthKey) ?? null)
            : parentAuth;
      const inheritedSteeredBy =
        task.steeredBy !== undefined ? task.steeredBy : runtime.ctx.get(SteeredByKey);
      const parentTurnId = store.position().turnId;
      const inheritedMetadata =
        task.metadata ??
        (parentTurnId ? store.view().projection.view.turns[parentTurnId]?.metadata : undefined);
      const authFields = {
        ...(inheritedAuth !== undefined && { auth: inheritedAuth }),
        ...(inheritedInitiator !== undefined && { initiator: inheritedInitiator }),
        ...(inheritedSteeredBy?.length && { steeredBy: inheritedSteeredBy }),
        ...(inheritedMetadata && { metadata: inheritedMetadata }),
      };
      const promptInput = (): HarnessStepInput => ({
        ...authFields,
        deliveries: [
          { deliveryId: promptDeliveryId, parts: [{ kind: "text" as const, text: task.prompt }] },
        ],
        message: task.prompt,
      });

      const ensureChildOpened = async () => {
        const currentTurnId =
          (state.op === undefined ? state.turnId : undefined) ?? store.position().turnId;
        if (
          state.op !== undefined ||
          currentTurnId === undefined ||
          store.view().projection.view.children[childSessionId] !== undefined
        ) {
          return;
        }
        await store.apply(
          unchangedBy(
            openChild(
              {
                name: task.target,
                owner: { callId },
                sessionId: childSessionId,
                stream: `/eve/v1/session/${encodeURIComponent(childSessionId)}/stream`,
              },
              { turnId: currentTurnId },
            ),
            store.view().turn,
          ),
        );
      };

      if (state.op === "cancel") {
        await stopChild(child, childSessionId, runtime.ctx);
        await outside(() => running.get(childSessionId));
        return await done(
          text(`Cancelled task ${taskId}.`),
          await collectTaskUsage(task, undefined, false),
          childSessionId,
        );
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
          ...authFields,
          childSessionId,
          deliveryId: promptDeliveryId,
          prompt: task.prompt,
          route: [...baseRoute, task.target],
          target: task.target,
        };
        await ensureChildOpened();
        await host.writeTask(parentId, taskId, storedTask);
        if (await isParentStopped()) {
          await stopChild(child, childSessionId, runtime.ctx);
          return await done(err(CANCELLED));
        }
        if (!running.has(childSessionId)) {
          const fields = { sessionId: childSessionId, taskId };
          const work = child
            .deliver(childSessionId, promptInput())
            .catch(async (error: unknown) => {
              log.error("a background subagent task failed", { ...fields, error });
              await host
                .writeTask(parentId, taskId, {
                  ...((await host.readTasks(parentId))[taskId] ?? storedTask),
                  error: error instanceof Error ? error.message : String(error),
                })
                .catch((writeError) =>
                  log.error("failed to record a background subagent failure", {
                    ...fields,
                    error: writeError,
                  }),
                );
            })
            .finally(() => running.delete(childSessionId));
          running.set(childSessionId, work);
        }
        return await done(
          text(
            `Task ${taskId} started. Call ${CORE_TASK_WAIT_TOOL_NAME} to wait for the next background task result.`,
          ),
        );
      }

      const abortSignal = runtime.config.abortSignal;
      await ensureChildOpened();
      const opts = host.childDriveOptions?.(parentId, abortSignal) ?? { abortSignal };
      await outside(() =>
        untilSettledOrAborted(running.get(childSessionId) ?? Promise.resolve(), abortSignal),
      );
      throwIfTurnAborted(abortSignal);
      const failed = state.op === "wait" ? (await host.readTasks(parentId))[taskId] : undefined;
      if (failed?.error !== undefined) {
        return await done(err(failed.error), await collectTaskUsage(failed), childSessionId);
      }
      const prefix = `${callId}~`;
      const relayed = () =>
        asksAbout(store, callId).flatMap((row) =>
          row.interactionId.startsWith(prefix)
            ? [{ childId: row.interactionId.slice(prefix.length), row }]
            : [],
        );
      const relayedRows = relayed();
      const answered = relayedRows.flatMap(({ childId, row }) => {
        const answer = standingAnswer(store, row.interactionId);
        return answer ? [{ answer, interactionId: childId, kind: row.request.kind }] : [];
      });
      const pendingCallbacks = runtime.ctx.get(RelayedAuthorizationCallbacksKey) ?? [];
      const matchedCallbacks = pendingCallbacks.filter((cb) =>
        relayedRows.some(({ childId, row }) => matchesSignInRow(row, childId, cb)),
      );
      if (matchedCallbacks.length > 0) {
        const remaining = pendingCallbacks.filter((cb) => !matchedCallbacks.includes(cb));
        if (remaining.length === 0) runtime.ctx.delete(RelayedAuthorizationCallbacksKey);
        else runtime.ctx.set(RelayedAuthorizationCallbacksKey, remaining);
      }
      const recordedResponders = runtime.ctx.get(AnswerRespondersKey) ?? {};
      const deliveryId = `relay:${answered.map(({ answer }) => answer.responseId).join(",")}`;
      const childInput: HarnessStepInput =
        answered.length === 0 && matchedCallbacks.length === 0
          ? promptInput()
          : {
              ...(answered.length > 0 && {
                answers: answered.map(({ answer, interactionId }) => ({
                  deliveryId,
                  interactionId,
                  responder: recordedResponders[answer.responseId] ?? null,
                  responseId: answer.responseId,
                  ...answerOf(answer),
                })),
                deliveries: [{ deliveryId, parts: [] }],
              }),
              ...(matchedCallbacks.length > 0 && { authorizationCallbacks: matchedCallbacks }),
            };
      let delivered = await outside(() => child.deliver(childSessionId, childInput, opts));
      throwIfTurnAborted(abortSignal);
      if (delivered.duplicate && delivered.status !== "idle") {
        const woken = await outside(() => child.wake(childSessionId, opts));
        throwIfTurnAborted(abortSignal);
        if (woken) delivered = woken;
      }

      const record = await child.getRecord(childSessionId);
      const view = record?.state ? storedProjection(record.state).view : undefined;
      const openInChild = view === undefined ? [] : openInteractions(view);
      const stillOpen = new Set(openInChild.map((row) => row.interactionId));
      const settledRelayed = answered
        .filter(({ interactionId }) => !stillOpen.has(interactionId))
        .map((e) => ({
          ...e,
          outcome:
            view?.interactions[e.interactionId]?.outcome === "declined"
              ? ("declined" as const)
              : ("accepted" as const),
        }));
      await settleAsks(
        store,
        settledRelayed.map((e) => e.answer),
        (a) => settledRelayed.find((e) => e.answer === a)?.outcome ?? "accepted",
      );
      if (settledRelayed.some((e) => e.kind === "budget" && e.outcome === "declined")) {
        throw new SessionLimitDeclinedError();
      }
      const refusedAnswers = answered
        .filter(({ answer, interactionId }) => {
          const responseStatus = view?.responses[answer.responseId]?.status;
          return (
            stillOpen.has(interactionId) &&
            responseStatus !== "admitted" &&
            responseStatus !== "submitted"
          );
        })
        .map(({ answer }) => answer);
      if (refusedAnswers.length > 0) {
        await refuseAsks(store, refusedAnswers, "The child session refused this response.");
      }
      if (delivered.status !== "idle") {
        const open = delivered.status === "running" ? [] : openInChild;
        const openIds = new Set(open.map((r) => r.interactionId));
        const live = relayed();
        const liveIds = new Set(live.map((e) => e.childId));
        await mirrorOrWithdraw(
          live.filter(({ childId }) => !openIds.has(childId)),
          view,
        );
        await openAsks(
          store,
          open
            .filter((row) => !liveIds.has(row.interactionId))
            .map((row) => ({
              ...(row.audience !== undefined && { audience: row.audience }),
              interactionId: prefix + row.interactionId,
              origin: originOf(row, view, childSessionId, row.interactionId),
              request: row.request,
              subject: { callId },
            })),
        );
        const admittedInChild =
          view === undefined ? new Set<string>() : answeredInteractionIds(view);
        const [hook, ...hooks] = open
          .filter((row) => !admittedInChild.has(row.interactionId))
          .map((row) => prefix + row.interactionId);
        const wakeAt =
          delivered.status === "running"
            ? (record?.leaseExpiresAt ?? now() + 1_000)
            : (delivered.wakeAt ?? record?.wakeAt);
        if (hook === undefined && wakeAt === undefined) {
          await child.cancel(childSessionId);
          return await done(
            err(`Subagent "${task.target}" stopped without a pending request.`),
            positiveUsageOf(await child.getRecord(childSessionId)),
            childSessionId,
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

      const usage =
        state.op === "wait" ? await collectTaskUsage(task, record) : positiveUsageOf(record);
      return await done(
        await childOutputOf(
          (settled) => host.history(child, childSessionId, settled),
          delivered,
          record,
          view,
        ),
        usage,
        childSessionId,
      );
    },

    start(input) {
      if (!isObject(input.input)) return undefined;
      const { background, prompt, taskId, timeoutSeconds } = input.input;
      const state: JsonValue | undefined =
        input.toolName === CORE_TASK_WAIT_TOOL_NAME
          ? {
              op: "wait",
              ...(typeof timeoutSeconds === "number" && { timeoutSeconds }),
            }
          : input.toolName === CORE_TASK_CANCEL_TOOL_NAME && typeof taskId === "string"
            ? { op: "cancel", taskId }
            : Object.hasOwn(subagents, input.toolName) && typeof prompt === "string"
              ? {
                  prompt,
                  target: input.toolName,
                  turnId: input.event.turnId,
                  ...(background === true && { background: true }),
                }
              : undefined;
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

const subagentsHarnessOptions = new WeakMap<
  Readonly<Record<string, CoreSubagentDefinition>>,
  SubagentsHarnessOptions
>();

export function subagentsHarness(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options?: SubagentsHarnessOptions,
): Harness {
  if (options !== undefined) subagentsHarnessOptions.set(subagents, options);
  const withSubagentContinuation: StackContinuationBuilder = (continuations, _harness, now) =>
    options?.storage === undefined ||
    continuations?.some((driver) => driver.kind === CORE_SUBAGENT_CONTINUATION_KIND)
      ? continuations
      : [
          ...(continuations ?? []),
          createCoreSubagentDriver(
            subagents,
            { ...options, now: options.now ?? now, storage: options.storage },
            options.parentApproval,
          ),
        ];
  return subagentToolsHarness(subagents, withSubagentContinuation, options?.parentApproval);
}
