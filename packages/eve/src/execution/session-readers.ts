import type { RunInput, SessionAuthContext } from "#channel/types.js";
import { readInProcessRun } from "#execution/hosts.js";
import { invocationOwnerKey } from "#internal/invocation/metadata.js";
import { isMissingRun } from "#internal/invocation/owned-run.js";
import { getWorld } from "#internal/workflow/runtime.js";

export const SESSION_READERS_ATTRIBUTE = "$eve.session_readers";

const NO_READERS = "-";

export function sessionReadersAttribute(
  input: Pick<RunInput, "audienceAuth" | "auth" | "initiatorAuth">,
): string {
  const keys = new Set<string>();
  for (const auth of [input.auth, input.audienceAuth, input.initiatorAuth]) {
    if (auth != null) keys.add(invocationOwnerKey(auth));
  }
  return keys.size === 0 ? NO_READERS : [...keys].join(" ");
}

export async function canReadSession(
  sessionId: string,
  caller: SessionAuthContext,
): Promise<boolean> {
  if (caller.principalType === "local-dev") return true;
  const readers = await recordedReaders(sessionId);
  if (readers === undefined) return true;
  return readers.split(" ").includes(invocationOwnerKey(caller));
}

async function recordedReaders(sessionId: string): Promise<string | undefined> {
  const inProcess = readInProcessRun(sessionId);
  if (inProcess !== undefined) return inProcess.attributes[SESSION_READERS_ATTRIBUTE];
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
    const run = await world.runs.get(sessionId);
    return run.attributes?.[SESSION_READERS_ATTRIBUTE];
  } catch (error) {
    if (isMissingRun(error)) return undefined;
    throw error;
  }
}
