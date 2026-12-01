import {
  FatalError as SdkFatalError,
  HookConflictError,
  RateLimitMaxWaitError as SdkRateLimitMaxWaitError,
  RetryableError as SdkRetryableError,
} from "#compiled/@workflow/errors/index.js";

const WORKFLOW_CONTEXT_SYMBOL = Symbol.for("WORKFLOW_CONTEXT");
const WORKFLOW_CREATE_HOOK = Symbol.for("WORKFLOW_CREATE_HOOK");
const WORKFLOW_GET_STREAM_ID = Symbol.for("WORKFLOW_GET_STREAM_ID");
const WORKFLOW_RATE_LIMIT = Symbol.for("WORKFLOW_RATE_LIMIT");
const WORKFLOW_SLEEP = Symbol.for("WORKFLOW_SLEEP");
const WORKFLOW_USE_STEP = Symbol.for("WORKFLOW_USE_STEP");
const STREAM_NAME_SYMBOL = Symbol.for("WORKFLOW_STREAM_NAME");

interface WorkflowHook<T> extends AsyncIterable<T> {
  readonly token: string;
  getConflict(): Promise<{ readonly runId: string } | null>;
}

type SetAttributesStep = (
  changes: ReadonlyArray<{ key: string; value: string | null }>,
  options: SetAttributesOptions,
) => Promise<void>;

function readWorkflowGlobal<T>(symbol: symbol): T | undefined {
  return (globalThis as Record<symbol, unknown>)[symbol] as T | undefined;
}

function requireWorkflowGlobal<T>(symbol: symbol, message: string): T {
  const value = readWorkflowGlobal<T>(symbol);
  if (value === undefined) throw new Error(message);
  return value;
}

function workflowErrorExport<T>(name: string, fallback: T): T {
  return readWorkflowGlobal<T>(Symbol.for(`@workflow/errors//${name}`)) ?? fallback;
}

export const FatalError = workflowErrorExport("FatalError", SdkFatalError) as typeof SdkFatalError;
export const RetryableError = workflowErrorExport(
  "RetryableError",
  SdkRetryableError,
) as typeof SdkRetryableError;
export const RateLimitMaxWaitError = workflowErrorExport(
  "RateLimitMaxWaitError",
  SdkRateLimitMaxWaitError,
) as typeof SdkRateLimitMaxWaitError;

export function createHook<T = unknown>(options?: unknown): WorkflowHook<T> {
  const createHookFn = requireWorkflowGlobal<(hookOptions?: unknown) => WorkflowHook<T>>(
    WORKFLOW_CREATE_HOOK,
    "`createHook()` can only be called inside a workflow function",
  );

  const hook = createHookFn(options);
  const getConflict = hook.getConflict.bind(hook);
  hook.getConflict = async () => {
    try {
      return await getConflict();
    } catch (error) {
      if (HookConflictError.is(error) && typeof error.conflictingRunId === "string") {
        return { runId: error.conflictingRunId };
      }
      throw error;
    }
  };
  return hook;
}

export function getWorkflowMetadata(): Record<string, unknown> {
  return requireWorkflowGlobal<Record<string, unknown>>(
    WORKFLOW_CONTEXT_SYMBOL,
    "`getWorkflowMetadata()` can only be called inside a workflow or step function",
  );
}

export function getWritable<T = unknown>(options: { namespace?: string } = {}): WritableStream<T> {
  const getStreamId = requireWorkflowGlobal<(namespace?: string) => string>(
    WORKFLOW_GET_STREAM_ID,
    "`getWritable()` can only be called inside a workflow function",
  );

  return Object.create(globalThis.WritableStream.prototype, {
    [STREAM_NAME_SYMBOL]: {
      value: getStreamId(options.namespace),
      writable: false,
    },
  }) as WritableStream<T>;
}

export function createWebhook<T = unknown>(options?: unknown): WorkflowHook<T> & { url?: string } {
  const { respondWith, token, ...rest } = (options ?? {}) as Record<string, unknown>;
  if (token !== undefined) {
    throw new Error(
      "`createWebhook()` does not accept a `token` option. Use `createHook()` with `resumeHook()` for deterministic tokens.",
    );
  }
  const hook = createHook<T>({
    ...rest,
    metadata: respondWith === undefined ? undefined : { respondWith },
    isWebhook: true,
  }) as WorkflowHook<T> & { url?: string };
  const metadata = getWorkflowMetadata();
  const baseUrl = typeof metadata.url === "string" ? metadata.url : "";

  hook.url = `${baseUrl}/.well-known/workflow/v1/webhook/${encodeURIComponent(hook.token)}`;
  return hook;
}

export function defineHook<T = unknown>(): {
  readonly create: (options?: unknown) => WorkflowHook<T>;
  readonly resume: () => never;
} {
  return {
    create: createHook,
    resume() {
      throw new Error("`defineHook().resume()` can only be called from external contexts.");
    },
  };
}

export function sleep(duration: string | number | Date): Promise<void> {
  return requireWorkflowGlobal<(sleepDuration: string | number | Date) => Promise<void>>(
    WORKFLOW_SLEEP,
    "`sleep()` can only be called inside a workflow function",
  )(duration);
}

export function rateLimit(options: unknown): Promise<void> {
  return requireWorkflowGlobal<(rateLimitOptions: unknown) => Promise<void>>(
    WORKFLOW_RATE_LIMIT,
    "`rateLimit()` can only be called inside a workflow function",
  )(options);
}

export const experimental_rateLimit = rateLimit;

export function resumeHook(): never {
  throw new Error("`resumeHook()` can only be called from outside a workflow function");
}

export function getStepMetadata(): never {
  throw new Error("`getStepMetadata()` can only be called inside a step function");
}

export interface SetAttributesOptions {
  allowReservedAttributes?: boolean;
}

export async function setAttributes(
  attrs: Record<string, string | undefined>,
  options: SetAttributesOptions = {},
): Promise<void> {
  const entries = Object.entries(attrs);
  if (entries.length === 0) return;

  const useStep = requireWorkflowGlobal<(stepId: string) => SetAttributesStep>(
    WORKFLOW_USE_STEP,
    "`setAttributes()` can only be called inside a workflow runtime context",
  );
  const changes = entries.map(([key, value]) => ({
    key,
    value: value === undefined ? null : value,
  }));
  const dispatchOptions =
    options.allowReservedAttributes === true ? { allowReservedAttributes: true } : {};
  await useStep("__builtin_set_attributes")(changes, dispatchOptions);
}
