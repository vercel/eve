import type { RunInput, SessionAuthContext } from "#channel/types.js";
import { readInProcessRun } from "#execution/hosts.js";
import { invocationOwnerKey } from "#internal/invocation/metadata.js";
import { isMissingRun } from "#internal/invocation/owned-run.js";
import { getRun, getWorld } from "#internal/workflow/runtime.js";
import { EVE_ATTRIBUTE_VALUE_MAX_BYTES } from "#runtime/attributes/normalize.js";

export const SESSION_MEMBERS_ATTRIBUTE = "$eve.session_members";
export const SESSION_GRANTS_NAMESPACE = "eve.session-grants";
export const MAX_SESSION_GRANTS = 64;

const MAX_GRANT_ENTRIES = MAX_SESSION_GRANTS * 4;
const NO_MEMBERS = "-";

export interface SessionMembers {
  includes(auth: SessionAuthContext): Promise<boolean>;
  hasRoomFor(auth: SessionAuthContext): Promise<boolean>;
  grant(auth: SessionAuthContext): Promise<boolean>;
}

interface GrantStore {
  read(): Promise<readonly string[]>;
  append(key: string): Promise<void>;
}

export function isSessionOperator(auth: SessionAuthContext): boolean {
  return (
    (auth.principalType === "local-dev" && auth.authenticator === "local-dev") ||
    (auth.principalType === "runtime" && auth.authenticator === "oidc")
  );
}

export function sessionMembersAttribute(
  input: Pick<RunInput, "audienceAuth" | "auth" | "initiatorAuth">,
): string {
  const keys = new Set<string>();
  for (const auth of [input.auth, input.audienceAuth, input.initiatorAuth]) {
    if (auth != null) keys.add(invocationOwnerKey(auth));
  }
  const value = keys.size === 0 ? NO_MEMBERS : [...keys].join(" ");
  assertFitsRunAttribute(value);
  return value;
}

export async function readSessionMembers(sessionId: string): Promise<SessionMembers | undefined> {
  const inProcess = readInProcessRun(sessionId);
  if (inProcess !== undefined) {
    const attribute = inProcess.attributes[SESSION_MEMBERS_ATTRIBUTE];
    if (attribute === undefined) return undefined;
    const grants = inProcess.sessionGrants;
    return sessionMembers(attribute, {
      read: async () => [...grants],
      append: async (key) => void grants.push(key),
    });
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
  const attribute = run.attributes?.[SESSION_MEMBERS_ATTRIBUTE];
  if (attribute === undefined) return undefined;
  const expired = run.expiredAt !== undefined && run.expiredAt.getTime() <= Date.now();
  return sessionMembers(attribute, {
    read: async () => (expired ? [] : await readGrants(sessionId)),
    append: async (key) => await appendGrant(sessionId, key),
  });
}

function sessionMembers(attribute: string, store: GrantStore): SessionMembers {
  const creators = attribute.split(" ");
  const granted = async () => [...new Set(await store.read())].slice(0, MAX_SESSION_GRANTS);
  return {
    async includes(auth) {
      const key = invocationOwnerKey(auth);
      return creators.includes(key) || (await granted()).includes(key);
    },
    async hasRoomFor(auth) {
      const key = invocationOwnerKey(auth);
      if (creators.includes(key)) return true;
      const keys = await granted();
      return keys.includes(key) || keys.length < MAX_SESSION_GRANTS;
    },
    async grant(auth) {
      const key = invocationOwnerKey(auth);
      if (creators.includes(key)) return true;
      const keys = await granted();
      if (keys.includes(key)) return true;
      if (keys.length >= MAX_SESSION_GRANTS) return false;
      await store.append(key);
      return (await granted()).includes(key);
    },
  };
}

function assertFitsRunAttribute(value: string): void {
  const bytes = new TextEncoder().encode(value).length;
  if (bytes > EVE_ATTRIBUTE_VALUE_MAX_BYTES) {
    throw new Error(
      `Session members attribute is ${bytes} bytes, over the ${EVE_ATTRIBUTE_VALUE_MAX_BYTES}-byte run attribute limit, so it would be truncated.`,
    );
  }
}

async function readGrants(sessionId: string): Promise<readonly string[]> {
  const stream = getRun(sessionId).getReadable<string>({ namespace: SESSION_GRANTS_NAMESPACE });
  const count = Math.min((await stream.getTailIndex()) + 1, MAX_GRANT_ENTRIES);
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

async function appendGrant(sessionId: string, key: string): Promise<void> {
  const ops: Promise<unknown>[] = [];
  const writer = getRun(sessionId)
    .getWritable<string>({ namespace: SESSION_GRANTS_NAMESPACE, ops })
    .getWriter();
  try {
    await writer.write(key);
  } finally {
    writer.releaseLock();
  }
  await Promise.all(ops);
}
