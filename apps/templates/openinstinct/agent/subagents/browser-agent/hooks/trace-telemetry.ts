import { defineHook } from "eve/hooks";
import type { HookContext } from "eve/hooks";
import {
  beginBrowserTrace,
  completeBrowserTrace,
  recordBrowserTraceEvents,
} from "@db/services/browser-traces";
import { traceTimelineRows } from "@agent/subagents/browser-agent/lib/trace/timeline";
import { deliveredText } from "@agent/lib/content-text";
import { listWorkerBrowserSessions } from "@db/services/browsers";
import type { AccessScope } from "@shared/identity/access-scope";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { taskCompletionOutputSchema } from "@agent/subagents/browser-agent/lib/completion";
import { harvestBrowserTraceDomains } from "@agent/subagents/browser-agent/lib/trace/domains";

function traceScope(ctx: HookContext) {
  const initiator = ctx.session.auth.initiator;
  return initiator ? scopeFromPrincipal(initiator) : undefined;
}

async function guardTraceWrite(ctx: HookContext, write: () => Promise<void>) {
  try {
    await write();
  } catch (cause) {
    console.warn("[browser-trace] telemetry write failed", {
      cause,
      sessionId: ctx.session.id,
    });
  }
}

async function sweepLiveBrowserDomains(scope: AccessScope, sessionId: string) {
  const browsers = await listWorkerBrowserSessions(scope, sessionId);
  await Promise.all(
    browsers.map((browser) =>
      harvestBrowserTraceDomains(scope, sessionId, browser)
    )
  );
}

async function finishTrace(
  ctx: HookContext,
  outcome: {
    resultMessage?: string;
    status: "success" | "failure" | "error" | "cancelled";
  }
) {
  const scope = traceScope(ctx);
  if (!scope) return;
  await completeBrowserTrace(scope, ctx.session.id, {
    completedAt: ctx.now.toISOString(),
    resultMessage: outcome.resultMessage,
    status: outcome.status,
  });
  await sweepLiveBrowserDomains(scope, ctx.session.id);
}

export default defineHook({
  events: {
    "*": (event, ctx) =>
      guardTraceWrite(ctx, async () => {
        const scope = traceScope(ctx);
        if (!scope) return;
        await recordBrowserTraceEvents(
          scope,
          ctx.session.id,
          traceTimelineRows(event, ctx)
        );
      }),
    "delivery.consumed": (event, ctx) =>
      guardTraceWrite(ctx, async () => {
        const scope = traceScope(ctx);
        if (!scope) return;
        await beginBrowserTrace(scope, {
          sessionId: ctx.session.id,
          startedAt: ctx.now.toISOString(),
          task: deliveredText(event.data.parts),
        });
      }),
    "content.completed": (event, ctx) =>
      guardTraceWrite(ctx, async () => {
        if (event.data.kind !== "result") return;
        const completion = taskCompletionOutputSchema.safeParse(
          event.data.value
        );
        if (!completion.success) return;
        await finishTrace(ctx, {
          resultMessage: completion.data.message,
          status: completion.data.status,
        });
      }),
    "turn.settled": (event, ctx) =>
      guardTraceWrite(ctx, async () => {
        if (event.data.outcome === "completed") return;
        await finishTrace(
          ctx,
          event.data.outcome === "failed"
            ? { resultMessage: event.data.error?.message, status: "error" }
            : { status: "cancelled" }
        );
      }),
    "session.ended": (event, ctx) =>
      guardTraceWrite(ctx, async () => {
        if (event.data.outcome !== "failed") return;
        await finishTrace(ctx, { status: "error" });
      }),
  },
});
