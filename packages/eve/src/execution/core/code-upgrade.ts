import type { ContextContainer } from "#context/container.js";
import type { CodeUpgradePort } from "#context/core-host.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import { evaluateCodeUpgrade, type HarnessStack } from "#definitions/harness/stack.js";
import { isSessionStateEligibleForUpgrade } from "#execution/core/code-upgrade-eligibility.js";
import { currentProjection } from "#harness/session-machine/current.js";
import type { HarnessSession } from "#harness/types.js";
import {
  observeCodeRevision,
  planCodeUpgrade,
  readCodeUpgradeState,
  writeCodeUpgradeState,
  type CodeUpgradeState,
} from "#kernel/upgrade.js";

export { isSessionStateEligibleForUpgrade };

export async function evaluateSessionCodeUpgrade(input: {
  readonly ctx: ContextContainer;
  readonly isIdleWake?: boolean;
  readonly now: number;
  readonly observedRevision?: string;
  readonly port: Pick<CodeUpgradePort, "currentRevision" | "transferCost">;
  readonly session: HarnessSession;
  readonly stack: HarnessStack;
}): Promise<{
  readonly session: HarnessSession;
  readonly state: CodeUpgradeState | undefined;
}> {
  const { ctx, isIdleWake, now, observedRevision, port, session, stack } = input;
  const previous = readCodeUpgradeState(session.state);
  let state = observeCodeRevision(previous, observedRevision, port.currentRevision);
  const eligible = isSessionStateEligibleForUpgrade(session.state, now, currentProjection(ctx));

  if (!eligible) {
    state = planCodeUpgrade(state, "skip", now);
  } else if (
    state?.observedRevision !== undefined &&
    state.observedRevision !== port.currentRevision
  ) {
    const dueUnchanged =
      isIdleWake === true &&
      state.upgradeAt !== undefined &&
      state.upgradeAt <= now &&
      state.observedRevision === previous?.observedRevision;
    if (!dueUnchanged) {
      const decision = await evaluateCodeUpgrade(stack, {
        ...harnessObserverContext(ctx, { history: session.history }),
        currentRevision: port.currentRevision,
        ...(state.lastUpgradedAt !== undefined && { lastUpgradedAt: state.lastUpgradedAt }),
        targetRevision: state.observedRevision,
        transferCost: port.transferCost,
      });
      state = planCodeUpgrade(state, decision, now);
    }
  }

  const nextState = writeCodeUpgradeState(session.state, state);
  return {
    session: nextState === session.state ? session : { ...session, state: nextState },
    state,
  };
}
