import { HookNotFoundError } from "@workflow/errors";
import type { World } from "@workflow/world";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { getHookByToken, type Hook } from "#hosts/workflow/runtime/runtime.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { mapConcurrent } from "#shared/map-concurrent.js";
import { sessionInboxHookToken } from "#shared/session-inbox-address.js";

export type OwnerRun = Awaited<ReturnType<World["runs"]["get"]>>;

const RUNNABLE_OWNER_CACHE_LIMIT = 10_000;

const runnableOwnerRunIds = new Set<string>();
const directReplyOwnerRunIds = new Set<string>();

/** @internal */
export function forgetRunnableOwnerRun(runId: string): void {
  runnableOwnerRunIds.delete(runId);
  directReplyOwnerRunIds.delete(runId);
}

export function routesToOwnerDeployment(world: Pick<World, "capabilities">): boolean {
  return world.capabilities?.deploymentAffinity === true;
}

export function supportsOfferedTakeoverWorld(world: Pick<World, "capabilities">): boolean {
  const capabilities = world.capabilities;
  return (
    capabilities?.deploymentAffinity === true &&
    capabilities.atomicStartHook?.active === true &&
    capabilities.hookForceClaim === true &&
    capabilities.hookRetention?.active === true &&
    capabilities.resolvedHookResume === true
  );
}

export async function findSessionHookHolder(token: string): Promise<Hook | undefined> {
  try {
    return await getHookByToken(token);
  } catch (error) {
    if (HookNotFoundError.is(error)) return undefined;
    throw error;
  }
}

export async function holdsEveryAddress(
  source: {
    readonly runId: string;
    readonly hookTokens: readonly string[];
  },
  knownHeldPhysicalToken?: string,
): Promise<boolean> {
  if (
    knownHeldPhysicalToken !== undefined &&
    !source.hookTokens.some((token) => sessionInboxHookToken(token) === knownHeldPhysicalToken)
  ) {
    return false;
  }
  const tokensToCheck =
    knownHeldPhysicalToken === undefined
      ? source.hookTokens
      : source.hookTokens.filter(
          (token) => sessionInboxHookToken(token) !== knownHeldPhysicalToken,
        );
  if (tokensToCheck.length === 0) return true;
  const holders = await mapConcurrent(
    tokensToCheck,
    (token) => findSessionHookHolder(sessionInboxHookToken(token)),
    16,
  );
  return holders.every((holder) => holder?.runId === source.runId);
}

export function currentEveVersion(): string {
  return resolveInstalledPackageInfo().version;
}

function isRunnableOwnerRun(run: Pick<OwnerRun, "attributes">): boolean {
  return run.attributes[EVE_VERSION_ATTRIBUTE] === currentEveVersion();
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

export async function supportsDirectReplyOwner(
  world: Pick<World, "runs">,
  runId: string,
): Promise<boolean> {
  if (directReplyOwnerRunIds.has(runId)) return true;
  const run = await world.runs.get(runId, { resolveData: "none" });
  if (run.attributes[EVE_DIRECT_REPLY_ATTRIBUTE] !== "1") return false;
  if (directReplyOwnerRunIds.size >= RUNNABLE_OWNER_CACHE_LIMIT) directReplyOwnerRunIds.clear();
  directReplyOwnerRunIds.add(runId);
  return true;
}
