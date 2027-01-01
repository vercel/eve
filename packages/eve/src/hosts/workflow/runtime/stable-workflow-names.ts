import { WORKFLOW_ENTRY_NAME } from "#execution/workflow-entry-reference.js";

export { WORKFLOW_ENTRY_NAME };
export const TURN_WORKFLOW_NAME = "turnWorkflow";
export const SESSION_TIMEOUT_WORKFLOW_NAME = "sessionTimeoutWorkflow";
export const WORKFLOW_TOOL_RUN_WORKFLOW_NAME = "workflowToolRunWorkflow";
export const SUBSCRIPTION_WORKFLOW_NAME = "subscriptionWorkflow";
export const SUBSCRIPTION_KEY_WORKFLOW_NAME = "subscriptionKeyWorkflow";
export const SUBSCRIPTION_DELIVERY_WORKFLOW_NAME = "subscriptionDeliveryWorkflow";

export type StableWorkflowName =
  | typeof WORKFLOW_ENTRY_NAME
  | typeof TURN_WORKFLOW_NAME
  | typeof SESSION_TIMEOUT_WORKFLOW_NAME
  | typeof WORKFLOW_TOOL_RUN_WORKFLOW_NAME
  | typeof SUBSCRIPTION_WORKFLOW_NAME
  | typeof SUBSCRIPTION_KEY_WORKFLOW_NAME
  | typeof SUBSCRIPTION_DELIVERY_WORKFLOW_NAME;

export const STABLE_WORKFLOW_NAMES: ReadonlySet<StableWorkflowName> = new Set([
  WORKFLOW_ENTRY_NAME,
  TURN_WORKFLOW_NAME,
  SESSION_TIMEOUT_WORKFLOW_NAME,
  WORKFLOW_TOOL_RUN_WORKFLOW_NAME,
  SUBSCRIPTION_WORKFLOW_NAME,
  SUBSCRIPTION_KEY_WORKFLOW_NAME,
  SUBSCRIPTION_DELIVERY_WORKFLOW_NAME,
]);
