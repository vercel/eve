import { createRunner, createSignedContinuationCodec, getHostFunctionContext, RunError } from "run";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";

export const workflowSandboxModule = {
  createRunner,
  createSignedContinuationCodec,
  getHostFunctionContext,
  RunError,
};

export function installWorkflowSandboxRuntime(): void {
  installWorkflowSandboxModule(workflowSandboxModule);
}
