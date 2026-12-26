import { defineHarness, type Harness } from "#shared/harness-definition.js";

/**
 * Default steering harness included in {@link defaultCoreHarness}.
 * Moves backgroundable foreground work (`bash`, `defineWorkflowTool({ execute })`, and Code Mode)
 * to the background when a steering message arrives so the model can read the message immediately.
 */
export const defaultSteeringHarness: Harness = /*#__PURE__*/ defineHarness({
  steerWork: () => "background",
});
