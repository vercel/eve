import { webhookDeliveryWorkflowReference } from "#execution/workflow-references.js";
import { startWorkflowOnCurrentDeployment } from "#execution/workflow-runtime.js";
import type {
  WebhookBatchDeliveryInput,
  WebhookBatchDispatchInput,
} from "#runtime/webhooks/types.js";

export async function enqueueWebhookBatch(input: WebhookBatchDispatchInput): Promise<void> {
  const payload: WebhookBatchDeliveryInput = {
    source: input.source,
    occurrences: input.occurrences,
    requestTraceContext: input.requestTraceContext,
    origin: {
      compiledArtifactsSource: input.compiledArtifactsSource,
      deploymentId: process.env.VERCEL_DEPLOYMENT_ID?.trim() || "local",
    },
  };
  await startWorkflowOnCurrentDeployment(webhookDeliveryWorkflowReference, [payload]);
}
