import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { mergeCoreHost, type HostPorts } from "#context/core-host.js";
import { createLogger } from "#context/logging.js";
import {
  bindCoreAgentStepLifecycle,
  composeModelResolver,
  coreAgentStepLifecycleOf,
  type CoreAgent,
  type CoreAgentInput,
  type CoreModelResolver,
  type CoreSubagentDefinition,
} from "#embed/bare-core-agent.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { getSubagentsHarnessOptions } from "#embed/subagents-harness.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import {
  rootSessionIdOf,
  SUBAGENT_SESSION_MARKER,
  type ChildUsageAttribution,
} from "#execution/core/sessions-port.js";
import { registrations } from "#execution/core/tool-registration.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
import {
  addUsage,
  createChildSessionsHost,
  createChildUsageLedger,
  listChildGroups,
  patchStoredChild,
  readChildSessionsState,
  readRecordDirect,
  unchargedChildUsage,
  withSubagentTasks,
  type CoreActorRuntime,
  type SubagentTaskRef,
} from "#hosts/fenced/child-sessions.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createFencedActorRuntime, type FencedActorConfig } from "#hosts/fenced/fenced-actor.js";
import { loadHistoryChunks } from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";

export type { ChildUsageAttribution, CoreActorRuntime };

const log = /*#__PURE__*/ createLogger("embed.core-actor");
const MARKER = SUBAGENT_SESSION_MARKER;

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
  readonly onBackgroundSettled?: (
    parentSessionId: string,
    event: import("#execution/core/sessions-port.js").BackgroundChildSettlement,
  ) => void;
  readonly onChildUsage?: (attribution: ChildUsageAttribution) => void;
  readonly onEvent?: FencedActorConfig["onEvent"];
  readonly onHandover?: FencedActorConfig["onHandover"];
  readonly ownerId?: string;
  readonly resolveModel?: CoreModelResolver;
  readonly shutdownSignal?: AbortSignal;
  readonly trackBackgroundWork?: (
    parentSessionId: string,
    name: string,
    work: Promise<unknown>,
  ) => void;
}

const childRouteOf = /*#__PURE__*/ new WeakMap<CoreSubagentDriverOptions, readonly string[]>();
const childLedgerOf = /*#__PURE__*/ new WeakMap<
  CoreSubagentDriverOptions,
  ReturnType<typeof createChildUsageLedger>
>();

export function createFencedChildSessionsHost(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options: CoreSubagentDriverOptions,
  parentApproval?: Approval,
) {
  const ledger =
    childLedgerOf.get(options) ??
    (options.onChildUsage ? createChildUsageLedger(options.onChildUsage) : undefined);
  const childOptions = { ...options, subagentRuntime: true as const };
  return createChildSessionsHost(subagents, {
    baseRoute: childRouteOf.get(options) ?? [],
    child(target, def, route) {
      const approval = combineApproval(parentApproval, def.approval);
      const childDef = bindCoreAgentStepLifecycle(
        { ...def, ...(approval && { approval }), id: def.id ?? target, name: def.name ?? target },
        coreAgentStepLifecycleOf(def),
      );
      const opts: CoreSubagentDriverOptions = { ...childOptions };
      childRouteOf.set(opts, route);
      if (ledger) childLedgerOf.set(opts, ledger);
      return createCoreActorRuntime(childDef, opts);
    },
    history: (_c, _id, rec) => loadHistoryChunks(options.storage, rec.historyChunkIds),
    now: options.now,
    ...(options.onBackgroundSettled !== undefined && {
      onBackgroundSettled: options.onBackgroundSettled,
    }),
    onUsageCharged: ledger ? (p, c, cid, u) => ledger.markCharged(p, c, cid, u) : undefined,
    parentRecord: (sid) => readRecordDirect(options.storage, sid),
    patchStoredChild: (sid, name, fn) => patchStoredChild(options.storage, sid, name, fn),
    ...(options.trackBackgroundWork !== undefined && {
      trackBackgroundWork: options.trackBackgroundWork,
    }),
  });
}

export function createCoreActorRuntime(
  agent: CoreAgentInput,
  options: CoreSubagentDriverOptions & {
    readonly channelHost?: FencedActorConfig["channelHost"];
    readonly continuations?: readonly ContinuationDriver[];
    readonly subagentRuntime?: true;
  },
): CoreActorRuntime {
  const buildAgent = options.createAgent ?? createCoreAgent;
  const core = buildAgent(agent);
  const baseRoute = childRouteOf.get(options) ?? [];
  let extractedTargets: Record<string, CoreSubagentDefinition> | undefined;
  let extractedApproval: Approval | undefined;
  for (const { registration: reg } of registrations(core.harness)) {
    const d =
      reg.kind === "delegate"
        ? reg.delegation
        : reg.kind === "durable"
          ? reg.delegation
          : undefined;
    if (!d) continue;
    extractedTargets = { ...d.targets, ...extractedTargets };
    extractedApproval = combineApproval(extractedApproval, d.parentApproval);
  }
  const defs =
    agent.subagents && Object.keys(agent.subagents).length ? agent.subagents : extractedTargets;
  const harnessOpts = defs ? getSubagentsHarnessOptions(defs) : undefined;
  const ledger = childLedgerOf.get(options) ?? createChildUsageLedger(options.onChildUsage);
  const mergedOpts: CoreSubagentDriverOptions = {
    ...options,
    ...harnessOpts,
    createAgent: buildAgent,
  };
  childRouteOf.set(mergedOpts, baseRoute);
  childLedgerOf.set(mergedOpts, ledger);
  const sessionsHost = createFencedChildSessionsHost(
    defs ?? {},
    mergedOpts,
    combineApproval(
      agent.approval,
      combineApproval(extractedApproval, harnessOpts?.parentApproval),
    ),
  );
  const stepLifecycle = coreAgentStepLifecycleOf(agent);
  const hostPorts = mergeCoreHost(options.hostPorts ?? {}, {
    host: { sessions: sessionsHost, ...(stepLifecycle && { stepLifecycle }) },
  });
  const canHaveChildren = () => options.subagentRuntime === true || sessionsHost.hasTargets();
  const effectiveExternalUsage: FencedActorConfig["externalUsage"] = async (sid) =>
    addUsage(
      await options.externalUsage?.(sid),
      canHaveChildren() || agent.limits?.sessionUsage !== undefined
        ? await unchargedChildUsage(options.storage, ledger, sid)
        : undefined,
    );
  const fenced = createFencedActorRuntime({
    ...options,
    ...core,
    continuations: [...(options.continuations ?? [])],
    externalUsage: effectiveExternalUsage,
    hitl: core.harness.hitl ?? defaultHitlHandlers,
    hostPorts,
    onEvent: async (sid, pub, msgs, ctx) => {
      if (!("type" in pub)) {
        if (options.subagentRuntime) ledger.observeCommit(sid, pub);
        if (
          canHaveChildren() &&
          pub.some((f) => f.type === "session.ended" || f.type === "turn.settled")
        ) {
          const stop = pub.some((f) => f.type === "session.ended")
            ? self.stopTasks(sid)
            : self.wakeTasks(sid);
          await stop.catch((error) => {
            log.warn("failed to stop tasks on turn/session end", { error, sessionId: sid });
          });
        }
      }
      return await options.onEvent?.(sid, pub, msgs, ctx);
    },
    resolveModel: composeModelResolver(core.resolveModel, options.resolveModel),
    rootSessionIdOf,
  });
  const tasksOf = async (sid: string): Promise<readonly SubagentTaskRef[]> => {
    if (!canHaveChildren()) return [];
    const out: SubagentTaskRef[] = [];
    for (const { children, ownerId } of await listChildGroups(options.storage, sid)) {
      const ownerRec = await readRecordDirect(options.storage, ownerId);
      const ownerActiveTurn = ownerRec?.state
        ? activeTurnIdOf(storedProjection(ownerRec.state))
        : undefined;
      for (const [taskId, rec] of Object.entries(children)) {
        if (rec.closed) continue;
        const route =
          rec.route.length > baseRoute.length ? rec.route.slice(baseRoute.length) : [rec.target];
        const child = route.reduce<CoreActorRuntime | undefined>((c, s) => c?.subagent?.(s), self);
        if (!child) continue;
        const orphanedManual =
          rec.onSettle === "manual" &&
          !rec.collected &&
          rec.turnId !== undefined &&
          ownerRec?.state !== undefined &&
          ownerActiveTurn !== rec.turnId;
        out.push({
          ...((rec.cancelled || orphanedManual) && { cancelled: true as const }),
          child,
          childSessionId: rec.childSessionId,
          ownerId,
          relayApprovals: rec.relayApprovals,
          taskId,
        });
      }
    }
    return out;
  };
  const rootOf = async (id: string) => {
    if (!id.includes(MARKER)) return id;
    const owner = id.slice(0, id.lastIndexOf(MARKER));
    const children = readChildSessionsState(
      (await readRecordDirect(options.storage, owner))?.state,
    );
    return Object.values(children).some(
      (c) => c.childSessionId === id && !c.closed && c.onSettle === "deliver",
    )
      ? (rootSessionIdOf(owner) ?? owner)
      : undefined;
  };
  const self: CoreActorRuntime = {
    ...withSubagentTasks(fenced, {
      flushErrors: sessionsHost.flushErrors,
      now: options.now,
      rootOf,
      subagent: (t) => sessionsHost.subagent(t) ?? sessionsHost.dynamicTarget(t),
      subagentRuntime: options.subagentRuntime === true,
      tasksOf,
    }),
    externalUsage: effectiveExternalUsage,
  };
  return self;
}
