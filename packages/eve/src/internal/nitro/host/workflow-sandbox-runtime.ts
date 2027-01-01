import { createRunner, createSignedContinuationCodec, getHostFunctionContext, RunError } from "run";

export const workflowSandboxModule = {
  createRunner,
  createSignedContinuationCodec,
  getHostFunctionContext,
  RunError,
};
