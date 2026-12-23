import type { InteractionKind } from "#protocol/session-events/families/interaction.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

/** Per-kind timeout configuration for {@link createInteractionTimeoutHarness}. */
export interface InteractionTimeoutHarnessOptions {
  /** Default timeout in milliseconds applied to any interaction kind without a specific override. */
  readonly defaultMs?: number;
  /** Timeout in milliseconds for tool approval interactions. */
  readonly approvalMs?: number;
  /** Timeout in milliseconds for question interactions. */
  readonly questionMs?: number;
  /** Timeout in milliseconds for OAuth sign-in interactions. */
  readonly signInMs?: number;
  /** Timeout in milliseconds for budget continuation interactions. */
  readonly budgetMs?: number;
}

const FIELD_BY_KIND = {
  approval: "approvalMs",
  budget: "budgetMs",
  question: "questionMs",
  "sign-in": "signInMs",
} as const satisfies Record<InteractionKind, keyof InteractionTimeoutHarnessOptions>;

const TIMEOUT_FIELDS = [
  "defaultMs",
  "approvalMs",
  "questionMs",
  "signInMs",
  "budgetMs",
] as const satisfies readonly (keyof InteractionTimeoutHarnessOptions)[];

/** Creates a composable harness layer that sets `expiresAt` deadlines on opened interactions. */
export function createInteractionTimeoutHarness(
  options: InteractionTimeoutHarnessOptions,
): Harness {
  const normalized: Partial<Record<keyof InteractionTimeoutHarnessOptions, number>> = {};
  for (const field of TIMEOUT_FIELDS) {
    const value = options[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(
        `createInteractionTimeoutHarness(): "${field}" must be a positive finite number of milliseconds; got ${String(value)}.`,
      );
    }
    normalized[field] = value;
  }

  return defineHarness({
    interaction: {
      open: async (ctx, below) => {
        const opening = await below();
        const timeoutMs = normalized[FIELD_BY_KIND[ctx.kind]] ?? normalized.defaultMs;
        if (timeoutMs === undefined) return opening;
        return {
          ...opening,
          expiresAt: new Date(ctx.now.getTime() + timeoutMs).toISOString(),
        };
      },
    },
  });
}
