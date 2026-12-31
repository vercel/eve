import type { ModelMessage } from "ai";

import type { AlsContext } from "#context/container.js";
import type { HostPorts, ResolvedCoreHost } from "#context/core-host.js";
import type { HarnessStack } from "#definitions/harness/stack-model.js";
import type { AgentSettings } from "#execution/core/effective-agent-config.js";
import type { HitlExecutionHandlers } from "#execution/core/hitl-handlers.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { Transition } from "#harness/session-machine/commit.js";
import {
  saveContinuations,
  type ContinuationTransitionHooks,
} from "#harness/session-machine/transitions.js";
import {
  detachedOwnerOfCall,
  ownOpenRequestIds,
  runtimeWait,
  type SessionView,
  type TurnPosition,
} from "#harness/session-machine/view.js";
import type {
  Commit,
  ControlDelivery,
  HandleEventFn,
  HarnessEmitFn,
  HarnessSession,
  SessionInstrumentation,
  SessionPublication,
  SignInCompletions,
  StepCoordinates,
  StepInstrumentation,
  StepResult,
} from "#harness/types.js";
import {
  holdingDetachedTaskIds,
  type ContinuationSteerPolicy,
  type ContinuationSummary,
  type ToolContinuation,
} from "#kernel/continuation.js";
import { sessionWait, type SessionWait, type WaitFacts } from "#kernel/wait.js";
import type { ClearedBy } from "#protocol/session-events/families/call-types.js";
import type { RuntimeIdentity } from "#protocol/session-events/families/session.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import type {
  RuntimeModel,
  RuntimeModelReference,
  SessionUsageLimitSetting,
} from "#shared/agent-definition.js";
import { hasWakingTurnInput } from "#shared/client-context.js";
import type { ToolDirectory } from "#shared/harness-definition.js";
import type { HistoryMessage } from "#shared/history-message.js";
import type { JsonValue } from "#shared/json.js";
import type { EveAttributeValue } from "#shared/normalize-attributes.js";
import type { SessionAuthContext, SessionCapabilities } from "#shared/session-types.js";
import type { TokenUsage } from "#shared/token-usage.js";

export interface KernelConfig {
  readonly steeringSignal?: AbortSignal;
  readonly abortSignal?: AbortSignal;
  readonly capabilities?: SessionCapabilities;
  readonly checkpoint?: (session: HarnessSession) => Promise<void>;
  readonly continuations?: readonly ContinuationDriver[];
  readonly ctx: AlsContext;
  readonly now?: () => number;
  readonly environment?: string;
  readonly eveVersion?: string;
  readonly sessionUsageLimit?: SessionUsageLimitSetting;
  readonly externalUsage?: (sessionId: string) => Promise<TokenUsage | undefined>;
  readonly control?: (runtime: StepRuntime, store: SessionStore) => Promise<StepResult>;
  readonly controlDelivery?: ControlDelivery;
  readonly defaultSettings?: AgentSettings;
  readonly deferCallerSteeredClear?: boolean;
  readonly eagerToolExecution?: boolean;
  readonly handleEvent?: HandleEventFn;
  readonly harness: HarnessStack;
  readonly hitl?: HitlExecutionHandlers;
  readonly hostPorts?: HostPorts;
  readonly instrumentation?: SessionInstrumentation;
  readonly setAttributes?: (attributes: Record<string, EveAttributeValue>) => Promise<void>;
  readonly signInCompletions?: SignInCompletions;
  readonly typedAnswers?: boolean;
  readonly resolveModel: (reference: RuntimeModelReference) => Promise<RuntimeModel>;
  readonly runtimeIdentity?: RuntimeIdentity;
}

export interface SessionStore {
  readonly session: () => HarnessSession;
  readonly view: () => SessionView;
  readonly position: () => TurnPosition;
  setSession(next: HarnessSession): void;
  apply(change: Transition | Commit, messages?: readonly ModelMessage[]): Promise<void>;
  publish(publication: SessionPublication, messages?: readonly ModelMessage[]): Promise<void>;
}

export interface StepRuntime {
  readonly config: KernelConfig;
  readonly consumeDeferCallerSteeredClear: () => boolean;
  readonly ctx: AlsContext;
  readonly emit: HarnessEmitFn | undefined;
  readonly endsTurn: boolean;
  readonly finalReplyOnly: boolean;
  readonly hasDelegatedCaller: boolean;
  readonly hostPorts: ResolvedCoreHost;
  readonly instrumentation: StepInstrumentation | undefined;
  readonly setFrameworkTools: (names: ReadonlySet<string>) => void;
  readonly isFrameworkTool: (name: string) => boolean;
}

export interface ContinuationStartInput {
  readonly callId: string;
  readonly clearedBy?: ClearedBy;
  readonly ctx?: AlsContext;
  readonly definition: HarnessToolDefinition | undefined;
  readonly detached?: readonly ToolContinuation[];
  readonly event: StepCoordinates;
  readonly excludedTools?: readonly string[];
  readonly input: unknown;
  readonly programCall?: boolean;
  readonly toolName: string;
}

export type InlineStartResult =
  | { readonly kind: "done"; readonly isError?: true; readonly output: JsonValue }
  | { readonly kind: "continuation"; readonly continuation: ToolContinuation }
  | {
      readonly kind: "detach";
      readonly continuation: ToolContinuation;
      readonly pendingOutput?: JsonValue;
      readonly receipt: string;
    };

export interface ContinuationDriver extends ContinuationTransitionHooks {
  readonly kind: string;
  readonly hitl?: HitlExecutionHandlers;
  start?(input: ContinuationStartInput): ToolContinuation | undefined;
  startInline?(
    continuation: ToolContinuation,
    definition: HarnessToolDefinition,
    options: {
      readonly abortSignal?: AbortSignal;
      readonly ctx?: AlsContext;
      readonly messages?: readonly HistoryMessage[];
      readonly onProgress?: (partial: unknown) => Promise<void> | void;
      readonly responder?: SessionAuthContext;
      readonly toolDirectory?: ToolDirectory;
      readonly yieldSignal?: AbortSignal;
    },
  ): Promise<InlineStartResult | undefined> | InlineStartResult | undefined;
  cancelInline?(
    continuation: ToolContinuation,
    definition: HarnessToolDefinition,
    options: {
      readonly ctx?: AlsContext;
      readonly toolDirectory?: ToolDirectory;
    },
  ): Promise<void> | void;
  inspect(
    runtime: StepRuntime,
    store: SessionStore,
    activeTurnId: string | undefined,
  ): readonly ContinuationSummary[];
  resume(runtime: StepRuntime, store: SessionStore, callId: string): Promise<StepResult>;
  cancel(runtime: StepRuntime, store: SessionStore, callId: string): Promise<void>;
  detach?(runtime: StepRuntime, store: SessionStore, callId: string): Promise<void>;
  terminate?(runtime: StepRuntime, store: SessionStore, callId: string): Promise<boolean>;
}

export function inspectContinuations(
  runtime: StepRuntime,
  store: SessionStore,
  activeTurnId: string | undefined,
): readonly ContinuationSummary[] {
  const drivers = runtime.config.continuations ?? [];
  const ownedKinds = new Set(drivers.map((driver) => driver.kind));
  const seenCallIds = new Set<string>();
  const detachedOwned = detachedOwnerOfCall(store.view().turn);
  return [
    ...drivers.flatMap((driver) => driver.inspect(runtime, store, activeTurnId)),
    ...(store.view().turn.continuations ?? [])
      .filter((entry) => !ownedKinds.has(entry.kind))
      .map(({ callId, canBackground, detached, kind, onSteer, startedAtMs, version, waiting }) => ({
        callId,
        ...(canBackground !== undefined && { canBackground }),
        ...(detached && { detached: true as const }),
        kind,
        onSteer,
        ...(startedAtMs !== undefined && { startedAtMs }),
        version,
        ...(waiting !== undefined && { waiting }),
      })),
  ]
    .filter((entry) => {
      if (seenCallIds.has(entry.callId)) return false;
      seenCallIds.add(entry.callId);
      return true;
    })
    .map((entry) =>
      entry.detached !== true && detachedOwned.has(entry.callId)
        ? { ...entry, detached: true as const }
        : entry,
    );
}

export function findContinuation(
  store: SessionStore,
  callId: string,
  kind: string,
): ToolContinuation | undefined {
  return (store.view().turn.continuations ?? []).find(
    (entry) => entry.callId === callId && entry.kind === kind,
  );
}

export function continuationsOfKind(store: SessionStore, kind: string): ContinuationSummary[] {
  return (store.view().turn.continuations ?? []).flatMap(({ state: _state, ...summary }) =>
    summary.kind === kind ? [summary] : [],
  );
}

export async function replaceContinuation(
  store: SessionStore,
  updated: ToolContinuation,
): Promise<void> {
  await store.apply(
    saveContinuations(
      store.view(),
      (store.view().turn.continuations ?? []).map((entry) =>
        entry.callId === updated.callId ? updated : entry,
      ),
    ),
  );
}

export function workingTaskIdsOf(_runtime: StepRuntime, store: SessionStore): readonly string[] {
  return holdingDetachedTaskIds(store.view().turn.detached);
}

export function hasQueuedTurnInput(view: SessionView): boolean {
  return hasWakingTurnInput(view.turn.queued);
}

export function waitFactsOf(view: SessionView, state: HarnessSession["state"]): WaitFacts {
  return {
    activeTurnId: activeTurnIdOf(view.projection),
    hasQueuedTurnInput: hasQueuedTurnInput(view),
    hasOtherPersonWait: view.signIns.length > 0,
    ownOpenRequestIds: ownOpenRequestIds(view),
    taskCallIds: runtimeWait(state)?.callIds ?? [],
    tables: view.projection.view,
  };
}

export function waitOf(
  runtime: StepRuntime,
  store: SessionStore,
  facts?: Partial<WaitFacts>,
): SessionWait {
  const view = store.view();
  return sessionWait(
    { ...waitFactsOf(view, store.session().state), ...facts },
    runtime.config.now?.() ?? Date.now(),
    inspectContinuations(runtime, store, activeTurnIdOf(view.projection)),
  );
}

export function parkSession(
  runtime: StepRuntime,
  store: SessionStore,
  wakeAt?: number,
  steerActions?: Readonly<Record<string, ContinuationSteerPolicy>>,
): StepResult {
  const wait = waitOf(runtime, store, steerActions ? { steerActions } : undefined);
  if (
    wait.kind === "runnable" &&
    (wait.continuation !== undefined || hasQueuedTurnInput(store.view()))
  )
    return { outcome: { kind: "continue" }, session: store.session() };
  const due = [wakeAt, wait.kind === "waiting" ? wait.wakeAt : undefined].filter(
    (at) => at !== undefined,
  );
  const earliest = due.length === 0 ? undefined : Math.min(...due);
  return {
    outcome: {
      kind: "waiting",
      ...(wait.kind === "waiting" &&
        wait.reasons.includes("person") && { hold: { kind: "request" } }),
      ...(earliest !== undefined && { wakeAt: earliest }),
    },
    session: store.session(),
  };
}
