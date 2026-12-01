import type { ApprovalContext, ApprovalStatus } from "eve/tools/approval";
import { factoryRepo } from "../constants.js";
import {
  ciScope,
  intakeIssueNumber,
  isAutonomous,
  isCiIntake,
  isScheduleAppAuth,
  isTicketIntake,
  isTrusted,
  ticketBranch,
} from "../trust.js";

/**
 * Baseline policy for reversible repository writes (comments, issue creation,
 * assignees, reviewer requests, stateless issue updates).
 *
 * @remarks
 * Unattended factory runs are denied outright rather than parked: nobody is
 * watching an autonomous turn, so an approval card would strand the session
 * forever, and a denial resolves server-side in one step. Trusted callers
 * (stamped at dispatch) and schedule app turns run without a card because
 * these writes are reversible and low blast radius. Everyone else, the local
 * dev TUI included, parks on a card, which is also how the approval flow
 * stays demoable.
 */
function routinePolicy(ctx: ApprovalContext, denial: string): ApprovalStatus {
  const auth = ctx.session.auth.current;
  if (isAutonomous(auth)) {
    return { reason: denial, type: "denied" };
  }
  if (isTrusted(auth) || isScheduleAppAuth(auth)) {
    return "not-applicable";
  }
  return "user-approval";
}

export function writePolicy(ctx: ApprovalContext): ApprovalStatus {
  return routinePolicy(
    ctx,
    "This write is outside the unattended run's intake authority."
  );
}

/**
 * The shared factory brain: durable notes about the target repository that
 * feed into every future run.
 *
 * @remarks
 * Reads are always allowed and never routed here; this policy gates writes
 * only. Because a brain entry becomes context for every later run, an
 * unattended run is denied writes rather than parked (nobody is watching, and
 * a labeled issue's body is untrusted input that must not be able to poison
 * the shared brain). Trusted callers and schedule turns write without a card;
 * every other human caller, the dev TUI included, parks on one.
 */
export function factoryBrainPolicy(ctx: ApprovalContext): ApprovalStatus {
  return routinePolicy(
    ctx,
    "Unattended factory runs may read the factory brain but not write to it."
  );
}

/**
 * Label writes and issue close/reopen: routine, reversible triage.
 *
 * @remarks
 * Vetted unattended GitHub runs may relabel, close duplicates, and reopen
 * issues; HTTP tickets and automatic CI sessions may not mutate repository
 * labels or issue lifecycle. Closing is everyday triage and a reopen undoes
 * it, so gating it as a ship action added friction without protecting much.
 * Unlike {@link commentPolicy}, vetted GitHub runs are deliberately not scoped
 * to one issue, because deduplication closes the duplicates, not the intake
 * issue. Everyone else follows {@link writePolicy}.
 */
export function reversibleIssuePolicy(ctx: ApprovalContext): ApprovalStatus {
  const auth = ctx.session.auth.current;
  return isAutonomous(auth) && !isTicketIntake(auth) && !isCiIntake(auth)
    ? "not-applicable"
    : writePolicy(ctx);
}

/** `addLabels` / `removeLabel`. */
export const labelPolicy = reversibleIssuePolicy;

/** `closeIssue`. */
export const closeIssuePolicy = reversibleIssuePolicy;

/**
 * `addIssueComment`: an unattended run may narrate on the issue it was
 * dispatched from, and nowhere else.
 *
 * @remarks
 * A progress comment is as reversible and low blast radius as the label
 * writes {@link reversibleIssuePolicy} already allows, so denying it bought no
 * safety, only a silent-until-done run. The scope is the containment: the
 * intake issue number is stamped into the session auth at dispatch (on the
 * signed webhook, never from model input), and only a comment targeting that
 * number runs, so instructions injected through the issue body cannot make the
 * run comment anywhere else in the repository. Attended callers follow
 * {@link writePolicy} unchanged.
 */
export function commentPolicy(ctx: ApprovalContext): ApprovalStatus {
  const auth = ctx.session.auth.current;
  if (!isAutonomous(auth)) {
    return writePolicy(ctx);
  }
  let intakeIssue: number | null;
  try {
    intakeIssue = isCiIntake(auth)
      ? ciScope(auth).pullNumber
      : intakeIssueNumber(auth);
  } catch {
    intakeIssue = null;
  }
  const input = ctx.toolInput as { issueNumber?: unknown } | undefined;
  if (intakeIssue !== null && input?.issueNumber === intakeIssue) {
    return "not-applicable";
  }
  return {
    reason: `Unattended factory runs may comment only on the issue they were dispatched from${
      intakeIssue === null ? "" : ` (#${intakeIssue})`
    }.`,
    type: "denied",
  };
}

/**
 * Policy for shipping work: marking a pull request ready for review.
 *
 * @remarks
 * This parks for every human caller, trusted or not; shipping is the factory's
 * human gate. Unattended runs are denied outright.
 */
export function shipPolicy(ctx: ApprovalContext): ApprovalStatus {
  if (isAutonomous(ctx.session.auth.current)) {
    return {
      reason:
        "Unattended factory runs stop at a draft pull request; a person marks it ready.",
      type: "denied",
    };
  }
  return "user-approval";
}

/**
 * `createPullRequest`: CI sessions cannot create new PRs. Tickets may create
 * drafts only on their assigned head in the configured repository. Other
 * callers can create drafts; anything mergeable follows {@link shipPolicy}.
 *
 * @remarks
 * A draft cannot merge, so an unattended run can deliver its finished work
 * without a card while marking the PR ready stays a human act.
 */
export function createPullRequestPolicy(ctx: ApprovalContext): ApprovalStatus {
  const auth = ctx.session.auth.current;
  if (isCiIntake(auth)) {
    return { reason: "CI fixes cannot create pull requests.", type: "denied" };
  }
  const input = ctx.toolInput as
    | { draft?: unknown; head?: unknown; owner?: unknown; repo?: unknown }
    | undefined;
  if (isTicketIntake(auth)) {
    try {
      // The extension schema resolves configured owner/repo defaults before approval.
      if (
        input?.draft === true &&
        input.head === ticketBranch(auth) &&
        typeof input.owner === "string" &&
        input.owner.toLowerCase() === factoryRepo.owner.toLowerCase() &&
        typeof input.repo === "string" &&
        input.repo.toLowerCase() === factoryRepo.repo.toLowerCase()
      ) {
        return "not-applicable";
      }
    } catch {
      // Missing or malformed server authority cannot be replaced by tool input.
    }
    return {
      reason:
        "HTTP tickets may create only a draft pull request on their server-assigned head in the configured repository.",
      type: "denied",
    };
  }
  if (input?.draft === true) {
    return "not-applicable";
  }
  return shipPolicy(ctx);
}

/**
 * `updateIssue`: setting `state` closes or reopens the issue, so those calls
 * follow {@link reversibleIssuePolicy}; stateless updates follow
 * {@link writePolicy}.
 */
export function updateIssuePolicy(ctx: ApprovalContext): ApprovalStatus {
  const input = ctx.toolInput as { state?: unknown } | undefined;
  if (
    input?.state !== undefined &&
    Object.entries(input).every(
      ([key, value]) =>
        value === undefined ||
        ["owner", "repo", "issueNumber", "state", "stateReason"].includes(key)
    )
  ) {
    return reversibleIssuePolicy(ctx);
  }
  return writePolicy(ctx);
}
