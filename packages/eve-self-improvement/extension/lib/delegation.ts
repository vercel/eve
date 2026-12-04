import { isScheduleAuth } from "eve/schedules";
import type { ToolContext } from "eve/tools";
import { owned, type Config } from "./config.js";
import { ensurePseudonymKey, pseudonym } from "./observe.js";
import { store, type Storage } from "./store.js";
import type { Experiment } from "./types.js";

/** Pseudonym of a verified principal, stored on the experiment instead of its raw identity. */
export function requesterKey(
  c: Config,
  auth: NonNullable<ToolContext["session"]["auth"]["current"]>,
): string {
  return pseudonym(c, `requester:${auth.authenticator}:${auth.principalId}`);
}
/**
 * Whether a delegated session acts for the cycle's starter: the app schedule, the configured
 * owner, or the person whose authorized request started the current cycle.
 */
export function authorizedPrincipal(
  c: Config,
  auth: ToolContext["session"]["auth"]["current"],
  experiment: Pick<Experiment, "requester"> | null | undefined,
): boolean {
  if (isScheduleAuth(auth) || owned(c, auth)) return true;
  return Boolean(auth && experiment?.requester && experiment.requester === requesterKey(c, auth));
}

export async function authorizeCoordinator(
  c: Config,
  ctx: Pick<ToolContext, "session">,
  db: Storage = store(c),
) {
  await ensurePseudonymKey(c);
  const active = await db.active();
  if (
    !ctx.session.parent ||
    !active?.experiment ||
    !authorizedPrincipal(c, ctx.session.auth.current, active.experiment) ||
    active.experiment.rootSession !== ctx.session.parent.rootSessionId ||
    active.experiment.rootSession !== ctx.session.parent.sessionId ||
    active.lease.until <= Date.now()
  )
    throw new Error("No active authorized self-improvement delegation");
  const experiment = await db.bindSession(active.lease, "coordinatorSession", ctx.session.id);
  return { lease: active.lease, experiment };
}

export async function authorizeAnalyst(
  c: Config,
  ctx: Pick<ToolContext, "session">,
  db: Storage = store(c),
) {
  await ensurePseudonymKey(c);
  const active = await db.active();
  if (
    !ctx.session.parent ||
    !active?.experiment ||
    !authorizedPrincipal(c, ctx.session.auth.current, active.experiment) ||
    active.experiment.rootSession !== ctx.session.parent.rootSessionId ||
    active.experiment.coordinatorSession !== ctx.session.parent.sessionId ||
    active.lease.until <= Date.now()
  )
    throw new Error("No authorized analyst delegation");
}
