export interface InProcessWorkflowShim {
  readonly hasHost: () => boolean;
  readonly runBody: <T>(ctx: never, fn: () => Promise<T>) => Promise<T>;
  readonly attachStepCapabilities: (ctx: never) => {
    readonly release: (options?: { readonly force?: boolean }) => Promise<void> | undefined;
  };
  readonly createHook: (options?: { readonly token?: string }) => unknown;
  readonly createWebhook: (options?: {
    readonly respondWith?: Response | "manual";
    readonly token?: string;
  }) => unknown;
  readonly sleep: (duration: number | string | Date) => Promise<void>;
  readonly lock: (
    key: string,
    options: { readonly concurrency?: number; readonly lease?: string | number } | undefined,
    createLostError: (key: string, fencingToken: number, leaseExpiresAt: Date) => Error,
  ) => Promise<unknown>;
  readonly getWorkflowMetadata: () => {
    readonly url: string;
    readonly workflowName: string;
    readonly workflowRunId: string;
    readonly workflowStartedAt: Date;
  };
  readonly resumeHook: (token: string, payload: unknown) => Promise<boolean>;
  readonly resumeWebhook: (token: string, request: Request) => Promise<Response | undefined>;
  readonly start: (
    workflow: (...args: unknown[]) => Promise<unknown>,
    args?: unknown[],
  ) => Promise<unknown>;
}

const WORKFLOW_SHIM_SYMBOL = Symbol.for("eve.in-process-workflow-shim");

export function getInProcessWorkflowShim(): InProcessWorkflowShim | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[WORKFLOW_SHIM_SYMBOL] as
    | InProcessWorkflowShim
    | undefined;
}

export function activeInProcessWorkflowShim(): InProcessWorkflowShim | undefined {
  const shim = getInProcessWorkflowShim();
  return shim?.hasHost() ? shim : undefined;
}

export function setInProcessWorkflowShim(shim: InProcessWorkflowShim): void {
  (globalThis as Record<PropertyKey, unknown>)[WORKFLOW_SHIM_SYMBOL] = shim;
}
