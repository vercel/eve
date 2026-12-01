import type { SessionContext } from "eve/context";
import type { TurnSettled } from "eve/events";
import {
  finalizeScheduledReport,
  releaseScheduledReport,
} from "@db/services/scheduled-agent-jobs";
import { scheduledReportIdentity } from "@agent/lib/schedules/identity";

export function scheduledReportFromSession(session: SessionContext) {
  return scheduledReportIdentity(session.session.auth);
}

export async function finalizeScheduledReportDelivery(
  session: SessionContext,
  status: "delivered" | "suppressed" = "delivered"
) {
  const report = scheduledReportFromSession(session);
  if (!report) return;
  const finalized = await finalizeScheduledReport(
    report.runId,
    report.leaseToken,
    status
  );
  if (finalized) {
    console.info("[scheduled-run] report finalized", {
      runId: report.runId,
      sessionId: session.session.id,
      status,
    });
  }
}

async function releaseScheduledReportDelivery(
  session: SessionContext,
  errorMessage: string
) {
  const report = scheduledReportFromSession(session);
  if (!report) return;
  const released = await releaseScheduledReport(
    report.runId,
    report.leaseToken,
    errorMessage
  );
  console.warn("[scheduled-run] report turn failed", {
    released,
    runId: report.runId,
    sessionId: session.session.id,
  });
}

export const scheduledReportSettlementEvents = {
  async "session.ended"(_event: unknown, ctx: SessionContext) {
    await finalizeScheduledReportDelivery(ctx, "suppressed");
  },
  async "turn.settled"({ data }: TurnSettled, ctx: SessionContext) {
    if (data.outcome === "completed") {
      await finalizeScheduledReportDelivery(ctx, "suppressed");
    } else {
      await releaseScheduledReportDelivery(
        ctx,
        data.outcome === "cancelled"
          ? "Scheduled result reporting was cancelled."
          : (data.error?.message ?? "The scheduled report turn failed.")
      );
    }
  },
};
