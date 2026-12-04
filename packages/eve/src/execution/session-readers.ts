import type { RunInput, SessionAuthContext } from "#channel/types.js";
import { readInProcessRun } from "#execution/hosts.js";
import { invocationOwnerKey } from "#internal/invocation/metadata.js";
import { isMissingRun } from "#internal/invocation/owned-run.js";
import { getRun, getWorld } from "#internal/workflow/runtime.js";

export const SESSION_READERS_ATTRIBUTE = "$eve.session_readers";
export const SESSION_JOINED_READERS_NAMESPACE = "eve.session-readers";
export const MAX_JOINED_SESSION_READERS = 64;

const NO_READERS = "-";

type ReaderAuth = SessionAuthContext | null | undefined;

/**
 * Principals that read every session without being recorded: local development, and the
 * deployment's own runtime identity, which schedules, operator tooling, and eval drivers use
 * and which can already act as the agent. Sessions started with no principal are readable only
 * by these.
 */
function readsEverySession(auth: SessionAuthContext): boolean {
  return auth.principalType === "local-dev" || auth.principalType === "runtime";
}

interface RecordedReaders {
  readonly creators: readonly string[];
  joined(): Promise<readonly string[]>;
  join(keys: readonly string[]): Promise<void>;
}

export function sessionReadersAttribute(
  input: Pick<RunInput, "audienceAuth" | "auth" | "initiatorAuth">,
): string {
  const keys = readerKeys([input.auth, input.audienceAuth, input.initiatorAuth]);
  return keys.length === 0 ? NO_READERS : keys.join(" ");
}

export async function canReadSession(
  sessionId: string,
  caller: SessionAuthContext,
): Promise<boolean> {
  if (readsEverySession(caller)) return true;
  const readers = await recordedReaders(sessionId);
  if (readers === undefined) return true;
  const key = invocationOwnerKey(caller);
  return readers.creators.includes(key) || (await readers.joined()).includes(key);
}

export async function admitSessionReaders(
  sessionId: string,
  auths: readonly ReaderAuth[],
): Promise<boolean> {
  const keys = readerKeys(auths.filter((auth) => auth == null || !readsEverySession(auth)));
  if (keys.length === 0) return true;
  const readers = await recordedReaders(sessionId);
  if (readers === undefined) return true;
  const absent = keys.filter((key) => !readers.creators.includes(key));
  if (absent.length === 0) return true;
  const joined = await readers.joined();
  const pending = absent.filter((key) => !joined.includes(key));
  if (pending.length === 0) return true;
  if (joined.length + pending.length > MAX_JOINED_SESSION_READERS) return false;
  await readers.join(pending);
  const admitted = await readers.joined();
  return pending.every((key) => admitted.includes(key));
}

function readerKeys(auths: readonly ReaderAuth[]): string[] {
  const keys = new Set<string>();
  for (const auth of auths) if (auth != null) keys.add(invocationOwnerKey(auth));
  return [...keys];
}

async function recordedReaders(sessionId: string): Promise<RecordedReaders | undefined> {
  const inProcess = readInProcessRun(sessionId);
  if (inProcess !== undefined) {
    const attribute = inProcess.attributes[SESSION_READERS_ATTRIBUTE];
    if (attribute === undefined) return undefined;
    const joined = inProcess.joinedReaders;
    return {
      creators: attribute.split(" "),
      joined: async () => joined.slice(0, MAX_JOINED_SESSION_READERS),
      join: async (keys) => void joined.push(...keys),
    };
  }
  let world: Awaited<ReturnType<typeof getWorld>>;
  try {
    world = await getWorld();
  } catch (error) {
    if (error instanceof Error && error.message.includes("@workflow/core createWorld()")) {
      return undefined;
    }
    throw error;
  }
  let run: Awaited<ReturnType<typeof world.runs.get>>;
  try {
    run = await world.runs.get(sessionId, { resolveData: "none" });
  } catch (error) {
    if (isMissingRun(error)) return undefined;
    throw error;
  }
  const attribute = run.attributes?.[SESSION_READERS_ATTRIBUTE];
  if (attribute === undefined) return undefined;
  const expired = run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now();
  return {
    creators: attribute.split(" "),
    joined: async () => (expired ? [] : await readJoinedReaders(sessionId)),
    join: async (keys) => await writeJoinedReaders(sessionId, keys),
  };
}

async function readJoinedReaders(sessionId: string): Promise<readonly string[]> {
  const stream = getRun(sessionId).getReadable<string>({
    namespace: SESSION_JOINED_READERS_NAMESPACE,
  });
  const count = Math.min((await stream.getTailIndex()) + 1, MAX_JOINED_SESSION_READERS);
  if (count <= 0) {
    await stream.cancel();
    return [];
  }
  const reader = stream.getReader();
  const keys: string[] = [];
  try {
    while (keys.length < count) {
      const { done, value } = await reader.read();
      if (done) break;
      keys.push(value);
    }
    return keys;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

async function writeJoinedReaders(sessionId: string, keys: readonly string[]): Promise<void> {
  const ops: Promise<unknown>[] = [];
  const writer = getRun(sessionId)
    .getWritable<string>({ namespace: SESSION_JOINED_READERS_NAMESPACE, ops })
    .getWriter();
  try {
    for (const key of keys) await writer.write(key);
  } finally {
    writer.releaseLock();
  }
  await Promise.all(ops);
}
