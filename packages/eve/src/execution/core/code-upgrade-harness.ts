import {
  defineHarness,
  type CodeUpgradeDecision,
  type Harness,
} from "#shared/harness-definition.js";

const DEFAULT_CODE_UPGRADE_AFTER_IDLE_MS = 5 * 60_000;
const DEFAULT_CODE_UPGRADE_MIN_INTERVAL_MS = 30 * 60_000;

/** Configuration for {@link createCodeUpgradeHarness}. */
export interface CodeUpgradeHarnessOptions {
  /** Idle quiet period before upgrading on `"transfer"` hosts. Defaults to 5 minutes. */
  readonly afterIdleMs?: number;
  /** Minimum interval between upgrades per session on `"transfer"` hosts. Defaults to 30 minutes. */
  readonly minIntervalMs?: number;
}

/** Creates a harness layer that governs when an idle session upgrades to a newer code revision. */
export function createCodeUpgradeHarness(options: CodeUpgradeHarnessOptions = {}): Harness {
  const afterIdleMs = Math.max(0, options.afterIdleMs ?? DEFAULT_CODE_UPGRADE_AFTER_IDLE_MS);
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? DEFAULT_CODE_UPGRADE_MIN_INTERVAL_MS);
  return defineHarness({
    codeUpgrade(ctx): CodeUpgradeDecision {
      if (ctx.transferCost === "zero") return { afterIdleMs: 0 };
      const now = Date.now();
      const cooldownRemaining =
        ctx.lastUpgradedAt === undefined ? 0 : ctx.lastUpgradedAt + minIntervalMs - now;
      return { afterIdleMs: Math.max(afterIdleMs, cooldownRemaining) };
    },
  });
}

/** Default code-upgrade harness included in {@link defaultCoreHarness}. */
export const defaultCodeUpgradeHarness: Harness = /*#__PURE__*/ createCodeUpgradeHarness();
