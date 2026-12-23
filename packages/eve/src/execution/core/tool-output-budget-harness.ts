import {
  boundToolHistoryMessages,
  boundToolModelOutput,
  validateToolOutputMaxBytes,
} from "#execution/tool-port/output-budget.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

/** Options for {@link createToolOutputBudgetHarness}. */
export interface ToolOutputBudgetHarnessOptions {
  /** Maximum UTF-8 byte budget for model-facing tool text outputs. Defaults to `48_000`; set to `Infinity` to disable. */
  readonly maxBytes?: number;
}

const activeToolResultBudget = new WeakSet<object>();
const activeRequestBudget = new WeakSet<object>();

/** Creates a composable harness layer that bounds model-facing tool text outputs to a UTF-8 byte budget. */
export function createToolOutputBudgetHarness(
  options: ToolOutputBudgetHarnessOptions = {},
): Harness {
  const maxBytes = validateToolOutputMaxBytes(options.maxBytes);
  return defineHarness({
    request: async (ctx, below) => {
      if (activeRequestBudget.has(ctx)) return await below();
      activeRequestBudget.add(ctx);
      try {
        const req = await below();
        if (maxBytes === Number.POSITIVE_INFINITY) return req;
        const messages = boundToolHistoryMessages(req.messages, maxBytes);
        return messages === req.messages ? req : { ...req, messages };
      } finally {
        activeRequestBudget.delete(ctx);
      }
    },
    toolResult: async (ctx, below) => {
      if (activeToolResultBudget.has(ctx)) return await below();
      activeToolResultBudget.add(ctx);
      try {
        const output = await below();
        if (ctx.outcome === "denied" || maxBytes === Number.POSITIVE_INFINITY) return output;
        return boundToolModelOutput(output, maxBytes);
      } finally {
        activeToolResultBudget.delete(ctx);
      }
    },
  });
}

/** Default tool-output budget harness enforcing a 48,000-byte UTF-8 model-facing text budget, included in {@link defaultCoreHarness}. */
export const defaultToolOutputBudgetHarness: Harness =
  /*#__PURE__*/ createToolOutputBudgetHarness();
