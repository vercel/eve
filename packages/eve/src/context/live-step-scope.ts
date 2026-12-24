import { ContextKey } from "#context/key.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-wait.js";

export const LiveStepScopeKey = /*#__PURE__*/ new ContextKey<{
  readonly runtime: StepRuntime;
  readonly store: SessionStore;
}>("eve.liveStepScope");
