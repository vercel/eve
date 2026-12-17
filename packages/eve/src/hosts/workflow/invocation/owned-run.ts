import {
  RunExpiredError,
  WorkflowRunNotFoundError,
  WorkflowWorldError,
} from "#compiled/@workflow/errors/index.js";

import type { SessionAuthContext } from "#channel/types.js";
import { readInProcessRun } from "#execution/hosts.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
  invocationOwnerKey,
} from "#execution/invocation/metadata.js";
import { SESSION_AGENT_ATTRIBUTE, requestMayReachSessionAgent } from "#execution/request-agent.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { TRANSIENT_NETWORK_CODES, readHttpStatus } from "#shared/error-status.js";
import { walkCauseChain } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { sleep } from "#shared/wait-with-signal.js";

const WORLD_RUN_READ_RETRY_DELAYS_MS = [150, 400] as const;
const MAX_RETRY_ELAPSED_MS = 2_000;
const TRANSIENT_TYPE_ERROR_MESSAGE = /^fetch failed\b|failed to fetch|load failed/i;

export async function readOwnedInvocationRun(
  sessionId: string,
  auth: SessionAuthContext | null,
  request: Request,
) {
  const run =
    readInProcessRun(sessionId) ??
    (await readWorldRun(sessionId, undefined, { signal: request.signal }));
  if (run === undefined || run.attributes[INVOCATION_TOKEN_ATTRIBUTE] === undefined)
    return undefined;
  if (!requestMayReachSessionAgent(request, run.attributes[SESSION_AGENT_ATTRIBUTE])) {
    return undefined;
  }
  return run.attributes[INVOCATION_OWNER_ATTRIBUTE] === invocationOwnerKey(auth) ? run : undefined;
}

export async function readWorldRun(
  sessionId: string,
  params?: { readonly resolveData: "none" },
  options?: { readonly signal?: AbortSignal },
) {
  options?.signal?.throwIfAborted();
  let world: Awaited<ReturnType<typeof getWorld>>;
  try {
    world = await getWorld();
  } catch (error) {
    if (error instanceof Error && error.message.includes("@workflow/core createWorld()")) {
      return undefined;
    }
    throw error;
  }
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await world.runs.get(sessionId, params);
    } catch (error) {
      if (isMissingRun(error)) return undefined;
      const delayMs = WORLD_RUN_READ_RETRY_DELAYS_MS[attempt];
      if (
        delayMs === undefined ||
        options?.signal?.aborted === true ||
        Date.now() - startedAt >= MAX_RETRY_ELAPSED_MS ||
        !isTransientWorldReadError(error)
      ) {
        throw error;
      }
      await sleep(delayMs, options?.signal);
    }
  }
}

function isMissingRun(error: unknown): boolean {
  return (
    WorkflowRunNotFoundError.is(error) ||
    RunExpiredError.is(error) ||
    isUnsafeEntityIdError(error) ||
    (WorkflowWorldError.is(error) && error.status === 400)
  );
}

function isTransientWorldReadError(error: unknown): boolean {
  if (WorkflowWorldError.is(error) && error.code === "TIMEOUT") {
    return false;
  }
  const status = readHttpStatus(error);
  if (status !== undefined) {
    return status === 408 || status >= 500;
  }
  if (WorkflowWorldError.is(error) && error.code === "TRANSPORT") {
    return true;
  }
  for (const candidate of walkCauseChain(error)) {
    if (candidate instanceof TypeError && TRANSIENT_TYPE_ERROR_MESSAGE.test(candidate.message)) {
      return true;
    }
    if (
      isObject(candidate) &&
      typeof candidate.code === "string" &&
      TRANSIENT_NETWORK_CODES.has(candidate.code)
    ) {
      return true;
    }
  }
  return false;
}

function isUnsafeEntityIdError(error: unknown): boolean {
  return error instanceof Error && error.name === "UnsafeEntityIdError";
}

export function invocationContinuationToken(
  run: NonNullable<Awaited<ReturnType<typeof readOwnedInvocationRun>>>,
): string | undefined {
  return run.attributes[INVOCATION_TOKEN_ATTRIBUTE];
}
