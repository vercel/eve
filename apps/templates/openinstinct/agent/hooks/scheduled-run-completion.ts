import { openInteractions, reply } from "eve/events";
import { defineHook, type HookContext } from "eve/hooks";
import { contentText } from "@agent/lib/content-text";
import { scheduledRunIdentity } from "@agent/lib/schedules/identity";
import { scheduledRunOutcomeSchema } from "@shared/schedules/outcome";
import {
  completeScheduledAgentRun,
  markScheduledAgentRunStarted,
  releaseScheduledAgentRun,
  waitForScheduledAgentRunInput,
} from "@db/services/scheduled-agent-jobs";

const workerRuntimeLimitMs = 6 * 60 * 60_000;

export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      const identity = scheduledRunIdentity(ctx.session.auth);
      if (!identity) return;
      const started = await markScheduledAgentRunStarted(
        identity.runId,
        identity.leaseToken,
        ctx.session.id,
        workerRuntimeLimitMs,
        ctx.now
      );
      if (!started) {
        console.warn("[scheduled-run] worker started with a stale lease", {
          runId: identity.runId,
          sessionId: ctx.session.id,
        });
        return;
      }
      console.info("[scheduled-run] worker turn started", {
        runId: identity.runId,
        sessionId: ctx.session.id,
      });
    },
    async "turn.paused"(_event, ctx) {
      const identity = scheduledRunIdentity(ctx.session.auth);
      if (!identity) return;
      // Sign-ins complete through their own callback and take no text answer.
      const requests = openInteractions(ctx.view).filter(
        ({ request }) => request.kind !== "sign-in"
      );
      if (requests.length === 0) return;
      const waiting = await waitForScheduledAgentRunInput(
        identity.runId,
        identity.leaseToken,
        requests,
        ctx.now
      );
      if (waiting?.reportStatus !== "pending") {
        console.warn("[scheduled-run] input request missed its active lease", {
          runId: identity.runId,
          sessionId: ctx.session.id,
        });
        return;
      }
      console.info("[scheduled-run] worker waiting for input", {
        requestCount: requests.length,
        runId: waiting.id,
        sessionId: ctx.session.id,
      });
      console.info("[scheduled-run] input report queued", {
        runId: waiting.id,
        sessionId: ctx.session.id,
      });
    },
    async "turn.settled"(event, ctx) {
      const identity = scheduledRunIdentity(ctx.session.auth);
      if (!identity) return;
      if (event.data.outcome !== "completed") {
        await releaseWorker(
          ctx,
          identity,
          event.data.outcome === "cancelled"
            ? "Scheduled worker was cancelled."
            : (event.data.error?.message ??
                "The scheduled worker turn failed."),
          `worker turn ${event.data.outcome}`
        );
        return;
      }
      const replyParts = reply(ctx.view, event.data.turnId).filter(
        (part) => part.kind === "text"
      );
      if (replyParts.some((part) => part.interrupted)) {
        await releaseWorker(
          ctx,
          identity,
          "Scheduled worker stopped before finishing its reply.",
          "worker stopped without a final result"
        );
        return;
      }
      const message = contentText(replyParts).trim().slice(0, 4_000);
      const outcome = scheduledRunOutcomeSchema.parse(
        message
          ? {
              kind: "result",
              summary: message,
              urgency: "normal",
            }
          : {
              kind: "nothing_to_report",
              reason: "The scheduled task produced no useful update.",
            }
      );
      const completed = await completeScheduledAgentRun(
        identity.runId,
        identity.leaseToken,
        outcome,
        ctx.now
      );
      if (!completed) {
        console.warn("[scheduled-run] worker completion missed its lease", {
          runId: identity.runId,
          sessionId: ctx.session.id,
        });
        return;
      }
      console.info("[scheduled-run] worker completed", {
        outcomeKind: outcome.kind,
        reportStatus: completed.run.reportStatus,
        runId: completed.run.id,
        sessionId: ctx.session.id,
      });
      if (completed.run.reportStatus === "pending") {
        console.info("[scheduled-run] completion report queued", {
          runId: completed.run.id,
          sessionId: ctx.session.id,
        });
      }
    },
    async "session.ended"(event, ctx) {
      if (event.data.outcome !== "failed") return;
      const identity = scheduledRunIdentity(ctx.session.auth);
      if (!identity) return;
      await releaseWorker(
        ctx,
        identity,
        event.data.error?.message ?? "The scheduled worker session failed.",
        "worker session failed"
      );
    },
  },
});

async function releaseWorker(
  ctx: HookContext,
  identity: NonNullable<ReturnType<typeof scheduledRunIdentity>>,
  errorMessage: string,
  logMessage: string
) {
  const status = await releaseScheduledAgentRun(
    identity.runId,
    identity.leaseToken,
    errorMessage,
    ctx.now
  );
  const log = { runId: identity.runId, sessionId: ctx.session.id };
  console.warn(`[scheduled-run] ${logMessage}`, { nextStatus: status, ...log });
  if (status === "dead_letter") {
    console.info("[scheduled-run] dead-letter report queued", log);
  }
}
