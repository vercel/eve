import { workflowEntryReference } from "#execution/workflow-entry-reference.js";
import {
  SUBSCRIPTION_DELIVERY_WORKFLOW_NAME,
  SUBSCRIPTION_KEY_WORKFLOW_NAME,
  SUBSCRIPTION_WORKFLOW_NAME,
  WORKFLOW_TOOL_RUN_WORKFLOW_NAME,
} from "#hosts/workflow/runtime/stable-workflow-names.js";
import { EVE_PACKAGE_NAME } from "#shared/package-name.js";

const STABLE_ID_BASE = EVE_PACKAGE_NAME;

export { workflowEntryReference };

export const workflowToolRunWorkflowReference = {
  workflowId: `workflow//${STABLE_ID_BASE}//${WORKFLOW_TOOL_RUN_WORKFLOW_NAME}`,
};

export const subscriptionWorkflowReference = {
  workflowId: `workflow//${STABLE_ID_BASE}//${SUBSCRIPTION_WORKFLOW_NAME}`,
};

export const subscriptionDeliveryWorkflowReference = {
  workflowId: `workflow//${STABLE_ID_BASE}//${SUBSCRIPTION_DELIVERY_WORKFLOW_NAME}`,
};

export const subscriptionKeyWorkflowReference = {
  workflowId: `workflow//${STABLE_ID_BASE}//${SUBSCRIPTION_KEY_WORKFLOW_NAME}`,
};
