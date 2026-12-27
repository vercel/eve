import type { World } from "@workflow/world";
import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";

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

export function installedEveVersion(): string {
  return resolveInstalledPackageInfo().version;
}

function isRunnableOwnerRun(run: Pick<OwnerRun, "attributes">): boolean {
  return run.attributes[EVE_VERSION_ATTRIBUTE] === installedEveVersion();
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
