import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { SessionStateMap } from "#harness/types.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import {
  addTokenUsage,
  flatTokenUsage,
  isSafeModelId,
  usageSince,
  withUsageByModel,
} from "#shared/token-usage-math.js";
import type { AttributedUsage, TokenUsage } from "#shared/token-usage.js";

const REPORTED_SESSION_USAGE_STATE_KEY = SESSION_STATE_KEYS.reportedSessionUsage;

export const NO_USAGE: TokenUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
};

export function sessionUsage(session: { readonly state?: SessionStateMap }): TokenUsage {
  return storedProjection(session.state).view.usage.total;
}

export function turnUsage(view: SessionView, turnId: string): TokenUsage {
  let total = NO_USAGE;
  for (const run of Object.values(view.runs)) {
    if (run.usage === undefined) continue;
    const { owner } = run;
    const turn = "turnId" in owner ? owner.turnId : view.changes[owner.changeId]?.turnId;
    if (turn === turnId) total = addTokenUsage(total, run.usage);
  }
  return total;
}

export function takeSessionUsageDelta<T extends { readonly state?: SessionStateMap }>(
  session: T,
): { readonly delta: AttributedUsage; readonly session: T } {
  const { byModel, total } = storedProjection(session.state).view.usage;
  const attributed = withUsageByModel(total, byModel);
  const previous = reportedUsage(session.state);
  const delta = usageSince(attributed, previous);
  return {
    delta:
      previous.byModel === undefined && hasPositiveReportedUsage(previous)
        ? flatTokenUsage(delta)
        : delta,
    session: withReported(session, attributed),
  };
}

export function markUsageReported<T extends { readonly state?: SessionStateMap }>(
  session: T,
  usage: TokenUsage,
  modelId?: string,
): T {
  const attributed: AttributedUsage =
    modelId !== undefined && isSafeModelId(modelId)
      ? withUsageByModel(
          usage,
          Object.assign(Object.create(null) as Record<string, TokenUsage>, { [modelId]: usage }),
        )
      : usage;
  return withReported(session, addTokenUsage(reportedUsage(session.state), attributed));
}

export function withModelUsage(view: SessionView, usage: TokenUsage): SessionView {
  return { ...view, usage: { byKind: { model: usage }, total: usage } };
}

function hasPositiveReportedUsage(usage: TokenUsage): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.cacheReadTokens > 0 ||
    usage.cacheWriteTokens > 0 ||
    (usage.costUsd ?? 0) > 0 ||
    (usage.marketCostUsd ?? 0) > 0
  );
}

function reportedUsage(state: SessionStateMap | undefined): AttributedUsage {
  return (state?.[REPORTED_SESSION_USAGE_STATE_KEY] as AttributedUsage | undefined) ?? NO_USAGE;
}

function withReported<T extends { readonly state?: SessionStateMap }>(
  session: T,
  usage: AttributedUsage,
): T {
  return {
    ...session,
    state: {
      ...session.state,
      [REPORTED_SESSION_USAGE_STATE_KEY]: usage,
    },
  };
}
