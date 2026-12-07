import type { ContinuationDriver } from "#execution/continuation-driver.js";
import { workflowToolContinuations } from "#execution/tools/workflow/runs.js";

export const workflowToolContinuationDriver: ContinuationDriver = {
  kind: "workflow-tool",
  inspect(_runtime, store, activeTurnId) {
    if (activeTurnId === undefined) return [];
    return workflowToolContinuations(store.session().state, activeTurnId);
  },
  async resume(_runtime, store) {
    return { next: null, session: store.session() };
  },
  async cancel() {},
};
