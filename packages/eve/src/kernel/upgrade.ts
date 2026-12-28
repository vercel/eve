import { SESSION_STATE_KEYS, sessionStateSlot } from "#kernel/session-state.js";
import type { SessionWait } from "#kernel/wait.js";
import type { CodeUpgradeDecision } from "#shared/harness-definition.js";

type StateMap = Readonly<Record<string, unknown>>;

export interface CodeUpgradeState {
  readonly observedRevision?: string;
  readonly lastUpgradedAt?: number;
  readonly upgradeAt?: number;
}

export const codeUpgradeState = sessionStateSlot<CodeUpgradeState>(SESSION_STATE_KEYS.codeUpgrade);

export function canUpgradeSession(wait: SessionWait, hasWorkflowTasks: boolean): boolean {
  return wait.kind === "idle" && !hasWorkflowTasks;
}

export function readCodeUpgradeState(state: StateMap | undefined): CodeUpgradeState | undefined {
  const raw = codeUpgradeState.read(state);
  if (typeof raw !== "object" || raw === null) return undefined;
  return raw;
}

export function writeCodeUpgradeState<S extends StateMap>(
  state: S | undefined,
  value: CodeUpgradeState | undefined,
): S | undefined {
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
    return current?.lastUpgradedAt === undefined
      ? undefined
      : { lastUpgradedAt: current.lastUpgradedAt };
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
  if (current?.observedRevision === undefined) return current;
  if (decision === "skip") {
    if (current.upgradeAt === undefined) return current;
    return {
      ...(current.lastUpgradedAt !== undefined && { lastUpgradedAt: current.lastUpgradedAt }),
      observedRevision: current.observedRevision,
    };
  }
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
