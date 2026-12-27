import { HookNotFoundError } from "@workflow/errors";
import { readInboxHandle, type InboxHook } from "#hosts/workflow/session-inbox/handle.js";
import type { AuthorizationCallbackPayload } from "#execution/session-inbox/inbox.js";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { isSessionInboxHookToken } from "#shared/session-inbox-address.js";
import {
  findRetiredOwnerRun,
  routesToOwnerDeployment,
  supportsDirectReplyOwner,
  type OwnerRun,
} from "#hosts/workflow/session-inbox/runnable-owner.js";
import {
  abortOrCancelPortal,
  canPrebootHandoffPortal,
  isPortalCapableWorld,
  isPortalEligiblePayload,
  prepareHandoffPortal,
  type HandoffPortalStartOptions,
  type PreparedHandoffPortal,
} from "#hosts/workflow/session-inbox/portal.js";
import { isOwnerDeploymentDeletedError } from "#execution/session-events/owner-deployment-deleted.js";
import {
  getHookByToken,
  getWorld,
  resumeHook,
  type Hook,
} from "#hosts/workflow/runtime/runtime.js";
import { resolveCurrentDeploymentId } from "#hosts/workflow/runtime/start-claim.js";
import { isObject } from "#shared/guards.js";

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

export async function resumeRunnableHook(
  token: string,
  payload: unknown,
  inbox?: string,
  remembered?: InboxHook,
  portalOptions?: HandoffPortalStartOptions,
): Promise<Awaited<ReturnType<typeof resumeHook>>> {
  const directReply = isDirectReplyPayload(payload);
  const checkPortal =
    isSessionInboxHookToken(token) && !directReply && isPortalEligiblePayload(payload);
  const world =
    inbox !== undefined || remembered !== undefined || checkPortal ? await getWorld() : undefined;
  let currentDeploymentId: string | undefined;
  if (
    world !== undefined &&
    routesToOwnerDeployment(world) &&
    world.capabilities !== undefined &&
    "resolvedHookResume" in world.capabilities &&
    world.capabilities.resolvedHookResume === true
  ) {
    const parsed =
      inbox !== undefined && inbox.length <= 8_192 ? readInboxHandle(inbox) : undefined;
    currentDeploymentId =
      parsed !== undefined || remembered !== undefined
        ? await resolveCurrentDeploymentId(world)
        : undefined;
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
    if (cached !== undefined) {
      let supported = !directReply;
      if (directReply) {
        try {
          supported = await supportsDirectReplyOwner(world, cached.runId);
        } catch {
          supported = false;
        }
      }
      if (supported) {
        try {
          return await resumeHook(cached, payload);
        } catch (error) {
          if (!HookNotFoundError.is(error)) throw error;
        }
      }
    }
  }
  if (isSessionInboxHookToken(token)) {
    if (directReply) {
      const holder = await findSessionHookHolder(token);
      if (holder === undefined) throw new HookNotFoundError(token);
      await assertRunnableSessionOwner(holder);
      await assertDirectReplyOwner(holder.runId);
    } else if (checkPortal && world !== undefined && isPortalCapableWorld(world)) {
      const deploymentId = currentDeploymentId ?? (await resolveCurrentDeploymentId(world));
      if (deploymentId !== undefined) {
        const holder = await findSessionHookHolder(token);
        if (holder === undefined) throw new HookNotFoundError(token);
        let preparedPortal: PreparedHandoffPortal | undefined;
        if (canPrebootHandoffPortal(world, holder, payload, deploymentId)) {
          const resolved = await portalOptions?.resolve?.();
          const retention =
            resolved !== undefined
              ? resolved.retention
              : portalOptions !== undefined && "retention" in portalOptions
                ? portalOptions.retention
                : 0;
          const workflowVm = resolved?.workflowVm ?? portalOptions?.workflowVm;
          preparedPortal = await prepareHandoffPortal({
            currentDeploymentId: deploymentId,
            holder,
            ...(retention !== undefined && { retention }),
            ...(portalOptions?.sessionId !== undefined && { sessionId: portalOptions.sessionId }),
            ...(workflowVm !== undefined && { workflowVm }),
            world,
          });
        }
        const payloadToSend =
          preparedPortal === undefined
            ? payload
            : { ...payload, handoffPortal: preparedPortal.portal };
        const resumePromise = resumeHook(holder, payloadToSend);
        if (preparedPortal === undefined) return await resumePromise;
        const [resumeOutcome] = await Promise.allSettled([resumePromise, preparedPortal.settled]);
        if (resumeOutcome.status === "rejected") {
          await abortOrCancelPortal(world, preparedPortal.portal.hook).catch(() => {});
          throw resumeOutcome.reason;
        }
        return resumeOutcome.value;
      }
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

export async function findSessionHookHolder(token: string): Promise<Hook | undefined> {
  try {
    return await getHookByToken(token);
  } catch (error) {
    if (HookNotFoundError.is(error)) return undefined;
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
