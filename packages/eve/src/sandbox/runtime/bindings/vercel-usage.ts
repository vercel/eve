import type { SandboxUsage } from "#public/sandbox/provider.js";
import { getNamedVercelSandbox } from "#sandbox/runtime/bindings/vercel-lookup.js";
import type {
  VercelCreateOptions,
  VercelModule,
  VercelSandbox,
} from "#sandbox/runtime/bindings/vercel-sdk-types.js";

const DEFAULT_USAGE_POLL_INTERVAL_MS = 1_000;
const DEFAULT_USAGE_MAX_ATTEMPTS = 5;
const DEFAULT_USAGE_MAX_WAIT_MS = 5_000;

interface VercelSessionUsageLike {
  readonly id?: unknown;
  readonly sessionId?: unknown;
  readonly status?: unknown;
  readonly duration?: unknown;
  readonly activeCpuUsageMs?: unknown;
  readonly activeCpuDurationMs?: unknown;
  readonly vcpus?: unknown;
  readonly memory?: unknown;
  readonly region?: unknown;
  readonly networkTransfer?: {
    readonly ingress?: unknown;
    readonly egress?: unknown;
  };
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sessionOf(sandbox: VercelSandbox): VercelSessionUsageLike | undefined {
  if (typeof sandbox.currentSession !== "function") return undefined;
  try {
    return sandbox.currentSession() as VercelSessionUsageLike;
  } catch {
    return undefined;
  }
}

function extractFromRecord(
  record: VercelSessionUsageLike | undefined,
  fallback?: {
    readonly memory?: unknown;
    readonly region?: unknown;
    readonly vcpus?: unknown;
  },
): SandboxUsage | undefined {
  if (record === undefined || record.status !== "stopped") return undefined;
  const durationMs = nonNegativeNumber(record.duration);
  const activeCpuMs = nonNegativeNumber(record.activeCpuUsageMs ?? record.activeCpuDurationMs);
  const networkIngressBytes = nonNegativeInt(record.networkTransfer?.ingress);
  const networkEgressBytes = nonNegativeInt(record.networkTransfer?.egress);
  if (
    durationMs === undefined &&
    activeCpuMs === undefined &&
    networkIngressBytes === undefined &&
    networkEgressBytes === undefined
  ) {
    return undefined;
  }
  const providerSessionId = nonEmptyString(record.sessionId ?? record.id);
  const vcpus = nonNegativeNumber(record.vcpus ?? fallback?.vcpus);
  const memoryMb = nonNegativeNumber(record.memory ?? fallback?.memory);
  const region = nonEmptyString(record.region ?? fallback?.region);
  return {
    ...(providerSessionId !== undefined && { providerSessionId }),
    ...(durationMs !== undefined && { durationMs }),
    ...(activeCpuMs !== undefined && { activeCpuMs }),
    ...(vcpus !== undefined && { vcpus }),
    ...(memoryMb !== undefined && { memoryMb }),
    ...(region !== undefined && { region }),
    ...(networkIngressBytes !== undefined && { networkIngressBytes }),
    ...(networkEgressBytes !== undefined && { networkEgressBytes }),
  };
}

export function extractVercelSessionUsage(
  sandbox: VercelSandbox,
  stopResult?: unknown,
): SandboxUsage | undefined {
  const fallback = {
    memory: sandbox.memory,
    region: sandbox.region,
    vcpus: sandbox.vcpus,
  };
  const fromStop =
    stopResult !== null && typeof stopResult === "object"
      ? extractFromRecord(stopResult as VercelSessionUsageLike, fallback)
      : undefined;
  if (fromStop !== undefined) return fromStop;
  const current = sessionOf(sandbox);
  if (current !== undefined) return extractFromRecord(current, fallback);
  return extractFromRecord(
    {
      activeCpuUsageMs: sandbox.activeCpuUsageMs,
      memory: sandbox.memory,
      networkTransfer: sandbox.networkTransfer,
      region: sandbox.region,
      status: sandbox.status,
      vcpus: sandbox.vcpus,
    },
    fallback,
  );
}

function shouldPollAfterStop(sandbox: VercelSandbox, stopResult: unknown): boolean {
  const stopStatus =
    stopResult !== null && typeof stopResult === "object"
      ? (stopResult as VercelSessionUsageLike).status
      : undefined;
  const currentStatus = sessionOf(sandbox)?.status ?? sandbox.status;
  const status = stopStatus ?? currentStatus;
  return status === "stopping" || status === "snapshotting" || status === "stopped";
}

function sessionIdOf(sandbox: VercelSandbox, stopResult?: unknown): string | undefined {
  const fromStop =
    stopResult !== null && typeof stopResult === "object"
      ? nonEmptyString(
          (stopResult as VercelSessionUsageLike).sessionId ??
            (stopResult as VercelSessionUsageLike).id,
        )
      : undefined;
  if (fromStop !== undefined) return fromStop;
  const current = sessionOf(sandbox);
  return nonEmptyString(current?.sessionId ?? current?.id);
}

export interface ReadVercelStoppedSessionUsageInput {
  readonly createOptions: VercelCreateOptions;
  readonly maxAttempts?: number;
  readonly maxWaitMs?: number;
  readonly pollIntervalMs?: number;
  readonly sandbox: VercelSandbox;
  readonly sandboxModule: VercelModule;
  readonly signal?: AbortSignal;
  readonly stopResult?: unknown;
}

export async function readVercelStoppedSessionUsage(
  input: ReadVercelStoppedSessionUsageInput,
): Promise<SandboxUsage | undefined> {
  const immediate = extractVercelSessionUsage(input.sandbox, input.stopResult);
  if (immediate !== undefined) return immediate;
  if (!shouldPollAfterStop(input.sandbox, input.stopResult)) return undefined;

  const expectedSessionId = sessionIdOf(input.sandbox, input.stopResult);
  const maxAttempts = input.maxAttempts ?? DEFAULT_USAGE_MAX_ATTEMPTS;
  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_USAGE_POLL_INTERVAL_MS;
  const maxWaitMs = input.maxWaitMs ?? DEFAULT_USAGE_MAX_WAIT_MS;
  if (maxWaitMs <= 0 || input.signal?.aborted === true) return undefined;

  const deadline = Date.now() + maxWaitMs;
  const deadlineController = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  if (Number.isFinite(maxWaitMs)) {
    deadlineTimer = setTimeout(() => {
      deadlineController.abort(new Error("Vercel sandbox usage poll deadline elapsed."));
    }, maxWaitMs);
    deadlineTimer.unref?.();
  }
  const pollSignal =
    input.signal === undefined
      ? deadlineController.signal
      : AbortSignal.any([input.signal, deadlineController.signal]);
  const lookupOptions = { ...input.createOptions, signal: pollSignal };
  const isAborted = (): boolean => pollSignal.aborted;

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const remainingBeforeWait = deadline - Date.now();
      if (
        isAborted() ||
        remainingBeforeWait <= 0 ||
        (pollIntervalMs > 0 && remainingBeforeWait <= pollIntervalMs)
      ) {
        return undefined;
      }
      try {
        await waitMs(pollIntervalMs, pollSignal);
      } catch {
        return undefined;
      }
      if (isAborted() || deadline - Date.now() <= 0) return undefined;
      let fresh: VercelSandbox | null;
      try {
        fresh = await getNamedVercelSandbox({
          createOptions: lookupOptions,
          sandboxModule: input.sandboxModule,
          sandboxName: input.sandbox.name,
        });
      } catch {
        return undefined;
      }
      if (fresh === null) return undefined;
      const freshSessionId = sessionIdOf(fresh);
      if (
        expectedSessionId !== undefined &&
        freshSessionId !== undefined &&
        freshSessionId !== expectedSessionId
      ) {
        return undefined;
      }
      const usage = extractVercelSessionUsage(fresh);
      if (usage !== undefined) return usage;
      const status = sessionOf(fresh)?.status ?? fresh.status;
      if (
        status === "failed" ||
        status === "aborted" ||
        status === "running" ||
        status === "pending"
      ) {
        return undefined;
      }
    }
    return undefined;
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
  }
}

async function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
