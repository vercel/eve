import { isScheduleAuth } from "eve/schedules";
import type { ToolContext } from "eve/tools";
import { owned, steeredByOthers, type Config } from "./config.js";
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
 * owner, or the person whose authorized request started the current cycle. Never while other
 * people's messages steer the session, since it would act on their requests.
 */
export function authorizedPrincipal(
  c: Config,
  auth: Pick<ToolContext["session"]["auth"], "current" | "steeredBy">,
  experiment: Pick<Experiment, "requester"> | null | undefined,
): boolean {
  const caller = auth.current;
  if (steeredByOthers(auth)) return false;
  if (isScheduleAuth(caller) || owned(c, caller)) return true;
  return Boolean(
    caller && experiment?.requester && experiment.requester === requesterKey(c, caller),
  );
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
    !authorizedPrincipal(c, ctx.session.auth, active.experiment) ||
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
    !authorizedPrincipal(c, ctx.session.auth, active.experiment) ||
    active.experiment.rootSession !== ctx.session.parent.rootSessionId ||
    active.experiment.coordinatorSession !== ctx.session.parent.sessionId ||
    active.lease.until <= Date.now()
  )
    throw new Error("No authorized analyst delegation");
}
