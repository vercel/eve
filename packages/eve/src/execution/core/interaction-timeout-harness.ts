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

function validateTimeoutMs(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(
      `createInteractionTimeoutHarness(): "${field}" must be a positive finite number of milliseconds; got ${String(value)}.`,
    );
  }
  return value;
}

function timeoutMsForKind(
  kind: InteractionKind,
  options: InteractionTimeoutHarnessOptions,
): number | undefined {
  switch (kind) {
    case "approval":
      return options.approvalMs ?? options.defaultMs;
    case "question":
      return options.questionMs ?? options.defaultMs;
    case "sign-in":
      return options.signInMs ?? options.defaultMs;
    case "budget":
      return options.budgetMs ?? options.defaultMs;
  }
}

/** Creates a composable harness layer that sets `expiresAt` deadlines on opened interactions. */
export function createInteractionTimeoutHarness(
  options: InteractionTimeoutHarnessOptions,
): Harness {
  const normalized: InteractionTimeoutHarnessOptions = {
    ...(options.defaultMs !== undefined && {
      defaultMs: validateTimeoutMs(options.defaultMs, "defaultMs"),
    }),
    ...(options.approvalMs !== undefined && {
      approvalMs: validateTimeoutMs(options.approvalMs, "approvalMs"),
    }),
    ...(options.questionMs !== undefined && {
      questionMs: validateTimeoutMs(options.questionMs, "questionMs"),
    }),
    ...(options.signInMs !== undefined && {
      signInMs: validateTimeoutMs(options.signInMs, "signInMs"),
    }),
    ...(options.budgetMs !== undefined && {
      budgetMs: validateTimeoutMs(options.budgetMs, "budgetMs"),
    }),
  };

  return defineHarness({
    interaction: {
      open: async (ctx, below) => {
        const opening = await below();
        const timeoutMs = timeoutMsForKind(ctx.kind, normalized);
        if (timeoutMs === undefined) return opening;
        return {
          ...opening,
          expiresAt: new Date(ctx.now.getTime() + timeoutMs).toISOString(),
        };
      },
    },
  });
}
