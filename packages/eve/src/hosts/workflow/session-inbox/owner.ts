import { HookNotFoundError } from "@workflow/errors";
import { readInboxHandle, type InboxHook } from "#hosts/workflow/session-inbox/handle.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { isSessionInboxHookToken } from "#shared/session-inbox-address.js";
import {
  findRetiredOwnerRun,
  findSessionHookHolder,
  holdsEveryAddress,
  routesToOwnerDeployment,
  supportsDirectReplyOwner,
  supportsOfferedTakeoverWorld,
  type OwnerRun,
} from "#hosts/workflow/session-inbox/runnable-owner.js";
import { isOwnerDeploymentDeletedError } from "#execution/session-events/owner-deployment-deleted.js";
import { getWorld, resumeHook, type Hook } from "#hosts/workflow/runtime/runtime.js";
import {
  isOfferTakeoverEligible,
  isOfferTakeoverPayload,
  tryOfferedTakeover,
} from "#hosts/workflow/session-inbox/offer-takeover.js";
import { isObject } from "#shared/guards.js";

export { findSessionHookHolder, holdsEveryAddress };

export const DIRECT_REPLY_UNSUPPORTED_MESSAGE =
  "This session predates Session.reply() and can't post a direct reply.";

export function isDirectReplyPayload(payload: unknown): boolean {
  return (
    isObject(payload) &&
    (payload.kind === "send" || payload.kind === "deliver") &&
    payload.reply === true
  );
}

export async function assertDirectReplyOwner(runId: string): Promise<void> {
  const world = await getWorld();
  if (!(await supportsDirectReplyOwner(world, runId))) {
    throw new Error(DIRECT_REPLY_UNSUPPORTED_MESSAGE);
  }
}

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

async function currentDeploymentIdOf(
  world: Awaited<ReturnType<typeof getWorld>>,
): Promise<string | undefined> {
  const hosted = process.env.VERCEL_DEPLOYMENT_ID?.trim();
  if (hosted !== undefined && hosted.length > 0 && hosted !== "latest") return hosted;
  try {
    const id = (await world.getDeploymentId?.())?.trim();
    if (id !== undefined && id.length > 0 && id !== "latest") return id;
  } catch {}
  return undefined;
}

export type ResumedSessionInboxHookOwner =
  | { readonly hook: Awaited<ReturnType<typeof resumeHook>>; readonly kind: "resumed" }
  | { readonly kind: "offered"; readonly ownerRunId: string; readonly sessionId: string };

async function tryResumeCachedHook(
  world: Awaited<ReturnType<typeof getWorld>>,
  token: string,
  payload: unknown,
  directReply: boolean,
  inbox: string | undefined,
  remembered: InboxHook | undefined,
  resolveDeploymentId: () => Promise<string | undefined>,
): Promise<Awaited<ReturnType<typeof resumeHook>> | undefined> {
  if (
    !routesToOwnerDeployment(world) ||
    world.capabilities === undefined ||
    !("resolvedHookResume" in world.capabilities) ||
    world.capabilities.resolvedHookResume !== true
  ) {
    return undefined;
  }
  const parsed = inbox !== undefined && inbox.length <= 8_192 ? readInboxHandle(inbox) : undefined;
  if (parsed === undefined && remembered === undefined) return undefined;
  const currentDeploymentId = await resolveDeploymentId();
  const isFreshForDeployment = (candidate: InboxHook | undefined): candidate is InboxHook =>
    candidate !== undefined &&
    candidate.token === token &&
    (currentDeploymentId === undefined ||
      candidate.resumeContext?.deploymentId === undefined ||
      candidate.resumeContext.deploymentId === currentDeploymentId);
  const cached = isFreshForDeployment(parsed)
    ? parsed
    : isFreshForDeployment(remembered)
      ? remembered
      : undefined;
  if (cached === undefined) return undefined;
  let supported = !directReply;
  if (directReply) {
    try {
      supported = await supportsDirectReplyOwner(world, cached.runId);
    } catch {
      supported = false;
    }
  }
  if (!supported) return undefined;
  try {
    return await resumeHook(cached, payload);
  } catch (error) {
    if (!HookNotFoundError.is(error)) throw error;
    return undefined;
  }
}

export async function resumeSessionInboxHook(
  token: string,
  payload: unknown,
  options?: {
    readonly inbox?: string;
    readonly knownSessionId?: string;
    readonly remembered?: InboxHook;
  },
): Promise<ResumedSessionInboxHookOwner> {
  const directReply = isDirectReplyPayload(payload);
  const inbox = options?.inbox;
  const remembered = options?.remembered;
  const hasCachedHint = inbox !== undefined || remembered !== undefined;
  const world = hasCachedHint || isSessionInboxHookToken(token) ? await getWorld() : undefined;
  let cachedDeploymentId: string | undefined;
  let deploymentIdResolved = false;
  const resolveDeploymentId = async (): Promise<string | undefined> => {
    if (!deploymentIdResolved && world !== undefined) {
      deploymentIdResolved = true;
      cachedDeploymentId = await currentDeploymentIdOf(world);
    }
    return cachedDeploymentId;
  };
  if (world !== undefined && hasCachedHint) {
    const cached = await tryResumeCachedHook(
      world,
      token,
      payload,
      directReply,
      inbox,
      remembered,
      resolveDeploymentId,
    );
    if (cached !== undefined) return { hook: cached, kind: "resumed" };
  }
  if (isSessionInboxHookToken(token)) {
    if (directReply) {
      const holder = await findSessionHookHolder(token);
      if (holder === undefined) throw new HookNotFoundError(token);
      await assertRunnableSessionOwner(holder);
      await assertDirectReplyOwner(holder.runId);
    } else if (world !== undefined && !routesToOwnerDeployment(world)) {
      const holder = await findSessionHookHolder(token);
      if (holder !== undefined) await assertRunnableOwner(world, holder);
    } else if (
      world !== undefined &&
      supportsOfferedTakeoverWorld(world) &&
      isOfferTakeoverPayload(payload)
    ) {
      const deploymentId = await resolveDeploymentId();
      if (deploymentId !== undefined && payload.delivery?.acceptedDeploymentId === deploymentId) {
        const holder = await findSessionHookHolder(token);
        if (holder === undefined) throw new HookNotFoundError(token);
        if (isOfferTakeoverEligible(world, holder, payload, deploymentId)) {
          const offered = await tryOfferedTakeover({
            command: payload,
            currentDeploymentId: deploymentId,
            holder,
            knownSessionId: options?.knownSessionId,
            world,
          });
          if (offered?.kind === "offered") return offered;
          if (offered?.kind === "conflict") {
            return { hook: await resumeHook(token, payload), kind: "resumed" };
          }
        }
        try {
          return { hook: await resumeHook(holder, payload), kind: "resumed" };
        } catch (error) {
          if (!HookNotFoundError.is(error)) throw error;
          return { hook: await resumeHook(token, payload), kind: "resumed" };
        }
      }
    }
  }
  return { hook: await resumeHook(token, payload), kind: "resumed" };
}

export async function resumeRunnableHook(
  token: string,
  payload: unknown,
  inbox?: string,
  remembered?: InboxHook,
): Promise<Awaited<ReturnType<typeof resumeHook>>> {
  const directReply = isDirectReplyPayload(payload);
  const world = inbox !== undefined || remembered !== undefined ? await getWorld() : undefined;
  if (world !== undefined) {
    const cached = await tryResumeCachedHook(
      world,
      token,
      payload,
      directReply,
      inbox,
      remembered,
      () => currentDeploymentIdOf(world),
    );
    if (cached !== undefined) return cached;
  }
  if (isSessionInboxHookToken(token)) {
    if (directReply) {
      const holder = await findSessionHookHolder(token);
      if (holder === undefined) throw new HookNotFoundError(token);
      await assertRunnableSessionOwner(holder);
      await assertDirectReplyOwner(holder.runId);
    } else {
      await assertRunnableSessionInbox(token);
    }
  }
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
  if (holder !== undefined) await assertRunnableOwner(world, holder);
}

export async function assertRunnableSessionOwner(runIdOrHook: Hook | string): Promise<void> {
  const world = await getWorld();
  if (routesToOwnerDeployment(world)) return;
  await assertRunnableOwner(world, runIdOrHook);
}

export async function strandedIfDeploymentDeleted(
  error: unknown,
  runIdOrHook: Hook | string,
): Promise<unknown> {
  if (!isOwnerDeploymentDeletedError(error)) return error;
  const runId = typeof runIdOrHook === "string" ? runIdOrHook : runIdOrHook.runId;
  const hook = typeof runIdOrHook === "string" ? undefined : runIdOrHook;
  try {
    const world = await getWorld();
    const ownerRun = await world.runs.get(runId, { resolveData: "none" });
    return new StrandedSessionOwnerError(ownerRun, hook);
  } catch {
    return error;
  }
}

async function assertRunnableOwner(
  world: Awaited<ReturnType<typeof getWorld>>,
  runIdOrHook: Hook | string,
): Promise<void> {
  const runId = typeof runIdOrHook === "string" ? runIdOrHook : runIdOrHook.runId;
  const hook = typeof runIdOrHook === "string" ? undefined : runIdOrHook;
  const ownerRun = await findRetiredOwnerRun(world, runId);
  if (ownerRun !== undefined) throw new StrandedSessionOwnerError(ownerRun, hook);
}
