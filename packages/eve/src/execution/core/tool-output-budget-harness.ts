import {
  boundToolModelOutput,
  validateToolOutputMaxBytes,
} from "#execution/tool-port/output-budget.js";
import { SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

/** Options for {@link createToolOutputBudgetHarness}. */
export interface ToolOutputBudgetHarnessOptions {
  /** Maximum UTF-8 byte budget for model-facing tool text outputs. Defaults to `100_000`; set to `Infinity` to disable. */
  readonly maxBytes?: number;
}

const activeToolResultBudget = new WeakSet<object>();

/** Creates a composable harness layer that bounds model-facing tool text outputs to a UTF-8 byte budget (exempting `eve__skill`). */
export function createToolOutputBudgetHarness(
  options: ToolOutputBudgetHarnessOptions = {},
): Harness {
  const maxBytes = validateToolOutputMaxBytes(options.maxBytes);
  return defineHarness({
    toolResult: async (ctx, below) => {
      if (activeToolResultBudget.has(ctx)) return await below();
      activeToolResultBudget.add(ctx);
      try {
        const output = await below();
        if (
          ctx.outcome === "denied" ||
          ctx.toolName === SKILL_TOOL_NAME ||
          maxBytes === Number.POSITIVE_INFINITY
        ) {
          return output;
        }
        return boundToolModelOutput(output, maxBytes);
      } finally {
        activeToolResultBudget.delete(ctx);
      }
    },
  });
}

/** Default tool-output budget harness enforcing a 100,000-byte UTF-8 model-facing text budget (exempting `eve__skill`), included in {@link defaultCoreHarness}. */
export const defaultToolOutputBudgetHarness: Harness =
  /*#__PURE__*/ createToolOutputBudgetHarness();
