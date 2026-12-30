import { RunExpiredError, WorkflowRunNotFoundError, WorkflowWorldError } from "@workflow/errors";

import type { SessionAuthContext } from "#channel/types.js";
import { readInProcessRun } from "#execution/hosts.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
  invocationOwnerKey,
} from "#execution/invocation/metadata.js";
import { canReachLegacyHostedRun } from "#backcompat/pre-1-28-hosted-agent/index.js";
import {
  SESSION_AGENT_ATTRIBUTE,
  readRequestLegacyHostedFallback,
  requestMayReachSessionAgent,
} from "#execution/request-agent.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";

export async function readOwnedInvocationRun(
  sessionId: string,
  auth: SessionAuthContext | null,
  request: Request,
) {
  const inProcess = readInProcessRun(sessionId);
  const worldRun = inProcess === undefined ? await readWorldRun(sessionId) : undefined;
  const run = inProcess ?? worldRun;
  if (run === undefined || run.attributes[INVOCATION_TOKEN_ATTRIBUTE] === undefined)
    return undefined;
  if (!requestMayReachSessionAgent(request, run.attributes[SESSION_AGENT_ATTRIBUTE])) {
    const legacyHosted = readRequestLegacyHostedFallback(request);
    if (
      legacyHosted === undefined ||
      worldRun === undefined ||
      !(await canReachLegacyHostedRun({
        legacyAgentNames: legacyHosted.agentNames,
        run: worldRun,
        sessionId,
      }))
    ) {
      return undefined;
    }
  }
  return run.attributes[INVOCATION_OWNER_ATTRIBUTE] === invocationOwnerKey(auth) ? run : undefined;
}

export async function readWorldRun(sessionId: string, params?: { readonly resolveData: "none" }) {
  let world: Awaited<ReturnType<typeof getWorld>>;
  try {
    world = await getWorld();
  } catch (error) {
    if (error instanceof Error && error.message.includes("@workflow/core createWorld()")) {
      return undefined;
    }
    throw error;
  }
  try {
    return await world.runs.get(sessionId, params);
  } catch (error) {
    if (isMissingRun(error)) return undefined;
    throw error;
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

function isUnsafeEntityIdError(error: unknown): boolean {
  return error instanceof Error && error.name === "UnsafeEntityIdError";
}

export function invocationContinuationToken(
  run: NonNullable<Awaited<ReturnType<typeof readOwnedInvocationRun>>>,
): string | undefined {
  return run.attributes[INVOCATION_TOKEN_ATTRIBUTE];
}
