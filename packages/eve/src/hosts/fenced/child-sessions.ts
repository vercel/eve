import { withoutActiveContextScope } from "#context/container.js";
import {
  AgentSessionRuntimeOverridesKey,
  AnswerRespondersKey,
  AuthKey,
  InitiatorAuthKey,
  SandboxKey,
  SessionIdKey,
  SteeredByKey,
  ToolStubsKey,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { RelayedAuthorizationCallbacksKey } from "#execution/core/core-step.js";
import * as SP from "#execution/core/sessions-port.js";
import { parkSession, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import { resolveAssistantStepText, type HarnessModelMessage } from "#harness/messages.js";
import { unchangedBy } from "#harness/session-machine/commit.js";
import {
  endChildTask,
  openChild,
  recordDelegatedUsage,
  settleMirroredInteractions,
  startChildTask,
} from "#harness/session-machine/transitions.js";
import { detachedContinuations, storedProjection } from "#harness/session-machine/view.js";
import { SessionLimitDeclinedError, throwIfTurnAborted } from "#harness/turn-cancellation.js";
import { hasActiveUsageSink, recordUsage } from "#harness/usage-sink.js";
import type {
  AuthorizationCallbackInput,
  HarnessStepInput,
  SessionStateMap,
} from "#harness/types.js";
import * as asks from "#hosts/fenced/durable-tools.js";
import type {
  ActorDeliverResult,
  FencedActorConfig,
  FencedActorRuntime,
} from "#hosts/fenced/fenced-actor.js";
import {
  casSessionRecord,
  isSessionDue,
  parseSessionRecord,
  sessionStorageKey,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { SESSION_STATE_KEYS, sessionStateSlot } from "#kernel/session-state.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { askedCall } from "#protocol/session-projection/reader.js";
import {
  answeredInteractionIds,
  openInteractions,
} from "#protocol/session-projection/selectors.js";
import type { CallRow, InteractionRow, SessionView } from "#protocol/session-projection/tables.js";
import type {
  AgentReasoningDefinition,
  ChildSandboxMode,
  ChildSharedSandboxBinding,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import type { SandboxState } from "#shared/sandbox-session.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { addTokenUsage, isPositiveTokenUsage } from "#shared/token-usage-math.js";

export {
  childIdOf,
  rootSessionIdOf,
  SUBAGENT_SESSION_MARKER,
  type ChildUsageAttribution,
} from "#execution/core/sessions-port.js";

const log = /*#__PURE__*/ createLogger("hosts.fenced.child-sessions");
const MARKER = SP.SUBAGENT_SESSION_MARKER;
const USAGE_KEYS = ["cacheReadTokens", "cacheWriteTokens", "inputTokens", "outputTokens"] as const;
const CANCELLED = "The subagent call was cancelled before it finished.";
const FAILED = "Subagent failed.";

export interface ChildSessionRuntimeOverrides {
  readonly childMetadata?: JsonObject;
  readonly model?: string | RuntimeModelReference;
  readonly reasoning?: AgentReasoningDefinition;
  readonly sandbox?: ChildSandboxMode;
  readonly sharedSandbox?: ChildSharedSandboxBinding;
}

export interface ChildSessionRecord {
  readonly auth?: SessionAuthContext | null;
  readonly cancelled?: true;
  readonly chargedUsage?: TokenUsage;
  readonly childMetadata?: JsonObject;
  readonly childSessionId: string;
  readonly closed?: true;
  readonly displayName?: string;
  readonly epoch?: number;
  readonly collected?: true;
  readonly deliveryId?: string;
  readonly error?: string;
  readonly initiator?: SessionAuthContext | null;
  readonly metadata?: JsonObject;
  readonly model?: string | RuntimeModelReference;
  readonly onSettle: SP.ChildSettlePolicy;
  readonly outputSchema?: JsonObject;
  readonly prompt?: string;
  readonly reasoning?: AgentReasoningDefinition;
  readonly relayApprovals: SP.ChildApprovalRelay;
  readonly resumable?: true;
  readonly route: readonly string[];
  readonly sandbox?: ChildSandboxMode;
  readonly seq?: number;
  readonly sharedSandbox?: ChildSharedSandboxBinding;
  readonly steeredBy?: readonly SessionAuthContext[];
  readonly target: string;
  readonly toolName?: string;
  readonly turnId?: string;
}

export const CHILD_SESSIONS_SLOT = sessionStateSlot<Readonly<Record<string, ChildSessionRecord>>>(
  SESSION_STATE_KEYS.childSessions,
);
export const readChildSessionsState = (state: SessionStateMap | undefined) =>
  CHILD_SESSIONS_SLOT.read(state) ?? {};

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
  subagent?(
    target: string,
    overrides?: ChildSessionRuntimeOverrides,
    childSessionId?: string,
  ): CoreActorRuntime | undefined;
  wakeTasks(
    sessionId: string,
    options?: { readonly abortSignal?: AbortSignal },
  ): Promise<ActorDeliverResult | undefined>;
}

export interface SubagentTaskRef {
  readonly cancelled?: true;
  readonly child: CoreActorRuntime;
  readonly childSessionId: string;
  readonly ownerId: string;
  readonly relayApprovals?: SP.ChildApprovalRelay;
  readonly taskId: string;
}

type InlineChildAgentDef = Exclude<
  Extract<SP.OpenChildSessionOptions, { readonly agent: unknown }>["agent"],
  string
>;

export interface ChildSessionsHostAdapter<TDef = InlineChildAgentDef> {
  readonly baseRoute?: readonly string[];
  readonly child: (
    target: string,
    definition: TDef,
    route: readonly string[],
    overrides?: ChildSessionRuntimeOverrides,
  ) => CoreActorRuntime;
  readonly childDriveOptions?: (
    parentSessionId: string,
    abortSignal: AbortSignal | undefined,
  ) => { readonly abortSignal?: AbortSignal };
  readonly history: (
    child: CoreActorRuntime,
    childSessionId: string,
    record: SessionRecord,
  ) => Promise<readonly HarnessModelMessage[]>;
  readonly now?: () => number;
  readonly onUsageCharged?: (
    parentSessionId: string,
    callId: string,
    childSessionId: string,
    usage: TokenUsage,
  ) => void;
  readonly parentRecord: (sessionId: string) => Promise<SessionRecord | undefined>;
  readonly patchStoredChild?: (
    sessionId: string,
    name: string,
    update: (cur: ChildSessionRecord | undefined) => ChildSessionRecord,
  ) => Promise<void>;
  readonly selfCopy?: () => TDef;
}

const viewOf = (r?: SessionRecord) => (r?.state ? storedProjection(r.state).view : undefined);
const isHumanOnly = (kind: string) => kind === "sign-in" || kind === "budget";
const toErrStr = (v: JsonValue) => (typeof v === "string" ? v : JSON.stringify(v));
const isPos = isPositiveTokenUsage;
const isEnded = (r?: SessionRecord) => viewOf(r)?.session.status === "ended";
const isDue = (r: SessionRecord | undefined, at: number) =>
  r !== undefined && !isEnded(r) && isSessionDue(r, at);

export const positiveUsageOf = (r?: SessionRecord) => {
  const u = viewOf(r)?.usage.total;
  return isPos(u) ? u : undefined;
};
export const addUsage = (a?: TokenUsage, b?: TokenUsage) => (!a ? b : !b ? a : addTokenUsage(a, b));

export function subtractUsage(t?: TokenUsage, c?: TokenUsage): TokenUsage | undefined {
  if (!t) return undefined;
  const o = {} as { -readonly [K in keyof TokenUsage]: TokenUsage[K] };
  let any = false;
  for (const k of USAGE_KEYS) if ((o[k] = Math.max(0, t[k] - (c?.[k] ?? 0))) > 0) any = true;
  if (t.costUsd !== undefined && (o.costUsd = Math.max(0, t.costUsd - (c?.costUsd ?? 0))) > 0)
    any = true;
  if (
    t.marketCostUsd !== undefined &&
    (o.marketCostUsd = Math.max(0, t.marketCostUsd - (c?.marketCostUsd ?? 0))) > 0
  )
    any = true;
  return any ? o : undefined;
}

function maxUsage(a?: TokenUsage, b?: TokenUsage): TokenUsage | undefined {
  if (!a || !b) return a ?? b;
  const o = {} as { -readonly [K in keyof TokenUsage]: TokenUsage[K] };
  for (const k of USAGE_KEYS) o[k] = Math.max(a[k], b[k]);
  if (a.costUsd !== undefined || b.costUsd !== undefined)
    o.costUsd = Math.max(a.costUsd ?? 0, b.costUsd ?? 0);
  if (a.marketCostUsd !== undefined || b.marketCostUsd !== undefined)
    o.marketCostUsd = Math.max(a.marketCostUsd ?? 0, b.marketCostUsd ?? 0);
  return o;
}

const matchesSignIn = (row: InteractionRow, cid: string, cb: AuthorizationCallbackInput) =>
  row.request.kind === "sign-in" &&
  ((row.origin?.interactionId ?? cid) === cb.attemptId ||
    ((row.origin?.interactionId ?? cid) === cb.connectionName &&
      row.request.signIn?.name === cb.connectionName));

const originOf = (
  row: InteractionRow,
  view: SessionView | undefined,
  sessionId: string,
  interactionId: string,
): NonNullable<InteractionRow["origin"]> => {
  if (row.origin) return row.origin;
  const call = view ? askedCall(view, row) : undefined;
  return { ...(call && { call }), interactionId, sessionId };
};

const toApprovalReq = (
  row: InteractionRow,
  view: SessionView | undefined,
  cid: string,
): SP.ChildSessionApprovalRequest => {
  const origin = originOf(row, view, cid, row.interactionId);
  return {
    ...(origin.call && { call: origin.call }),
    interactionId: row.interactionId,
    kind: row.request.kind,
    ...(row.request.prompt && { prompt: row.request.prompt }),
    request: row.request,
  };
};

export function createChildUsageLedger(onChildUsage?: (a: SP.ChildUsageAttribution) => void) {
  const byChild = new Map<string, { charged?: TokenUsage; observed?: TokenUsage }>();
  const transferred = new Set<string>();
  const slot = (id: string) => byChild.get(id) ?? (byChild.set(id, {}), byChild.get(id)!);
  return {
    byChild,
    markCharged(parentId: string, callId: string, childId: string, usage: TokenUsage) {
      if (!isPos(usage)) return;
      const e = slot(childId);
      e.charged = addUsage(e.charged, usage);
      e.observed = maxUsage(e.observed, e.charged);
      if (!subtractUsage(e.observed, e.charged)) byChild.delete(childId);
      if (parentId.includes(MARKER)) {
        slot(parentId).observed = addUsage(slot(parentId).observed, usage);
        transferred.add(`${parentId}\0${callId}`);
      }
    },
    observeCommit(childId: string, facts: readonly SessionEvent[]) {
      const split = childId.lastIndexOf(MARKER);
      const rootSessionId = SP.rootSessionIdOf(childId);
      if (split <= 0 || !rootSessionId) return;
      let delta: TokenUsage | undefined;
      for (const f of facts) {
        if (f.type !== "usage.recorded") continue;
        if (
          f.data.owner &&
          "callId" in f.data.owner &&
          transferred.delete(`${childId}\0${f.data.owner.callId}`)
        )
          continue;
        if (isPos(f.data.usage)) delta = addUsage(delta, f.data.usage);
      }
      if (!delta) return;
      slot(childId).observed = addUsage(slot(childId).observed, delta);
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

export const readRecordDirect = async (storage: SessionStorage, sessionId: string) => {
  const e = await storage.get(sessionStorageKey(sessionId));
  return e ? parseSessionRecord(e.value) : undefined;
};

export async function listChildGroups(storage: SessionStorage, sessionId: string) {
  const key = sessionStorageKey(sessionId);
  const nested = `${key}${MARKER}`;
  const out: {
    readonly children: Readonly<Record<string, ChildSessionRecord>>;
    readonly ownerId: string;
  }[] = [];
  for (const k of (await storage.list(key)).filter((k) => k === key || k.startsWith(nested))) {
    const raw = await storage.get(k);
    if (!raw) continue;
    const rec = parseSessionRecord(raw.value);
    const children = readChildSessionsState(rec.state);
    if (Object.keys(children).length) out.push({ children, ownerId: rec.sessionId });
  }
  return out;
}

export async function patchStoredChild(
  storage: SessionStorage,
  sid: string,
  name: string,
  update: (cur?: ChildSessionRecord) => ChildSessionRecord,
) {
  await casSessionRecord(storage, sid, (rec) => {
    if (!rec) return { kind: "done", result: undefined };
    const map = readChildSessionsState(rec.state);
    const state = CHILD_SESSIONS_SLOT.write(rec.state, { ...map, [name]: update(map[name]) });
    return { kind: "write", record: { ...rec, ...(state && { state }) }, result: undefined };
  });
}

export async function unchargedChildUsage(
  storage: SessionStorage,
  ledger: ReturnType<typeof createChildUsageLedger> | undefined,
  sid: string,
) {
  const byChild = new Map<string, { charged?: TokenUsage; observed?: TokenUsage }>();
  const merge = (id: string, o?: TokenUsage, c?: TokenUsage) => {
    const e = byChild.get(id) ?? (byChild.set(id, {}), byChild.get(id)!);
    e.observed = maxUsage(e.observed, o);
    e.charged = maxUsage(e.charged, c);
  };
  const prefix = `${sid}${MARKER}`;
  if (ledger)
    for (const [id, e] of ledger.byChild)
      if (id.startsWith(prefix)) merge(id, e.observed, e.charged);
  const visited = new Set<string>([sid]);
  const records = new Map<string, SessionRecord>();
  const queue: string[] = [sid];
  for (const { children } of await listChildGroups(storage, sid))
    for (const c of Object.values(children)) {
      const childRec = await readRecordDirect(storage, c.childSessionId);
      merge(c.childSessionId, positiveUsageOf(childRec), c.chargedUsage);
      if (childRec !== undefined && c.collected !== true && !visited.has(c.childSessionId)) {
        visited.add(c.childSessionId);
        records.set(c.childSessionId, childRec);
        queue.push(c.childSessionId);
      }
    }
  while (queue.length > 0) {
    const owner = queue.shift()!;
    const ownerView = viewOf(records.get(owner) ?? (await readRecordDirect(storage, owner)));
    if (!ownerView) continue;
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
  for (const e of byChild.values()) total = addUsage(total, subtractUsage(e.observed, e.charged));
  return total;
}

async function stopChild(child: CoreActorRuntime, cid: string, parentCtx?: StepRuntime["ctx"]) {
  const run = async (): Promise<boolean> => {
    const nested = await child.stopTasks(cid);
    const r = await child.getRecord(cid);
    if (
      r &&
      (r.pendingInputs.length ||
        r.ownerId ||
        activeTurnIdOf(storedProjection(r.state)) ||
        detachedContinuations(r.state).length > 0)
    )
      if ((await child.cancel(cid))?.status === "running") return false;
    return nested;
  };
  return parentCtx ? withoutActiveContextScope(run, parentCtx) : run();
}

async function childOutputOf(
  loadHistory: (r: SessionRecord) => Promise<readonly HarnessModelMessage[]>,
  delivered: ActorDeliverResult | undefined,
  record: SessionRecord | undefined,
  view: SessionView | undefined,
): Promise<{
  readonly isError: boolean;
  readonly outcome: "settled" | "failed" | "cancelled";
  readonly value: JsonValue;
}> {
  if (delivered?.cancelled) return { isError: true, outcome: "cancelled", value: CANCELLED };
  const turn = delivered?.settledTurn;
  if (turn) {
    return turn.isError
      ? {
          isError: true,
          outcome: "failed",
          value:
            typeof turn.output === "string" ? turn.output : JSON.stringify(turn.output ?? FAILED),
        }
      : { isError: false, outcome: "settled", value: (turn.output ?? "") as JsonValue };
  }
  const latestTurnId = view?.session.latestTurnId;
  const latest = latestTurnId ? view?.turns[latestTurnId] : undefined;
  if (latest?.outcome === "failed")
    return { isError: true, outcome: "failed", value: latest.error?.message ?? FAILED };
  if (latest?.outcome === "cancelled")
    return { isError: true, outcome: "cancelled", value: CANCELLED };
  const structured =
    view && latestTurnId
      ? (view.turns[latestTurnId]?.reply ?? [])
          .map((partId) => view.parts[partId])
          .find(
            (part) =>
              part !== undefined &&
              part.kind === "result" &&
              !(part.runId !== undefined && view.runs[part.runId]?.outcome === "abandoned"),
          )
      : undefined;
  if (structured !== undefined) {
    return { isError: false, outcome: "settled", value: (structured.value ?? null) as JsonValue };
  }
  return {
    isError: false,
    outcome: "settled",
    value: record ? (resolveAssistantStepText([...(await loadHistory(record))], "") ?? "") : "",
  };
}

async function raceAbortable(work: Promise<unknown>, signal?: AbortSignal) {
  if (!signal || signal.aborted) return signal ? undefined : void (await work);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((r) =>
    signal.addEventListener("abort", (onAbort = () => r()), { once: true }),
  );
  try {
    await Promise.race([work.catch(() => {}), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
  }
}

async function mirrorOrWithdraw(
  store: SessionStore,
  rows: readonly { childId: string; row: InteractionRow }[],
  childView?: SessionView,
) {
  const toWithdraw: InteractionRow[] = [];
  const mirrored: {
    interactionId: string;
    outcome: NonNullable<InteractionRow["outcome"]>;
    reason?: string;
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
        ...(c.reason && { reason: c.reason }),
      });
    } else toWithdraw.push(row);
  }
  if (mirrored.length) await store.apply(settleMirroredInteractions(store.view(), mirrored));
  await asks.withdrawAsks(store, toWithdraw, "asker-ended");
}

async function withdrawCallMirrors(store: SessionStore | undefined, callId: string) {
  if (!store) return;
  const prefix = `${callId}~`;
  const open = openInteractions(store.view().projection.view).filter((r) =>
    r.interactionId.startsWith(prefix),
  );
  if (open.length) await asks.withdrawAsks(store, open, "asker-ended");
}

export function withSubagentTasks<R extends FencedActorRuntime>(
  base: R,
  options: {
    readonly flushErrors?: (sessionId: string) => Promise<void>;
    readonly now?: () => number;
    readonly onTasksStopped?: (sessionId: string) => void;
    readonly rootOf: (sessionId: string) => Promise<string | undefined>;
    readonly subagent?: (
      target: string,
      overrides?: ChildSessionRuntimeOverrides,
      childSessionId?: string,
    ) => CoreActorRuntime | undefined;
    readonly subagentRuntime?: boolean;
    readonly tasksOf: (sessionId: string) => Promise<readonly SubagentTaskRef[]>;
  },
): R & CoreActorRuntime {
  const now = options.now ?? (() => Date.now());
  const stopIfEnded = async <T extends ActorDeliverResult | undefined>(sid: string, res: T) => (
    res?.exit?.kind === "ended" && (await self.stopTasks(sid)),
    res
  );
  const deliver = (async (sid, input, opts) => {
    if (input.authorizationCallbacks?.length) {
      const pending = await self.pending(sid);
      const own: AuthorizationCallbackInput[] = [];
      const byTarget = new Map<
        string,
        { cbs: AuthorizationCallbackInput[]; rt: CoreActorRuntime }
      >();
      for (const cb of input.authorizationCallbacks) {
        const owner = pending.find(
          (e) =>
            e.sessionId !== sid &&
            matchesSignIn(e.row, e.targetInteractionId ?? e.row.interactionId, cb),
        );
        if (!owner) own.push(cb);
        else
          (
            byTarget.get(owner.sessionId) ??
            (byTarget.set(owner.sessionId, { cbs: [], rt: owner.runtime }),
            byTarget.get(owner.sessionId)!)
          ).cbs.push(cb);
      }
      let last: ActorDeliverResult | undefined;
      for (const [tid, g] of byTarget)
        last = await g.rt.deliver(tid, { authorizationCallbacks: g.cbs }, opts);
      if (last) {
        const { authorizationCallbacks: _, ...rest } = input;
        if (
          !own.length &&
          rest.message === undefined &&
          !rest.answers?.length &&
          !rest.runtimeActionResults?.length &&
          rest.delegatedUsage === undefined
        )
          return last;
        input = own.length ? { ...rest, authorizationCallbacks: own } : rest;
      }
    }
    const delivered = await stopIfEnded(sid, await base.deliver(sid, input, opts));
    await options.flushErrors?.(sid);
    return delivered;
  }) as R["deliver"];

  const self: R & CoreActorRuntime = {
    ...base,
    deliver,
    subagent: (t, overrides, childSessionId) => options.subagent?.(t, overrides, childSessionId),
    async pending(sid) {
      const v = viewOf(await base.getRecord(sid));
      const own = v ? openInteractions(v) : [];
      const callFor = (sv: SessionView | undefined, r: InteractionRow) =>
        "callId" in r.subject ? sv?.calls[r.subject.callId] : undefined;
      const adopted = new Set<string>();
      const seen = new Set<string>();
      const found: CorePendingRequest[] = [];
      for (const {
        cancelled,
        child,
        childSessionId,
        ownerId,
        relayApprovals,
        taskId,
      } of await options.tasksOf(sid)) {
        if (cancelled) continue;
        const ownerPrefix = ownerId === sid ? "" : `${ownerId.slice(sid.length + MARKER.length)}~`;
        const childView = viewOf(await child.getRecord(childSessionId));
        for (const entry of await child.pending(childSessionId)) {
          const { row: cr } = entry;
          if (relayApprovals === "parent" && !isHumanOnly(cr.request.kind)) continue;
          const tid = entry.targetInteractionId ?? cr.interactionId;
          const origin = originOf(cr, childView, entry.sessionId, tid);
          const key = `${origin.sessionId}:${origin.interactionId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const mirror = own.find(
            (r) =>
              r.origin?.sessionId === origin.sessionId &&
              r.origin.interactionId === origin.interactionId,
          );
          if (mirror) adopted.add(mirror.interactionId);
          const row = {
            ...(mirror ?? cr),
            interactionId: `${ownerPrefix}${taskId}~${cr.interactionId}`,
            origin,
          };
          const mc = mirror ? (entry.call ?? callFor(v, mirror)) : undefined;
          found.push(
            mirror
              ? {
                  ...(mc && { call: mc }),
                  row,
                  runtime: self,
                  sessionId: sid,
                  targetInteractionId: mirror.interactionId,
                }
              : { ...entry, row, targetInteractionId: tid },
          );
        }
      }
      return [
        ...own
          .filter((r) => !adopted.has(r.interactionId))
          .map((row) => ({
            ...(callFor(v, row) && { call: callFor(v, row) }),
            row,
            runtime: self,
            sessionId: sid,
          })),
        ...found,
      ];
    },
    async scanDueAlarms(at?: number) {
      const due = new Set<string>();
      for (const id of await base.scanDueAlarms(at)) {
        const root = await options.rootOf(id);
        if (root && !due.has(root) && (root === id || !isEnded(await base.getRecord(root))))
          due.add(root);
      }
      return [...due];
    },
    async stopTasks(sid) {
      let ok = true;
      for (const { child, childSessionId } of await options.tasksOf(sid))
        if (!(await stopChild(child, childSessionId))) ok = false;
      if (ok) options.onTasksStopped?.(sid);
      return ok;
    },
    async wake(sid, opts) {
      if (!options.subagentRuntime && sid.includes(MARKER))
        throw new Error(
          `Cannot wake subagent session "${sid}" directly through a root actor runtime.`,
        );
      const woke = await self.wakeTasks(sid, opts);
      if (woke && !isDue(await base.getRecord(sid), now())) return woke;
      const res = await stopIfEnded(sid, (await base.wake(sid, opts)) ?? woke);
      await options.flushErrors?.(sid);
      return res;
    },
    async wakeTasks(sid, opts) {
      const tasks = await options.tasksOf(sid);
      if (tasks.length === 0) return undefined;
      const ended = isEnded(await base.getRecord(sid));
      let last: ActorDeliverResult | undefined;
      for (const { cancelled, child, childSessionId } of tasks) {
        if (ended || cancelled) {
          await stopChild(child, childSessionId);
          continue;
        }
        if (isDue(await child.getRecord(childSessionId), now()))
          last = (await child.wake(childSessionId, opts)) ?? last;
        last = (await child.wakeTasks(childSessionId, opts)) ?? last;
      }
      return last;
    },
  };
  return self;
}

export const childOverridesOf = (
  rec: Pick<
    ChildSessionRecord,
    "childMetadata" | "model" | "reasoning" | "sandbox" | "sharedSandbox"
  >,
): ChildSessionRuntimeOverrides | undefined =>
  rec.model === undefined &&
  rec.reasoning === undefined &&
  rec.childMetadata === undefined &&
  rec.sandbox === undefined &&
  rec.sharedSandbox === undefined
    ? undefined
    : {
        ...(rec.childMetadata !== undefined && { childMetadata: rec.childMetadata }),
        ...(rec.model !== undefined && { model: rec.model }),
        ...(rec.reasoning !== undefined && { reasoning: rec.reasoning }),
        ...(rec.sandbox !== undefined && { sandbox: rec.sandbox }),
        ...(rec.sharedSandbox !== undefined && { sharedSandbox: rec.sharedSandbox }),
      };

export function createChildSessionsHost<TDef extends object = InlineChildAgentDef>(
  predefined: Readonly<Record<string, TDef>>,
  adapter: ChildSessionsHostAdapter<TDef>,
): SP.ChildSessionsHostPort & {
  readonly dynamicTarget: (target: string) => CoreActorRuntime | undefined;
  readonly flushErrors: (parentSessionId: string) => Promise<void>;
  readonly hasTargets: () => boolean;
  readonly releaseChildren: (parentSessionId: string) => void;
  readonly subagent: (
    target: string,
    overrides?: ChildSessionRuntimeOverrides,
    childSessionId?: string,
  ) => CoreActorRuntime | undefined;
} {
  const runtimes = new Map<string, CoreActorRuntime>();
  const overrideRuntimes = new Map<string, CoreActorRuntime>();
  const liveChildRuntimes = new Map<string, CoreActorRuntime>();
  const MAX_OVERRIDE_RUNTIMES = 32;
  const cacheBounded = (
    cache: Map<string, CoreActorRuntime>,
    key: string,
    runtime: CoreActorRuntime,
  ): CoreActorRuntime => {
    cache.delete(key);
    cache.set(key, runtime);
    while (cache.size > MAX_OVERRIDE_RUNTIMES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return runtime;
  };
  const stableOverrideKey = (target: string, overrides: ChildSessionRuntimeOverrides): string => {
    const model = overrides.model;
    const stableModel =
      model === undefined || typeof model === "string"
        ? model
        : Object.fromEntries(
            Object.entries(model)
              .filter(([, value]) => value !== undefined)
              .sort(([a], [b]) => a.localeCompare(b)),
          );
    return `${target}\0${JSON.stringify({
      childMetadata: overrides.childMetadata,
      model: stableModel,
      reasoning: overrides.reasoning,
      sandbox: overrides.sandbox,
      sharedSandbox: overrides.sharedSandbox,
    })}`;
  };
  const dynamicDefs = new Map<string, TDef>();
  const running = new Map<string, Promise<unknown>>();
  const liveErrors = new Map<string, string>();
  const claimedWaits = new Set<string>();
  const baseRoute = adapter.baseRoute ?? [];
  const now = adapter.now ?? (() => Date.now());
  let memoizedSelfDef: TDef | undefined;

  const hasDetachedOwner = (store: SessionStore | undefined, taskId: string): boolean =>
    (store?.view().turn.detached ?? []).some(
      (entry) => (entry.task?.taskId ?? entry.callId) === taskId,
    );

  const runtimeFor = (
    target: string,
    inlineDef?: TDef,
    overrides?: ChildSessionRuntimeOverrides,
    childSessionId?: string,
  ) => {
    const def =
      inlineDef ??
      (Object.hasOwn(predefined, target)
        ? predefined[target]
        : (dynamicDefs.get(target) ??
          (target === "agent" && adapter.selfCopy !== undefined
            ? (memoizedSelfDef ??= adapter.selfCopy())
            : undefined)));
    if (!def) return undefined;
    if (inlineDef && !Object.hasOwn(predefined, target)) dynamicDefs.set(target, inlineDef);
    const hasOverrides = overrides !== undefined && childOverridesOf(overrides) !== undefined;
    if (!hasOverrides) {
      return (
        runtimes.get(target) ??
        (runtimes.set(target, adapter.child(target, def, [...baseRoute, target])),
        runtimes.get(target)!)
      );
    }
    if (childSessionId !== undefined) {
      const live = liveChildRuntimes.get(childSessionId);
      if (live !== undefined) return live;
    }
    const isDynamicBinding =
      overrides.model !== undefined &&
      typeof overrides.model !== "string" &&
      overrides.model.dynamicBinding !== undefined;
    const rt = isDynamicBinding
      ? adapter.child(target, def, [...baseRoute, target], overrides)
      : (() => {
          const key = stableOverrideKey(target, overrides);
          const cached = overrideRuntimes.get(key);
          return cacheBounded(
            overrideRuntimes,
            key,
            cached ?? adapter.child(target, def, [...baseRoute, target], overrides),
          );
        })();
    if (childSessionId !== undefined) liveChildRuntimes.set(childSessionId, rt);
    return rt;
  };
  const readMap = async (pid: string, store?: SessionStore) =>
    readChildSessionsState(
      store ? store.session().state : (await adapter.parentRecord(pid))?.state,
    );
  const assertLiveChildInvariant = (
    name: string,
    existing: ChildSessionRecord | undefined,
    next: ChildSessionRecord,
  ) => {
    if (!existing || existing.closed || next.childSessionId !== existing.childSessionId) return;
    if (existing.target !== next.target) {
      throw new Error(`Child session "${name}" is already open for target "${existing.target}".`);
    }
    if (existing.relayApprovals === "human" && next.relayApprovals !== "human") {
      throw new Error(`Cannot downgrade live child session "${name}" from human approval relay.`);
    }
  };
  const writeEntry = async (
    pid: string,
    name: string,
    next: ChildSessionRecord,
    store?: SessionStore,
  ) => {
    if (!store) {
      return void (await adapter.patchStoredChild?.(pid, name, (existing) => {
        assertLiveChildInvariant(name, existing, next);
        return next;
      }));
    }
    const cur = store.session();
    const existing = readChildSessionsState(cur.state)[name];
    assertLiveChildInvariant(name, existing, next);
    const state = CHILD_SESSIONS_SLOT.write(cur.state, {
      ...readChildSessionsState(cur.state),
      [name]: next,
    });
    store.setSession({ ...cur, ...(state && { state }) });
  };
  const authOf = (
    rec: Partial<ChildSessionRecord>,
    ctx?: StepRuntime["ctx"],
    store?: SessionStore,
  ) => {
    const pAuth = ctx?.get(AuthKey);
    const auth = rec.auth !== undefined ? rec.auth : pAuth;
    const initiator =
      rec.initiator !== undefined
        ? rec.initiator
        : ctx?.has(InitiatorAuthKey)
          ? (ctx.get(InitiatorAuthKey) ?? null)
          : pAuth;
    const steeredBy = rec.steeredBy !== undefined ? rec.steeredBy : ctx?.get(SteeredByKey);
    const tid = store?.position().turnId;
    const metadata =
      rec.metadata ?? (tid ? store?.view().projection.view.turns[tid]?.metadata : undefined);
    const parentStubs = ctx?.get(ToolStubsKey);
    const childToolStubs =
      parentStubs !== undefined && rec.target !== undefined
        ? {
            ...parentStubs,
            agentPath: parentStubs.agentPath
              ? `${parentStubs.agentPath}/${rec.target}`
              : rec.target,
          }
        : undefined;
    return {
      ...(auth !== undefined && { auth }),
      ...(initiator !== undefined && { initiator }),
      ...(steeredBy?.length && { steeredBy }),
      ...(metadata && { metadata }),
      ...(childToolStubs !== undefined && { toolStubs: childToolStubs }),
    };
  };
  const chargeChildUsage = async (
    parentId: string,
    chargeCallId: string,
    childId: string,
    delta: TokenUsage | undefined,
    store: SessionStore | undefined,
  ): Promise<boolean> => {
    if (!delta) return false;
    if (store) {
      await store.apply(recordDelegatedUsage(store.view(), chargeCallId, delta));
    } else if (hasActiveUsageSink()) {
      await recordUsage(delta);
    } else {
      return false;
    }
    adapter.onUsageCharged?.(parentId, chargeCallId, childId, delta);
    return true;
  };
  const taskIdOf = (name: string, rec?: { readonly epoch?: number }) =>
    rec?.epoch !== undefined ? `${name}:r${rec.epoch}` : name;
  const emitEnded = async (
    store: SessionStore | undefined,
    taskId: string,
    outcome: "completed" | "failed" | "cancelled",
    error?: string,
    reason?: string,
  ) => {
    if (!store || store.view().projection.view.tasks[taskId]?.status !== "running") return;
    await store.apply(
      unchangedBy(
        endChildTask(
          {
            outcome,
            ...(reason && { reason }),
            ...(error && { error: { code: "SUBAGENT_FAILED", message: error } }),
            taskId,
          },
          store.position().turnId,
        ),
        store.view().turn,
      ),
    );
  };
  const statusOf = async (
    name: string,
    rec: ChildSessionRecord,
  ): Promise<SP.ChildSessionStatus> => {
    const base = {
      childSessionId: rec.childSessionId,
      ...(rec.childMetadata !== undefined && { metadata: rec.childMetadata }),
      name,
      ...(rec.resumable === true && { resumable: true }),
      target: rec.target,
      ...(rec.toolName !== undefined && { toolName: rec.toolName }),
    };
    const err = liveErrors.get(rec.childSessionId) ?? rec.error;
    if (rec.closed) return { ...base, state: "closed" };
    if (rec.cancelled) return { ...base, state: "cancelled" };
    if (err) return { ...base, error: err, state: "failed" };
    const child = runtimeFor(rec.target, undefined, childOverridesOf(rec), rec.childSessionId);
    if (!child) return { ...base, error: `Unknown subagent "${rec.target}".`, state: "failed" };
    if (running.has(rec.childSessionId)) return { ...base, state: "working" };
    const cr = await child.getRecord(rec.childSessionId);
    if (isEnded(cr)) return { ...base, state: "closed" };
    const view = viewOf(cr);
    const open = view ? openInteractions(view) : [];
    if (open.length)
      return {
        ...base,
        pendingApprovals: open.map((r) => toApprovalReq(r, view, rec.childSessionId)),
        state: rec.relayApprovals === "parent" ? "waiting_approval" : "waiting_human",
      };
    if (cr?.wakeAt !== undefined && !isEnded(cr))
      return { ...base, state: "working", wakeAt: cr.wakeAt };
    const lastTurn = view
      ? Object.values(view.turns)
          .sort((a, b) => a.introducedAt - b.introducedAt)
          .at(-1)
      : undefined;
    if (!lastTurn) return { ...base, state: "idle" };
    if (lastTurn.status !== "settled") return { ...base, state: "working" };
    const out = await childOutputOf(
      (s) => adapter.history(child, rec.childSessionId, s),
      undefined,
      cr,
      view,
    );
    const usage = subtractUsage(positiveUsageOf(cr), rec.chargedUsage);
    return out.isError
      ? {
          ...base,
          error: toErrStr(out.value),
          state: out.outcome === "cancelled" ? "cancelled" : "failed",
          ...(usage && { usage }),
        }
      : {
          ...base,
          output: out.value,
          state: rec.collected === true && rec.resumable === true ? "idle" : "completed",
          ...(usage && { usage }),
        };
  };

  const createPort: SP.ChildSessionsHostPort["createPort"] = (env) => {
    const pid = () => {
      const id = env.store?.session().sessionId ?? env.ctx?.get(SessionIdKey);
      if (!id) throw new Error("Cannot access ctx.sessions without an active parent sessionId.");
      return id;
    };
    const outside = <T>(fn: () => T) => (env.ctx ? withoutActiveContextScope(fn, env.ctx) : fn());
    const answerChild = async (
      name: string,
      interactionId: string,
      optionId: string,
      text?: string,
    ) => {
      const rec = (await readMap(pid(), env.store))[name];
      if (!rec || rec.closed) throw new Error(`Unknown child session "${name}".`);
      if (rec.relayApprovals !== "parent")
        throw new Error(
          `Child session "${name}" requires human approval (relayApprovals: "human").`,
        );
      const child = runtimeFor(rec.target, undefined, childOverridesOf(rec), rec.childSessionId);
      if (!child) throw new Error(`Unknown subagent "${rec.target}".`);
      const row = viewOf(await child.getRecord(rec.childSessionId))?.interactions[interactionId];
      if (!row || row.status !== "open")
        throw new Error(`No open interaction "${interactionId}" on child "${name}".`);
      if (isHumanOnly(row.request.kind))
        throw new Error(
          `Interaction "${interactionId}" (${row.request.kind}) must be answered by a human.`,
        );
      const responseId = `parent-${optionId}:${crypto.randomUUID()}`;
      const deliveryId = `parent-relay:${responseId}`;
      const responder = env.ctx?.get(AuthKey) ?? env.ctx?.get(InitiatorAuthKey) ?? null;
      await outside(() =>
        child.deliver(rec.childSessionId, {
          answers: [
            { deliveryId, interactionId, optionId, ...(text && { text }), responder, responseId },
          ],
          deliveries: [{ deliveryId, parts: [] }],
        }),
      );
      return await statusOf(name, rec);
    };
    const finalizeClosedChild = async (
      p: string,
      name: string,
      rec: ChildSessionRecord,
      childRecord: SessionRecord | undefined,
      persistClosed: boolean,
    ) => {
      const total = positiveUsageOf(childRecord);
      const delta = subtractUsage(total, rec.chargedUsage);
      const canBill = env.store !== undefined || hasActiveUsageSink();
      if (persistClosed) {
        await writeEntry(
          p,
          name,
          {
            ...rec,
            ...(total && canBill && { chargedUsage: total }),
            closed: true,
            collected: true,
          },
          env.store,
        );
      }
      if (delta && canBill) {
        await chargeChildUsage(p, env.callId, rec.childSessionId, delta, env.store);
      }
      const taskId = taskIdOf(name, rec);
      if (!hasDetachedOwner(env.store, taskId)) {
        await emitEnded(env.store, taskId, "completed", undefined, "closed");
      }
      liveChildRuntimes.delete(rec.childSessionId);
    };

    return {
      approve: (n, id, a) => answerChild(n, id, a?.optionId ?? "approve", a?.text),
      async cancel(name) {
        const p = pid();
        const rec = (await readMap(p, env.store))[name];
        if (rec) {
          const child = runtimeFor(
            rec.target,
            undefined,
            childOverridesOf(rec),
            rec.childSessionId,
          );
          if (child) {
            await stopChild(child, rec.childSessionId, env.ctx);
            await outside(() => running.get(rec.childSessionId));
            const total = positiveUsageOf(await child.getRecord(rec.childSessionId));
            const delta = subtractUsage(total, rec.chargedUsage);
            const canBill = env.store !== undefined || hasActiveUsageSink();
            await writeEntry(
              p,
              name,
              {
                ...rec,
                ...(total && canBill && { chargedUsage: total }),
                cancelled: true,
                collected: true,
              },
              env.store,
            );
            if (delta && canBill) {
              await chargeChildUsage(p, env.callId, rec.childSessionId, delta, env.store);
            }
          }
          liveChildRuntimes.delete(rec.childSessionId);
        } else {
          const orphanId = SP.childIdOf(p, name);
          const workName = env.store?.view().turn.batches.find((b) => env.callId in b.work)?.work[
            env.callId
          ]?.call.toolName;
          const orphanRt = workName ? runtimeFor(workName) : undefined;
          if (orphanRt && (await orphanRt.getRecord(orphanId)))
            await stopChild(orphanRt, orphanId, env.ctx);
        }
        await withdrawCallMirrors(env.store, env.callId);
        if (rec) {
          const taskId = taskIdOf(name, rec);
          if (!hasDetachedOwner(env.store, taskId)) {
            await emitEnded(env.store, taskId, "cancelled", undefined, "task-cancel");
          }
        }
      },
      async close(name) {
        const p = pid();
        const rec = (await readMap(p, env.store))[name];
        if (!rec) return;
        const child = runtimeFor(rec.target, undefined, childOverridesOf(rec), rec.childSessionId);
        let childRecord: SessionRecord | undefined;
        if (child) {
          await stopChild(child, rec.childSessionId, env.ctx);
          await outside(() => running.get(rec.childSessionId));
          await outside(() => child.end(rec.childSessionId, "closed").catch(() => {}));
          childRecord = await child.getRecord(rec.childSessionId);
        }
        await withdrawCallMirrors(env.store, env.callId);
        await finalizeClosedChild(p, name, rec, childRecord, true);
      },
      deny: (n, id, reason) => answerChild(n, id, "deny", reason),
      async open(name, options) {
        const p = pid();
        const existing = (await readMap(p, env.store))[name];
        const target =
          options.inherit === "parent"
            ? "agent"
            : typeof options.agent === "string"
              ? options.agent
              : (options.target ?? options.agent.id ?? options.agent.name ?? name);
        let sharedSandbox: ChildSharedSandboxBinding | undefined;
        if (options.sandbox === "shared") {
          const parentOverrides = env.ctx?.get(AgentSessionRuntimeOverridesKey);
          const ownerSessionId = parentOverrides?.sharedSandbox?.ownerSessionId ?? p;
          const liveAccess = env.ctx?.get(SandboxKey);
          let sandboxState: SandboxState | undefined =
            env.store?.session().sandboxState ?? parentOverrides?.sharedSandbox?.sandboxState;
          if (liveAccess !== undefined) {
            const captured = await liveAccess.captureState();
            if (captured.session !== null) {
              sandboxState = captured;
            } else {
              await liveAccess.open();
              const opened = await liveAccess.captureState();
              if (opened.session !== null) sandboxState = opened;
            }
          }
          if (sandboxState !== undefined && sandboxState.session !== null) {
            sharedSandbox = { ownerSessionId, sandboxState };
          }
        }
        const openOverrides = childOverridesOf({
          childMetadata: options.metadata,
          model: options.model,
          reasoning: options.reasoning,
          sandbox: options.sandbox,
          sharedSandbox,
        });
        const inlineDef =
          options.inherit === "parent" || typeof options.agent === "string"
            ? undefined
            : (options.agent as TDef);
        const existingRecord =
          existing && !existing.closed
            ? await runtimeFor(
                existing.target,
                undefined,
                childOverridesOf(existing),
                existing.childSessionId,
              )?.getRecord(existing.childSessionId)
            : undefined;
        const existingEnded = existing !== undefined && !existing.closed && isEnded(existingRecord);
        const reopening = existing?.closed === true || existingEnded;
        const live = reopening ? undefined : existing;
        const child = runtimeFor(target, inlineDef, openOverrides, live?.childSessionId);
        if (!child) throw new Error(`Unknown subagent "${target}".`);
        if (existingEnded) {
          await finalizeClosedChild(p, name, existing, existingRecord, false);
        }
        const turnTag =
          env.store?.position().turnId ?? `seq_${env.store?.position().sequence ?? 0}`;
        const relayApprovals = options.relayApprovals ?? live?.relayApprovals ?? "human";
        const onSettle = options.onSettle ?? live?.onSettle ?? "manual";
        const resumable =
          options.resumable === true ? true : live?.resumable === true ? true : undefined;
        const displayName = options.displayName ?? live?.displayName;
        const toolName = options.toolName ?? live?.toolName;
        if (live) {
          if (live.target !== target) {
            throw new Error(`Child session "${name}" is already open for target "${live.target}".`);
          }
          if (live.relayApprovals === "human" && relayApprovals !== "human") {
            throw new Error(
              `Cannot downgrade live child session "${name}" from human approval relay.`,
            );
          }
        }
        const epoch = reopening ? (existing.epoch ?? 0) + 1 : existing?.epoch;
        let cid = reopening
          ? SP.childIdOf(p, `${turnTag}:${name}:r${epoch}`)
          : (existing?.childSessionId ?? SP.childIdOf(p, name));
        if (!existing) {
          const prev = await child.getRecord(cid);
          const did = `subagent:${turnTag}:${name}`;
          if (
            prev &&
            prev.deliveredIds?.includes(did) !== true &&
            !prev.pendingInputs.some((i) => i.deliveries?.some((d) => d.deliveryId === did))
          )
            cid = SP.childIdOf(p, `${turnTag}:${name}`);
        }
        const rec: ChildSessionRecord = live
          ? {
              ...live,
              ...(displayName !== undefined && { displayName }),
              onSettle,
              ...(options.outputSchema !== undefined && { outputSchema: options.outputSchema }),
              relayApprovals,
              ...(resumable && { resumable }),
              ...(toolName !== undefined && { toolName }),
            }
          : {
              ...authOf({}, env.ctx, env.store),
              ...(options.metadata !== undefined && { childMetadata: options.metadata }),
              childSessionId: cid,
              ...(displayName !== undefined && { displayName }),
              ...(epoch !== undefined && { epoch }),
              ...(options.model !== undefined && { model: options.model }),
              onSettle,
              ...(options.outputSchema !== undefined && { outputSchema: options.outputSchema }),
              ...(options.reasoning !== undefined && { reasoning: options.reasoning }),
              relayApprovals,
              ...(resumable && { resumable }),
              route: [...baseRoute, target],
              ...(options.sandbox !== undefined && { sandbox: options.sandbox }),
              ...(sharedSandbox !== undefined && { sharedSandbox }),
              target,
              ...(toolName !== undefined && { toolName }),
              turnId: env.store?.position().turnId,
            };
        if (openOverrides !== undefined && !liveChildRuntimes.has(rec.childSessionId)) {
          liveChildRuntimes.set(rec.childSessionId, child);
        }
        const turnId = env.store?.position().turnId;
        const emittedName = displayName ?? target;
        if (env.store && turnId) {
          const view = env.store.view().projection.view;
          if (!view.children[rec.childSessionId]) {
            await env.store.apply(
              unchangedBy(
                openChild(
                  {
                    name: emittedName,
                    owner: { callId: env.callId },
                    sessionId: rec.childSessionId,
                    stream: `/eve/v1/session/${encodeURIComponent(rec.childSessionId)}/stream`,
                    ...(displayName !== undefined && { target }),
                  },
                  { turnId },
                ),
                env.store.view().turn,
              ),
            );
          }
          const taskId = taskIdOf(name, rec);
          if (
            onSettle === "deliver" &&
            resumable !== true &&
            toolName === undefined &&
            !view.tasks[taskId] &&
            view.calls[env.callId]
          ) {
            await env.store.apply(
              unchangedBy(
                startChildTask(
                  { kind: "agent", name: emittedName, startedBy: { callId: env.callId }, taskId },
                  { turnId },
                ),
                env.store.view().turn,
              ),
            );
          }
        }
        await writeEntry(p, name, rec, env.store);
        return await statusOf(name, rec);
      },
      async ready(names) {
        const map = await readMap(pid(), env.store);
        const entries = names
          ? names.flatMap((n) => (map[n] ? [[n, map[n]!] as const] : []))
          : Object.entries(map);
        const events: SP.ChildSessionEvent[] = [];
        for (const [name, rec] of entries) {
          if (rec.closed || rec.collected) continue;
          const st = await statusOf(name, rec);
          const base = { childSessionId: rec.childSessionId, name, target: rec.target };
          if (st.state === "waiting_approval" && st.pendingApprovals?.length)
            events.push({ ...base, approval: st.pendingApprovals[0], kind: "approval_needed" });
          else if (st.state === "completed")
            events.push({
              ...base,
              kind: "settled",
              output: st.output,
              ...(st.usage && { usage: st.usage }),
            });
          else if (st.state === "failed" || st.state === "cancelled")
            events.push({
              ...base,
              error: st.error,
              kind: st.state,
              ...(st.usage && { usage: st.usage }),
            });
        }
        return events;
      },
      async send(name, message) {
        const p = pid();
        const rec = (await readMap(p, env.store))[name];
        if (!rec || rec.closed) throw new Error(`Unknown or closed child session "${name}".`);
        const child = runtimeFor(rec.target, undefined, childOverridesOf(rec), rec.childSessionId);
        if (!child) throw new Error(`Unknown subagent "${rec.target}".`);
        const childRecord = await child.getRecord(rec.childSessionId);
        if (isEnded(childRecord)) {
          await finalizeClosedChild(p, name, rec, childRecord, true);
          throw new Error(`Unknown or closed child session "${name}".`);
        }
        const currentStatus = await statusOf(name, rec);
        if (
          (currentStatus.state === "working" ||
            currentStatus.state === "waiting_approval" ||
            currentStatus.state === "waiting_human") &&
          env.ctx !== undefined
        ) {
          SP.assertSameSteeringPrincipal(
            name,
            rec.auth,
            env.ctx.get(AuthKey),
            env.ctx.get(SteeredByKey),
          );
        }
        const turnTag =
          rec.turnId ??
          env.store?.position().turnId ??
          `seq_${env.store?.position().sequence ?? 0}`;
        const seq = (rec.seq ?? 0) + 1;
        const deliveryKey =
          rec.epoch !== undefined ? `${turnTag}:${name}:r${rec.epoch}` : `${turnTag}:${name}`;
        const deliveryId = seq === 1 ? `subagent:${deliveryKey}` : `subagent:${deliveryKey}:${seq}`;
        const {
          auth: _prevAuth,
          initiator: _prevInitiator,
          metadata: _prevMetadata,
          steeredBy: _prevSteeredBy,
          ...baseRec
        } = rec;
        const auth =
          env.ctx !== undefined
            ? authOf({ target: rec.target }, env.ctx, env.store)
            : authOf(rec, env.ctx, env.store);
        const updated: ChildSessionRecord = {
          ...baseRec,
          ...auth,
          cancelled: undefined,
          collected: undefined,
          deliveryId,
          error: undefined,
          prompt: message,
          seq,
        };
        liveErrors.delete(rec.childSessionId);
        await writeEntry(p, name, updated, env.store);
        if (rec.onSettle === "deliver") {
          const parentRec = await adapter.parentRecord(p);
          if (
            env.runtime?.config.abortSignal?.aborted ||
            parentRec?.cancelRequested ||
            isEnded(parentRec)
          ) {
            await stopChild(child, rec.childSessionId, env.ctx);
            throw new Error(CANCELLED);
          }
          const prev = running.get(rec.childSessionId);
          const work = (async () => {
            try {
              await outside(() =>
                child.deliver(rec.childSessionId, {
                  ...auth,
                  deliveries: [{ deliveryId, parts: [{ kind: "text", text: message }] }],
                  message,
                  ...(rec.outputSchema !== undefined && { outputSchema: rec.outputSchema }),
                }),
              );
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              liveErrors.set(rec.childSessionId, msg);
              log.error("a background subagent task failed", {
                error,
                sessionId: rec.childSessionId,
                taskId: name,
              });
              await adapter
                .patchStoredChild?.(p, name, (c) => ({ ...(c ?? updated), error: msg }))
                .catch(() => {});
            } finally {
              if (prev) await prev.catch(() => {});
            }
          })();
          const tracked = work.finally(
            () => running.get(rec.childSessionId) === tracked && running.delete(rec.childSessionId),
          );
          running.set(rec.childSessionId, tracked);
        }
        return { childSessionId: rec.childSessionId, name, state: "working", target: rec.target };
      },
      async status(name) {
        const map = await readMap(pid(), env.store);
        return name !== undefined
          ? map[name]
            ? [await statusOf(name, map[name]!)]
            : []
          : await Promise.all(Object.entries(map).map(([k, v]) => statusOf(k, v)));
      },
      async targets() {
        const descriptionOf = (def: unknown): string => {
          const raw = isObject(def) ? Reflect.get(def, "description") : undefined;
          return typeof raw === "string" ? raw : "";
        };
        const out: Record<string, { readonly description: string }> = {};
        for (const [name, def] of Object.entries(predefined)) {
          out[name] = { description: descriptionOf(def) };
        }
        for (const [name, def] of dynamicDefs) {
          if (!Object.hasOwn(out, name)) out[name] = { description: descriptionOf(def) };
        }
        if (!Object.hasOwn(out, "agent") && adapter.selfCopy !== undefined) {
          out.agent = { description: descriptionOf((memoizedSelfDef ??= adapter.selfCopy())) };
        }
        return out;
      },
    };
  };

  return {
    createPort,
    dynamicTarget: (t) => runtimes.get(t),
    hasTargets: () =>
      Object.keys(predefined).length > 0 ||
      dynamicDefs.size > 0 ||
      runtimes.size > 0 ||
      overrideRuntimes.size > 0 ||
      liveChildRuntimes.size > 0,
    releaseChildren(parentSessionId) {
      const prefix = `${parentSessionId}${SP.SUBAGENT_SESSION_MARKER}`;
      for (const childSessionId of liveChildRuntimes.keys()) {
        if (childSessionId.startsWith(prefix)) liveChildRuntimes.delete(childSessionId);
      }
    },
    inspectChildWaits(runtime, store, summaries) {
      const cbs = runtime.ctx.get(RelayedAuthorizationCallbacksKey);
      const { interactions } = store.view().projection.view;
      const map = readChildSessionsState(store.session().state);
      const entries = [
        ...(store.view().turn.continuations ?? []),
        ...(store.view().turn.detached ?? []),
      ];
      return summaries.map((s) => {
        if (cbs?.length) {
          const p = `${s.callId}~`;
          const hit = s.waiting?.askIds?.some((id) => {
            const row = interactions[id];
            return (
              row?.status === "open" &&
              cbs.some((cb) => matchesSignIn(row, id.startsWith(p) ? id.slice(p.length) : id, cb))
            );
          });
          if (hit) {
            const { waiting: _w, ...runnable } = s;
            return runnable;
          }
        }
        if (s.waiting?.wakeAt !== undefined) {
          const entry = entries.find((e) => e.callId === s.callId);
          const childName =
            isObject(entry?.state) && typeof entry.state.childName === "string"
              ? entry.state.childName
              : undefined;
          const childSeq =
            isObject(entry?.state) && typeof entry.state.childSeq === "number"
              ? entry.state.childSeq
              : undefined;
          if (
            childName !== undefined &&
            childSeq !== undefined &&
            map[childName] !== undefined &&
            (map[childName]!.seq ?? 1) !== childSeq
          ) {
            const { waiting: _w, ...runnable } = s;
            return runnable;
          }
        }
        return s;
      });
    },
    subagent: (t, overrides, childSessionId) => runtimeFor(t, undefined, overrides, childSessionId),
    async waitChild(env: asks.ResumableStepEnv, wait): Promise<asks.ResumableWaitResult> {
      const { callId, runtime, store } = env;
      const pid = store.session().sessionId;
      if (!pid) throw new Error("Cannot wait on a child session without a parent sessionId.");
      const signal = runtime.config.abortSignal;
      const outside = <T>(fn: () => T) => withoutActiveContextScope(fn, runtime.ctx);
      const map = readChildSessionsState(store.session().state);
      const done = async (
        childEvents: readonly SP.ChildSessionEvent[],
        timedOut?: true,
      ): Promise<asks.ResumableWaitResult> => {
        if (env.state.claimedChild !== undefined)
          await env.persist(undefined, { claimedChild: undefined });
        return {
          event: { childEvents, kind: "child", ...(timedOut && { timedOut }) },
          kind: "event",
        };
      };

      let targetName =
        typeof env.state.claimedChild === "string" ? env.state.claimedChild : undefined;
      if (!targetName) {
        const claimed = new Set(
          (store.view().turn.continuations ?? []).flatMap((c) =>
            c.callId !== callId && isObject(c.state) && typeof c.state.claimedChild === "string"
              ? [c.state.claimedChild]
              : [],
          ),
        );
        const candidates = wait.child.filter(
          (n) =>
            map[n] &&
            !map[n]!.closed &&
            !map[n]!.collected &&
            (wait.child.length === 1 || (!claimed.has(n) && !claimedWaits.has(`${pid}:${n}`))),
        );
        if (!candidates.length) return await done([]);
        const isReady = (n: string) =>
          liveErrors.has(map[n]!.childSessionId) ||
          map[n]!.error !== undefined ||
          !running.has(map[n]!.childSessionId);
        targetName =
          candidates.length === 1 && (wait.wakeAt === undefined || isReady(candidates[0]!))
            ? candidates[0]!
            : candidates.find(isReady);
        if (!targetName) {
          if (wait.wakeAt !== undefined && now() >= wait.wakeAt) return await done([], true);
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const races: Promise<string | "timeout">[] = candidates.map((n) =>
              (running.get(map[n]!.childSessionId) ?? Promise.resolve())
                .catch(() => {})
                .then(() => n),
            );
            if (wait.wakeAt !== undefined) {
              races.push(
                new Promise<"timeout">((r) => {
                  const arm = () => {
                    const left = wait.wakeAt! - now();
                    if (left <= 0) return r("timeout");
                    timer = setTimeout(arm, Math.min(left, 2_147_483_647));
                    (timer as { unref?: () => void }).unref?.();
                  };
                  arm();
                }),
              );
            }
            let winner: string | "timeout" | undefined;
            await outside(() =>
              raceAbortable(
                Promise.race(races).then((r) => (winner = r)),
                signal,
              ),
            );
            throwIfTurnAborted(signal);
            if (winner === "timeout") return await done([], true);
            const chosen =
              winner && !claimedWaits.has(`${pid}:${winner}`)
                ? winner
                : candidates.find((n) => !claimedWaits.has(`${pid}:${n}`));
            if (!chosen) return await done([]);
            targetName = chosen;
          } finally {
            clearTimeout(timer);
          }
        }
        if (candidates.length > 1) {
          claimedWaits.add(`${pid}:${targetName}`);
          try {
            await env.persist(undefined, { claimedChild: targetName });
          } finally {
            claimedWaits.delete(`${pid}:${targetName}`);
          }
        }
      }

      const rec = readChildSessionsState(store.session().state)[targetName];
      if (!rec) return await done([]);
      const child = runtimeFor(rec.target, undefined, childOverridesOf(rec), rec.childSessionId);
      if (!child) throw new Error(`Unknown subagent "${rec.target}".`);
      const collectUsage = async (cr?: SessionRecord) => {
        const total = positiveUsageOf(cr ?? (await child.getRecord(rec.childSessionId)));
        const delta = subtractUsage(total, rec.chargedUsage);
        if (total || !rec.collected)
          await writeEntry(
            pid,
            targetName!,
            { ...rec, ...(total && { chargedUsage: total }), collected: true },
            store,
          );
        await chargeChildUsage(pid, callId, rec.childSessionId, delta, store);
        return delta;
      };
      const failEvent = async (error: string) => {
        const usage = await collectUsage();
        if (!rec.resumable && !env.detached) {
          await emitEnded(store, taskIdOf(targetName!, rec), "failed", error);
        }
        return await done([
          {
            childSessionId: rec.childSessionId,
            error,
            kind: "failed",
            name: targetName!,
            target: rec.target,
            ...(usage && { usage }),
          },
        ]);
      };

      const opts = adapter.childDriveOptions?.(pid, signal) ?? { abortSignal: signal };
      await outside(() =>
        raceAbortable(running.get(rec.childSessionId) ?? Promise.resolve(), signal),
      );
      throwIfTurnAborted(signal);
      const err = liveErrors.get(rec.childSessionId) ?? rec.error;
      if (err) return await failEvent(err);

      const prefix = `${callId}~`;
      const relayed = () =>
        asks
          .asksAbout(store, callId)
          .flatMap((row) =>
            row.interactionId.startsWith(prefix)
              ? [{ childId: row.interactionId.slice(prefix.length), row }]
              : [],
          );
      const relayedRows = relayed();
      const answered = relayedRows.flatMap(({ childId, row }) => {
        const answer = asks.standingAnswer(store, row.interactionId);
        return answer ? [{ answer, interactionId: childId, kind: row.request.kind }] : [];
      });
      const pendingCbs = runtime.ctx.get(RelayedAuthorizationCallbacksKey) ?? [];
      const matchedCbs = pendingCbs.filter((cb) =>
        relayedRows.some(({ childId, row }) => matchesSignIn(row, childId, cb)),
      );
      if (matchedCbs.length) {
        const rest = pendingCbs.filter((cb) => !matchedCbs.includes(cb));
        if (rest.length) runtime.ctx.set(RelayedAuthorizationCallbacksKey, rest);
        else runtime.ctx.delete(RelayedAuthorizationCallbacksKey);
      }

      const responders = runtime.ctx.get(AnswerRespondersKey) ?? {};
      const relayDid = `relay:${answered.map(({ answer }) => answer.responseId).join(",")}`;
      const childInput: HarnessStepInput =
        !answered.length && !matchedCbs.length
          ? {
              ...authOf(rec, runtime.ctx, store),
              ...(rec.deliveryId && {
                deliveries: [
                  { deliveryId: rec.deliveryId, parts: [{ kind: "text", text: rec.prompt ?? "" }] },
                ],
              }),
              ...(rec.outputSchema !== undefined && { outputSchema: rec.outputSchema }),
              ...(rec.prompt !== undefined && { message: rec.prompt }),
            }
          : {
              ...(answered.length && {
                answers: answered.map(({ answer, interactionId }) => ({
                  deliveryId: relayDid,
                  interactionId,
                  responder: responders[answer.responseId] ?? null,
                  responseId: answer.responseId,
                  ...asks.answerOf(answer),
                })),
                deliveries: [{ deliveryId: relayDid, parts: [] }],
              }),
              ...(matchedCbs.length && { authorizationCallbacks: matchedCbs }),
            };

      let delivered = await outside(() => child.deliver(rec.childSessionId, childInput, opts));
      throwIfTurnAborted(signal);
      if (delivered.duplicate && delivered.status !== "idle") {
        const woken = await outside(() => child.wake(rec.childSessionId, opts));
        throwIfTurnAborted(signal);
        if (woken) delivered = woken;
      }

      const cr = await child.getRecord(rec.childSessionId);
      const view = viewOf(cr);
      const openInChild = view ? openInteractions(view) : [];
      const stillOpen = new Set(openInChild.map((r) => r.interactionId));
      const settledRelayed = answered
        .filter(({ interactionId }) => !stillOpen.has(interactionId))
        .map((e) => ({
          ...e,
          outcome:
            view?.interactions[e.interactionId]?.outcome === "declined"
              ? ("declined" as const)
              : ("accepted" as const),
        }));
      for (const entry of settledRelayed) {
        if (entry.kind === "question" && entry.outcome === "accepted") {
          await asks.taintDetachedOwnerForQuestionResponder({
            callId,
            responder: responders[entry.answer.responseId],
            runtime,
            store,
          });
        }
      }
      if (settledRelayed.length)
        await asks.settleAsks(
          store,
          settledRelayed.map((e) => e.answer),
          (a) => settledRelayed.find((e) => e.answer === a)?.outcome ?? "accepted",
        );
      if (settledRelayed.some((e) => e.kind === "budget" && e.outcome === "declined"))
        throw new SessionLimitDeclinedError();
      const refused = answered
        .filter(
          ({ answer, interactionId }) =>
            stillOpen.has(interactionId) &&
            view?.responses[answer.responseId]?.status !== "admitted" &&
            view?.responses[answer.responseId]?.status !== "submitted",
        )
        .map(({ answer }) => answer);
      if (refused.length)
        await asks.refuseAsks(store, refused, "The child session refused this response.");

      const childTurnActive =
        cr?.state !== undefined && activeTurnIdOf(storedProjection(cr.state)) !== undefined;
      if (
        delivered.status !== "idle" &&
        delivered.settledTurn === undefined &&
        (childTurnActive || openInChild.length > 0)
      ) {
        const open = delivered.status === "running" ? [] : openInChild;
        if (rec.relayApprovals === "parent") {
          const parentHandled = open.find((r) => !isHumanOnly(r.request.kind));
          if (parentHandled)
            return await done([
              {
                approval: toApprovalReq(parentHandled, view, rec.childSessionId),
                childSessionId: rec.childSessionId,
                kind: "approval_needed",
                name: targetName,
                target: rec.target,
              },
            ]);
        }
        const openIds = new Set(open.map((r) => r.interactionId));
        const live = relayed();
        const liveIds = new Set(live.map((e) => e.childId));
        await mirrorOrWithdraw(
          store,
          live.filter(({ childId }) => !openIds.has(childId)),
          view,
        );
        await asks.openAsks(
          store,
          open
            .filter((r) => !liveIds.has(r.interactionId))
            .map((r) => ({
              ...(r.audience && { audience: r.audience }),
              interactionId: prefix + r.interactionId,
              origin: originOf(r, view, rec.childSessionId, r.interactionId),
              request: r.request,
              subject: { callId },
            })),
        );
        const admitted = view ? answeredInteractionIds(view) : new Set<string>();
        const [hook, ...hooks] = open
          .filter((r) => !admitted.has(r.interactionId))
          .map((r) => prefix + r.interactionId);
        const childWake =
          delivered.status === "running"
            ? (cr?.leaseExpiresAt ?? now() + 1_000)
            : (delivered.wakeAt ?? cr?.wakeAt);
        const wakeAt =
          wait.wakeAt !== undefined && childWake !== undefined
            ? Math.min(wait.wakeAt, childWake)
            : (childWake ?? wait.wakeAt);
        if (hook === undefined && wakeAt === undefined) {
          await child.cancel(rec.childSessionId);
          return await failEvent(`Subagent "${rec.target}" stopped without a pending request.`);
        }
        if (hook === undefined && wait.wakeAt !== undefined && now() >= wait.wakeAt)
          return await done([], true);
        await env.persist(hook === undefined ? { wakeAt: wakeAt! } : { askIds: [hook, ...hooks] }, {
          childName: targetName,
          childSeq: rec.seq ?? 1,
        });
        return {
          kind: "parked",
          stepResult: env.detached
            ? asks.parkDetachedStep(runtime, store, hook === undefined ? wakeAt : undefined)
            : parkSession(runtime, store, hook === undefined ? wakeAt : undefined),
        };
      }

      await mirrorOrWithdraw(store, relayed(), view);
      const out = await childOutputOf(
        (s) => adapter.history(child, rec.childSessionId, s),
        delivered,
        cr,
        view,
      );
      const usage = await collectUsage(cr);
      const errStr = out.isError ? toErrStr(out.value) : undefined;
      if (!rec.resumable && !env.detached) {
        await emitEnded(
          store,
          taskIdOf(targetName, rec),
          out.outcome === "settled" ? "completed" : out.outcome,
          errStr,
        );
      }
      const ev: SP.ChildSessionEvent = {
        childSessionId: rec.childSessionId,
        kind: out.outcome,
        name: targetName,
        target: rec.target,
        ...(usage && { usage }),
      };
      if (errStr !== undefined) Object.assign(ev, { error: errStr });
      else Object.assign(ev, { output: out.value });
      return await done([ev]);
    },
    async flushErrors(parentSessionId: string) {
      if (liveErrors.size === 0 || !adapter.patchStoredChild) return;
      const map = await readMap(parentSessionId);
      for (const [name, rec] of Object.entries(map)) {
        const msg = liveErrors.get(rec.childSessionId);
        if (msg !== undefined && rec.error === undefined) {
          await adapter
            .patchStoredChild(parentSessionId, name, (c) => ({ ...(c ?? rec), error: msg }))
            .catch(() => {});
        }
      }
    },
  };
}
