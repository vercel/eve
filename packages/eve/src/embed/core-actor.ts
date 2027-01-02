import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { ContextContainer } from "#context/container.js";
import { mergeCoreHost, type HostPorts, type StepLifecyclePort } from "#context/core-host.js";
import { AgentSessionRuntimeOverridesKey } from "#context/keys.js";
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
import { isAgentDelegationBuiltin, registrations } from "#execution/core/tool-registration.js";
import type { HarnessLayer, HarnessStack } from "#definitions/harness/stack.js";
import { defaultHitlHandlers } from "#execution/hitl/intake.js";
import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import { readLiveRuntimeModelObject } from "#shared/live-models.js";
import {
  addUsage,
  childOverridesOf,
  createChildSessionsHost,
  createChildUsageLedger,
  listChildGroups,
  patchStoredChild,
  readChildSessionsState,
  readRecordDirect,
  unchargedChildUsage,
  withSubagentTasks,
  type ChildSessionRecord,
  type ChildSessionRuntimeOverrides,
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
  readonly importPendingHistory?: FencedActorConfig["importPendingHistory"];
  readonly isOwnerAlive?: FencedActorConfig["isOwnerAlive"];
  readonly leaseMs?: number;
  readonly lines?: FencedActorConfig["lines"];
  readonly maxDurationMs?: number;
  readonly now?: () => number;
  readonly onChildUsage?: (attribution: ChildUsageAttribution) => void;
  readonly onEvent?: FencedActorConfig["onEvent"];
  readonly onHandover?: FencedActorConfig["onHandover"];
  readonly onSessionEnded?: FencedActorConfig["onSessionEnded"];
  readonly ownerId?: string;
  readonly resolveModel?: CoreModelResolver;
  readonly shutdownSignal?: AbortSignal;
}

const childRouteOf = /*#__PURE__*/ new WeakMap<CoreSubagentDriverOptions, readonly string[]>();
const childLedgerOf = /*#__PURE__*/ new WeakMap<
  CoreSubagentDriverOptions,
  ReturnType<typeof createChildUsageLedger>
>();

export function extractHarnessDelegation(harness: HarnessStack): {
  readonly parentApproval?: Approval;
  readonly targets?: Record<string, CoreSubagentDefinition>;
} {
  let targets: Record<string, CoreSubagentDefinition> | undefined;
  let parentApproval: Approval | undefined;
  for (const { registration: reg } of registrations(harness)) {
    const d =
      reg.kind === "delegate"
        ? reg.delegation
        : reg.kind === "durable"
          ? reg.delegation
          : undefined;
    if (!d) continue;
    targets = { ...d.targets, ...targets };
    parentApproval = combineApproval(parentApproval, d.parentApproval);
  }
  return {
    ...(parentApproval !== undefined && { parentApproval }),
    ...(targets !== undefined && { targets }),
  };
}

export function buildInheritedSelfCopy(agent: CoreAgentInput): CoreSubagentDefinition {
  const filteredTools =
    agent.tools === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(agent.tools).filter(([, tool]) => tool.availableInSubagents !== false),
        );
  return bindCoreAgentStepLifecycle(
    {
      ...agent,
      description: agent.description ?? "",
      ...(filteredTools !== undefined && { tools: filteredTools }),
    },
    coreAgentStepLifecycleOf(agent),
  );
}

export function buildChildSubagentDefinition(
  target: string,
  def: CoreSubagentDefinition,
  options: {
    readonly overrides?: ChildSessionRuntimeOverrides;
    readonly parentApproval?: Approval;
    readonly parentStepLifecycle?: StepLifecyclePort;
  } = {},
): CoreSubagentDefinition {
  const { overrides, parentApproval, parentStepLifecycle } = options;
  const approval = combineApproval(parentApproval, def.approval);
  const modelOverride = overrides?.model;
  const overrideReference =
    modelOverride === undefined
      ? undefined
      : {
          ...(typeof modelOverride === "string" ? { id: modelOverride } : modelOverride),
          ...(overrides?.reasoning !== undefined && { reasoning: overrides.reasoning }),
        };
  const resolvedOverrideModel =
    overrideReference === undefined
      ? undefined
      : ((overrideReference.liveModelId !== undefined
          ? readLiveRuntimeModelObject(overrideReference.liveModelId)
          : undefined) ?? overrideReference.id);
  const runtimeOverrides: AgentSessionRuntimeOverrides | undefined =
    overrideReference === undefined &&
    overrides?.reasoning === undefined &&
    overrides?.childMetadata === undefined &&
    overrides?.sandbox === undefined &&
    overrides?.sharedSandbox === undefined
      ? undefined
      : {
          ...(overrides?.childMetadata !== undefined && {
            childMetadata: overrides.childMetadata,
          }),
          ...(overrideReference !== undefined && { model: overrideReference }),
          ...(overrides?.reasoning !== undefined && { reasoning: overrides.reasoning }),
          ...(overrides?.sandbox !== undefined && { sandbox: overrides.sandbox }),
          ...(overrides?.sharedSandbox !== undefined && {
            sharedSandbox: overrides.sharedSandbox,
          }),
        };
  const overrideModelLayer: HarnessLayer | undefined =
    runtimeOverrides === undefined
      ? undefined
      : {
          id: "core.child-model-override",
          install: (ctx) => {
            ctx.set(AgentSessionRuntimeOverridesKey, runtimeOverrides);
          },
          label: "core#child-model-override",
          resolveModel: async (run, below) => {
            if (run.container instanceof ContextContainer) {
              run.container.set(AgentSessionRuntimeOverridesKey, runtimeOverrides);
            }
            if (run.where.model?.purpose === "compaction") return below();
            if (overrideReference === undefined) {
              const resolved = await below();
              if (resolved === undefined || overrides?.reasoning === undefined) return resolved;
              return {
                ...resolved,
                reference: { ...resolved.reference, reasoning: overrides.reasoning },
              };
            }
            if (overrideReference.sourceModelResolver === true) return await below();
            return typeof resolvedOverrideModel === "string" || resolvedOverrideModel === undefined
              ? { reference: overrideReference }
              : {
                  model: resolvedOverrideModel as NonNullable<CoreAgentInput["model"]>,
                  reference: overrideReference,
                };
          },
        };
  const baseStepLifecycle = coreAgentStepLifecycleOf(def) ?? parentStepLifecycle;
  const effectiveStepLifecycle: StepLifecyclePort | undefined =
    baseStepLifecycle !== undefined && runtimeOverrides !== undefined
      ? {
          ...baseStepLifecycle,
          ...(baseStepLifecycle.openStep !== undefined && {
            openStep: async (stepInput) => {
              if (stepInput.ctx instanceof ContextContainer) {
                stepInput.ctx.set(AgentSessionRuntimeOverridesKey, runtimeOverrides);
              }
              return await baseStepLifecycle.openStep!(stepInput);
            },
          }),
        }
      : baseStepLifecycle;
  return bindCoreAgentStepLifecycle(
    {
      ...def,
      ...(approval && { approval }),
      ...(overrideReference !== undefined && {
        model: resolvedOverrideModel as CoreAgentInput["model"],
        ...(overrideReference.contextWindowTokens !== undefined && {
          modelContextWindowTokens: overrideReference.contextWindowTokens,
        }),
        ...(overrideReference.reasoning !== undefined && {
          reasoning: overrideReference.reasoning,
        }),
      }),
      ...(overrideModelLayer !== undefined && {
        preLayers: [overrideModelLayer, ...(def.preLayers ?? [])],
      }),
      ...(overrides?.reasoning !== undefined && { reasoning: overrides.reasoning }),
      id: def.id ?? target,
      name: def.name ?? target,
    },
    effectiveStepLifecycle,
  );
}

export function createFencedChildSessionsHost(
  subagents: Readonly<Record<string, CoreSubagentDefinition>>,
  options: CoreSubagentDriverOptions,
  parentApproval?: Approval,
  selfCopy?: () => CoreSubagentDefinition,
  parentStepLifecycle?: StepLifecyclePort,
) {
  const ledger =
    childLedgerOf.get(options) ??
    (options.onChildUsage ? createChildUsageLedger(options.onChildUsage) : undefined);
  const childOptions = { ...options, subagentRuntime: true as const };
  return createChildSessionsHost(subagents, {
    baseRoute: childRouteOf.get(options) ?? [],
    child(target, def, route, overrides?: ChildSessionRuntimeOverrides) {
      const childDef = buildChildSubagentDefinition(target, def, {
        overrides,
        parentApproval,
        parentStepLifecycle,
      });
      const opts: CoreSubagentDriverOptions = { ...childOptions };
      childRouteOf.set(opts, route);
      if (ledger) childLedgerOf.set(opts, ledger);
      return createCoreActorRuntime(childDef, opts);
    },
    history: (_c, _id, rec) => loadHistoryChunks(options.storage, rec.historyChunkIds),
    now: options.now,
    onUsageCharged: ledger ? (p, c, cid, u) => ledger.markCharged(p, c, cid, u) : undefined,
    parentRecord: (sid) => readRecordDirect(options.storage, sid),
    patchStoredChild: (sid, name, fn) => patchStoredChild(options.storage, sid, name, fn),
    ...(selfCopy !== undefined && { selfCopy }),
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
  const { parentApproval: extractedApproval, targets: extractedTargets } = extractHarnessDelegation(
    core.harness,
  );
  const defs =
    agent.subagents || extractedTargets ? { ...extractedTargets, ...agent.subagents } : undefined;
  const harnessOpts = agent.subagents ? getSubagentsHarnessOptions(agent.subagents) : undefined;
  const ledger = childLedgerOf.get(options) ?? createChildUsageLedger(options.onChildUsage);
  const mergedOpts: CoreSubagentDriverOptions = {
    ...options,
    ...harnessOpts,
    createAgent: buildAgent,
  };
  childRouteOf.set(mergedOpts, baseRoute);
  childLedgerOf.set(mergedOpts, ledger);
  const selfCopy =
    options.subagentRuntime === true ? undefined : () => buildInheritedSelfCopy(agent);
  const hasDelegationTool = [...registrations(core.harness)].some(({ registration }) =>
    isAgentDelegationBuiltin(registration),
  );
  const stepLifecycle = coreAgentStepLifecycleOf(agent);
  const sessionsHost = createFencedChildSessionsHost(
    defs ?? {},
    mergedOpts,
    combineApproval(
      agent.approval,
      combineApproval(extractedApproval, harnessOpts?.parentApproval),
    ),
    selfCopy,
    stepLifecycle,
  );
  const hostPorts = mergeCoreHost(options.hostPorts ?? {}, {
    host: { sessions: sessionsHost, ...(stepLifecycle && { stepLifecycle }) },
  });
  const canHaveChildren = () =>
    options.subagentRuntime === true || sessionsHost.hasTargets() || hasDelegationTool;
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
    ...(options.continuations !== undefined && { continuations: options.continuations }),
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
    const groups = await listChildGroups(options.storage, sid);
    const recordsByChildId = new Map<
      string,
      { readonly ownerId: string; readonly rec: ChildSessionRecord }
    >();
    for (const { children, ownerId } of groups) {
      for (const rec of Object.values(children)) {
        recordsByChildId.set(rec.childSessionId, { ownerId, rec });
      }
    }
    for (const { children, ownerId } of groups) {
      const ownerRec = await readRecordDirect(options.storage, ownerId);
      const ownerActiveTurn = ownerRec?.state
        ? activeTurnIdOf(storedProjection(ownerRec.state))
        : undefined;
      for (const [taskId, rec] of Object.entries(children)) {
        if (rec.closed) continue;
        const hops: ChildSessionRecord[] = [rec];
        let cursor = ownerId;
        while (cursor !== sid) {
          const parentEntry = recordsByChildId.get(cursor);
          if (!parentEntry) break;
          hops.unshift(parentEntry.rec);
          cursor = parentEntry.ownerId;
        }
        const child =
          cursor === sid
            ? hops.reduce<CoreActorRuntime | undefined>(
                (c, hop) => c?.subagent?.(hop.target, childOverridesOf(hop), hop.childSessionId),
                self,
              )
            : (rec.route.length > baseRoute.length
                ? rec.route.slice(baseRoute.length)
                : [rec.target]
              ).reduce<CoreActorRuntime | undefined>(
                (c, s, idx, arr) =>
                  c?.subagent?.(
                    s,
                    idx === arr.length - 1 ? childOverridesOf(rec) : undefined,
                    idx === arr.length - 1 ? rec.childSessionId : undefined,
                  ),
                self,
              );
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
      onTasksStopped: sessionsHost.releaseChildren,
      rootOf,
      subagent: (t, overrides, childSessionId) =>
        sessionsHost.subagent(t, overrides, childSessionId) ?? sessionsHost.dynamicTarget(t),
      subagentRuntime: options.subagentRuntime === true,
      tasksOf,
    }),
    externalUsage: effectiveExternalUsage,
  };
  return self;
}
