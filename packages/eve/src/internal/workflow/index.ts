import * as core from "#compiled/@workflow/core/index.js";

export * from "#compiled/@workflow/core/index.js";

interface InProcessWorkflowCoreShim {
  readonly hasHost: () => boolean;
  readonly createHook: typeof core.createHook;
  readonly createWebhook: typeof core.createWebhook;
  readonly getWorkflowMetadata: typeof core.getWorkflowMetadata;
  readonly sleep: typeof core.sleep;
}

function inProcessWorkflowShim(): InProcessWorkflowCoreShim | undefined {
  const shim = (globalThis as Record<PropertyKey, unknown>)[
    Symbol.for("eve.in-process-workflow-shim")
  ] as InProcessWorkflowCoreShim | undefined;
  return shim?.hasHost() ? shim : undefined;
}

export const createHook = ((...args: Parameters<typeof core.createHook>) => {
  const shim = inProcessWorkflowShim();
  return shim !== undefined ? shim.createHook(...args) : core.createHook(...args);
}) as typeof core.createHook;

export const createWebhook = ((...args: Parameters<typeof core.createWebhook>) => {
  const shim = inProcessWorkflowShim();
  return shim !== undefined ? shim.createWebhook(...args) : core.createWebhook(...args);
}) as typeof core.createWebhook;

export const getWorkflowMetadata = (() => {
  const shim = inProcessWorkflowShim();
  return shim !== undefined ? shim.getWorkflowMetadata() : core.getWorkflowMetadata();
}) as typeof core.getWorkflowMetadata;

export const sleep = ((...args: Parameters<typeof core.sleep>) => {
  const shim = inProcessWorkflowShim();
  return shim !== undefined ? shim.sleep(...args) : core.sleep(...args);
}) as typeof core.sleep;

export async function fetch(...args: Parameters<typeof globalThis.fetch>): Promise<Response> {
  "use step";
  return await globalThis.fetch(...args);
}
