import type { ContextContainer } from "#context/container.js";
import type { CodeUpgradePort } from "#context/core-host.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { evaluateCodeUpgrade, type HarnessStack } from "#definitions/harness/stack.js";
import { waitFactsOf } from "#execution/core/step-session.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { currentProjection } from "#harness/session-machine/current.js";
import {
  detachedContinuations,
  foregroundContinuations,
  storedProjection,
} from "#harness/session-machine/view.js";
import type { HarnessSession, SessionStateMap } from "#harness/types.js";
import {
  canUpgradeSession,
  observeCodeRevision,
  planCodeUpgrade,
  readCodeUpgradeState,
  writeCodeUpgradeState,
  type CodeUpgradeState,
} from "#kernel/upgrade.js";
import { sessionWait } from "#kernel/wait.js";
import { isObject } from "#shared/guards.js";

export function hasWorkingWorkflowTasks(state: SessionStateMap | undefined): boolean {
  for (const entry of foregroundContinuations(state)) {
    if (entry.kind === "workflow-tool") return true;
  }
  for (const entry of detachedContinuations(state)) {
    if (entry.kind !== "workflow-tool") continue;
    if (!isObject(entry.state)) return true;
    if (entry.state.cancelled === true) continue;
    if (!Array.isArray(entry.state.activeCalls) || entry.state.activeCalls.length > 0) return true;
  }
  return false;
}

export function isSessionStateEligibleForUpgrade(
  state: SessionStateMap | undefined,
  now: number,
): boolean {
  const view = sessionView(storedProjection(state), state);
  const continuations = [...foregroundContinuations(state), ...detachedContinuations(state)];
  const wait = sessionWait(waitFactsOf(view, state), now, continuations);
  return canUpgradeSession(wait, hasWorkingWorkflowTasks(state));
}

export async function evaluateSessionCodeUpgrade(input: {
  readonly ctx: ContextContainer;
  readonly now: number;
  readonly observedRevision?: string;
  readonly port: CodeUpgradePort;
  readonly session: HarnessSession;
  readonly stack: HarnessStack;
}): Promise<{
  readonly session: HarnessSession;
  readonly state: CodeUpgradeState | undefined;
}> {
  const { ctx, now, observedRevision, port, session, stack } = input;
  let state = observeCodeRevision(
    readCodeUpgradeState(session.state),
    observedRevision,
    port.currentRevision,
  );
  const projection = currentProjection(ctx);
  const view = sessionView(projection, session.state);
  const continuations = [
    ...foregroundContinuations(session.state),
    ...detachedContinuations(session.state),
  ];
  const wait = sessionWait(waitFactsOf(view, session.state), now, continuations);
  const eligible = canUpgradeSession(wait, hasWorkingWorkflowTasks(session.state));

  if (!eligible) {
    if (state?.upgradeAt !== undefined) {
      state = {
        ...(state.lastUpgradedAt !== undefined && { lastUpgradedAt: state.lastUpgradedAt }),
        ...(state.observedRevision !== undefined && { observedRevision: state.observedRevision }),
      };
    }
  } else if (
    state?.observedRevision !== undefined &&
    state.observedRevision !== port.currentRevision
  ) {
    const decision = await evaluateCodeUpgrade(stack, {
      ...harnessObserverContext(ctx, { history: session.history }),
      currentRevision: port.currentRevision,
      ...(state.lastUpgradedAt !== undefined && { lastUpgradedAt: state.lastUpgradedAt }),
      targetRevision: state.observedRevision,
      transferCost: port.transferCost,
    });
    state = planCodeUpgrade(state, decision, now);
  }

  const nextState = writeCodeUpgradeState(session.state, state);
  return {
    session: nextState === session.state ? session : { ...session, state: nextState },
    state,
  };
}
