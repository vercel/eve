import { SESSION_STATE_KEYS, sessionStateSlot } from "#kernel/session-state.js";
import type { SessionWait } from "#kernel/wait.js";

/** Policy decision returned by a harness `codeUpgrade` stage when a newer code revision is observed. */
export type CodeUpgradeDecision = "skip" | { readonly afterIdleMs: number };

export interface CodeUpgradeState {
  readonly observedRevision?: string;
  readonly lastUpgradedAt?: number;
  readonly upgradeAt?: number;
}

const codeUpgradeState = sessionStateSlot<CodeUpgradeState>(SESSION_STATE_KEYS.codeUpgrade);

export function canUpgradeSession(wait: SessionWait, hasWorkingTasks: boolean): boolean {
  return wait.kind === "idle" && !hasWorkingTasks;
}

export function readCodeUpgradeState(
  state: Readonly<Record<string, unknown>> | undefined,
): CodeUpgradeState | undefined {
  return codeUpgradeState.read(state);
}

export function writeCodeUpgradeState<T extends Readonly<Record<string, unknown>>>(
  state: T | undefined,
  value: CodeUpgradeState | undefined,
): T | undefined {
  if (
    value === undefined ||
    (value.observedRevision === undefined &&
      value.lastUpgradedAt === undefined &&
      value.upgradeAt === undefined)
  ) {
    return codeUpgradeState.write(state, undefined);
  }
  return codeUpgradeState.write(state, value);
}

export function observeCodeRevision(
  current: CodeUpgradeState | undefined,
  observedRevision: string | undefined,
  currentRevision: string,
): CodeUpgradeState | undefined {
  if (observedRevision === undefined || observedRevision.length === 0) return current;
  if (observedRevision === currentRevision) {
    if (current?.observedRevision === undefined && current?.upgradeAt === undefined) return current;
    return recordCodeUpgradeRetained(current);
  }
  if (current?.observedRevision === observedRevision) return current;
  return {
    ...(current?.lastUpgradedAt !== undefined && { lastUpgradedAt: current.lastUpgradedAt }),
    observedRevision,
  };
}

export function planCodeUpgrade(
  current: CodeUpgradeState | undefined,
  decision: CodeUpgradeDecision,
  now: number,
): CodeUpgradeState | undefined {
  if (decision === "skip") {
    if (current?.upgradeAt === undefined) return current;
    return {
      ...(current.lastUpgradedAt !== undefined && { lastUpgradedAt: current.lastUpgradedAt }),
      ...(current.observedRevision !== undefined && { observedRevision: current.observedRevision }),
    };
  }
  if (current?.observedRevision === undefined) return current;
  const delay = Number.isFinite(decision.afterIdleMs) ? Math.max(0, decision.afterIdleMs) : 0;
  return {
    ...(current.lastUpgradedAt !== undefined && { lastUpgradedAt: current.lastUpgradedAt }),
    observedRevision: current.observedRevision,
    upgradeAt: now + delay,
  };
}

export function recordCodeUpgradeCompleted(now: number): CodeUpgradeState {
  return { lastUpgradedAt: now };
}

export function recordCodeUpgradeRetained(
  current: CodeUpgradeState | undefined,
): CodeUpgradeState | undefined {
  return current?.lastUpgradedAt === undefined
    ? undefined
    : { lastUpgradedAt: current.lastUpgradedAt };
}
