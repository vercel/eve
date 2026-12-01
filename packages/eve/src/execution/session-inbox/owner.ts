import { createHmac, timingSafeEqual } from "node:crypto";
import { HookNotFoundError } from "#compiled/@workflow/errors/index.js";
import { HookSchema, type World } from "#compiled/@workflow/world/index.js";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import {
  isSessionInboxHookToken,
  SESSION_INBOX_SESSION_ID_METADATA_KEY,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { DevelopmentRunUnavailableError } from "#internal/workflow/development-run-unavailable-error.js";
import { isOwnerDeploymentDeletedError } from "#internal/workflow/owner-deployment-deleted.js";
import {
  cancelRun,
  getHookByToken,
  getWorld,
  resumeHook,
  type Hook,
} from "#internal/workflow/runtime.js";
import { isObject } from "#shared/guards.js";
import { isRunInactive } from "#shared/run-errors.js";

type SessionOwnerWorld = Awaited<ReturnType<typeof getWorld>>;

export type OwnerRun = Awaited<ReturnType<World["runs"]["get"]>>;

export type InboxHook = Omit<Hook, "metadata">;

export class StrandedSessionOwnerError extends Error {
  readonly hook: Hook | undefined;
  readonly ownerRun: OwnerRun;

  constructor(ownerRun: OwnerRun, hook?: Hook) {
    super(`Session owner run "${ownerRun.runId}" is stranded.`);
    this.name = "StrandedSessionOwnerError";
    this.hook = hook;
    this.ownerRun = ownerRun;
  }

  get ownerRunId(): string {
    return this.ownerRun.runId;
  }

  get eveVersion(): string | undefined {
    return this.ownerRun.attributes[EVE_VERSION_ATTRIBUTE];
  }
}

export function requireSessionId(metadata: unknown): string {
  const value = isObject(metadata) ? metadata[SESSION_INBOX_SESSION_ID_METADATA_KEY] : undefined;
  if (typeof value !== "string" || value.length === 0)
    throw new Error("Session hook metadata is missing its session ID.");
  return value;
}

const RUNNABLE_OWNER_CACHE_LIMIT = 10_000;
const runnableOwnerRunIds = new Set<string>();

/** @internal */
export function forgetRunnableOwnerRun(runId: string): void {
  runnableOwnerRunIds.delete(runId);
}
export function routesToOwnerDeployment(world: Pick<World, "capabilities">): boolean {
  return world.capabilities?.deploymentAffinity === true;
}

function isRunnableOwnerRun(run: Pick<OwnerRun, "attributes">): boolean {
  return run.attributes[EVE_VERSION_ATTRIBUTE] === resolveInstalledPackageInfo().version;
}

export async function findRetiredOwnerRun(
  world: Pick<World, "runs">,
  runId: string,
): Promise<OwnerRun | undefined> {
  if (runnableOwnerRunIds.has(runId)) return undefined;
  const run = await world.runs.get(runId, { resolveData: "none" });
  if (!isRunnableOwnerRun(run)) return run;
  if (runnableOwnerRunIds.size >= RUNNABLE_OWNER_CACHE_LIMIT) runnableOwnerRunIds.clear();
  runnableOwnerRunIds.add(runId);
  return undefined;
}

export async function cancelInactiveRun(
  world: SessionOwnerWorld,
  runId: string,
  cancelReason: string,
): Promise<void> {
  try {
    await cancelRun(world, runId, { cancelReason });
  } catch (error) {
    if (!isRunInactive(error)) throw error;
  }
}

export async function resumeRunnableHook(
  token: string,
  payload: unknown,
  inbox?: string,
  remembered?: InboxHook,
): Promise<Awaited<ReturnType<typeof resumeHook>>> {
  const world = inbox !== undefined || remembered !== undefined ? await getWorld() : undefined;
  if (
    world !== undefined &&
    routesToOwnerDeployment(world) &&
    world.capabilities !== undefined &&
    "resolvedHookResume" in world.capabilities &&
    world.capabilities.resolvedHookResume === true
  ) {
    const parsed =
      inbox !== undefined && inbox.length <= MAX_HANDLE_LENGTH ? readInboxHandle(inbox) : undefined;
    const cached =
      parsed?.token === token ? parsed : remembered?.token === token ? remembered : undefined;
    if (cached !== undefined) {
      try {
        return await resumeHook(cached, payload);
      } catch (error) {
        if (!HookNotFoundError.is(error)) throw error;
      }
    }
  }
  if (isSessionInboxHookToken(token)) await assertRunnableSessionInbox(token);
  return await resumeHook(token, payload);
}

export async function resumeSignInCallback(
  token: string,
  payload: AuthorizationCallbackPayload,
): Promise<void> {
  try {
    await resumeRunnableHook(token, payload);
  } catch (error) {
    if (!HookNotFoundError.is(error)) throw error;
  }
}

export async function assertRunnableSessionInbox(token: string): Promise<void> {
  const world = await getWorld();
  if (routesToOwnerDeployment(world)) return;
  const holder = await findSessionHookHolder(token);
  if (holder !== undefined) await assertRunnableOwner(world, holder.runId, holder.hook);
}

export async function assertRunnableSessionOwner(holder: {
  readonly runId: string;
  readonly hook?: Hook;
}): Promise<void> {
  const world = await getWorld();
  if (routesToOwnerDeployment(world)) return;
  await assertRunnableOwner(world, holder.runId, holder.hook);
}

export async function findSessionHookHolder(
  token: string,
): Promise<{ readonly runId: string; readonly hook?: Hook } | undefined> {
  try {
    const hook = await getHookByToken(token);
    return { hook, runId: hook.runId };
  } catch (error) {
    if (HookNotFoundError.is(error)) return undefined;
    if (DevelopmentRunUnavailableError.is(error)) return { runId: error.runId };
    throw error;
  }
}

export async function lookupSessionOwnerHook(token: string): Promise<Hook> {
  try {
    return await getHookByToken(token);
  } catch (error) {
    if (!DevelopmentRunUnavailableError.is(error)) throw error;
    await assertRunnableOwner(await getWorld(), error.runId);
    throw error;
  }
}

export async function strandedIfDeploymentDeleted(
  error: unknown,
  runIdOrHook: Hook | string,
): Promise<unknown> {
  if (!isOwnerDeploymentDeletedError(error)) return error;
  const runId = typeof runIdOrHook === "string" ? runIdOrHook : runIdOrHook.runId;
  const hook = typeof runIdOrHook === "string" ? undefined : runIdOrHook;
  try {
    const ownerRun = await (await getWorld()).runs.get(runId, { resolveData: "none" });
    return new StrandedSessionOwnerError(ownerRun, hook);
  } catch {
    return error;
  }
}

async function assertRunnableOwner(
  world: SessionOwnerWorld,
  runId: string,
  hook?: Hook,
): Promise<void> {
  const ownerRun = await findRetiredOwnerRun(world, runId);
  if (ownerRun !== undefined) throw new StrandedSessionOwnerError(ownerRun, hook);
}

const SESSION_HOOK_HANDOVER_TIMEOUT_MS = 30_000;

export async function waitForSessionHooksRelease(
  logicalTokens: Iterable<string>,
  session: { readonly ownerRunId: string; readonly sessionId: string },
): Promise<void> {
  await Promise.all(
    [...new Set(logicalTokens)].map((token) =>
      waitForHookRelease(sessionInboxHookToken(token), session),
    ),
  );
}

async function waitForHookRelease(
  token: string,
  session: { readonly ownerRunId: string; readonly sessionId: string },
): Promise<void> {
  const deadline = Date.now() + SESSION_HOOK_HANDOVER_TIMEOUT_MS;
  while (await servesSession(token, session)) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for session "${session.sessionId}" to release inbox "${token}".`,
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

async function servesSession(
  token: string,
  session: { readonly ownerRunId: string; readonly sessionId: string },
): Promise<boolean> {
  const holder = await findSessionHookHolder(token);
  if (holder === undefined) return false;
  try {
    if (holder.hook !== undefined)
      return requireSessionId(await holder.hook.metadata) === session.sessionId;
  } catch {}
  return holder.runId === session.ownerRunId;
}

const DOMAIN = "eve:inbox:v1:";
const MAX_HANDLE_LENGTH = 8_192;

const InboxHookSchema = HookSchema.omit({ metadata: true, resumeCapabilities: true });

function parseInboxHook(value: unknown): InboxHook | undefined {
  const result = InboxHookSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

function signingKey(): string | undefined {
  const key = process.env.EVE_INBOX_HANDLE_SECRET;
  return key !== undefined && key.length >= 32 ? key : undefined;
}

function signature(body: string, key: string): Buffer {
  return createHmac("sha256", key).update(DOMAIN).update(body).digest();
}

export function issueInboxHandle(hook: unknown): string | undefined {
  const key = signingKey();
  if (key === undefined) return undefined;
  const parsed = parseInboxHook(hook);
  if (parsed?.resumeContext?.encryptionPublicKey === undefined) return undefined;
  const descriptor = {
    ...parsed,
    resumeContext: { ...parsed.resumeContext, traceCarrier: undefined },
  };
  const body = Buffer.from(JSON.stringify(descriptor)).toString("base64url");
  const handle = `v1.${body}.${signature(body, key).toString("base64url")}`;
  return handle.length <= MAX_HANDLE_LENGTH ? handle : undefined;
}

export function readInboxHandle(handle: string): InboxHook | undefined {
  const key = signingKey();
  if (key === undefined || handle.length > MAX_HANDLE_LENGTH) return undefined;
  const [version, body, mac, extra] = handle.split(".");
  if (version !== "v1" || body === undefined || mac === undefined || extra !== undefined)
    return undefined;
  const expected = signature(body, key);
  const received = Buffer.from(mac, "base64url");
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return undefined;
  try {
    return parseInboxHook(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  } catch {
    return undefined;
  }
}

export interface RememberedInboxOwner {
  readonly hook: InboxHook;
  readonly sessionId: string;
}

const rememberedOwners = new Map<string, RememberedInboxOwner>();
const REMEMBERED_OWNERS_LIMIT = 10_000;

export function rememberInboxOwner(hook: unknown, sessionId: string): void {
  const parsed = parseInboxHook(hook);
  if (parsed?.resumeContext?.encryptionPublicKey === undefined) return;
  rememberedOwners.delete(parsed.token);
  if (rememberedOwners.size >= REMEMBERED_OWNERS_LIMIT) {
    const oldest = rememberedOwners.keys().next();
    if (oldest.done !== true) rememberedOwners.delete(oldest.value);
  }
  rememberedOwners.set(parsed.token, { hook: parsed, sessionId });
}

export function recallInboxOwner(token: string): RememberedInboxOwner | undefined {
  return rememberedOwners.get(token);
}

export function forgetInboxOwner(token: string): void {
  rememberedOwners.delete(token);
}
