import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import { storedProjection } from "#harness/session-machine/view.js";
import type { SessionStateMap } from "#harness/types.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import {
  addTokenUsage,
  addUsageByModel,
  isSafeModelId,
  usageByModelSince,
  usageSince,
} from "#shared/token-usage-math.js";
import type { TokenUsage, UsageByModel } from "#shared/token-usage.js";

const REPORTED_SESSION_USAGE_STATE_KEY = SESSION_STATE_KEYS.reportedSessionUsage;
const REPORTED_SESSION_USAGE_BY_MODEL_STATE_KEY = SESSION_STATE_KEYS.reportedSessionUsageByModel;

export const NO_USAGE: TokenUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  inputTokens: 0,
  outputTokens: 0,
};

export function sessionUsage(session: { readonly state?: SessionStateMap }): TokenUsage {
  return storedProjection(session.state).view.usage.total;
}

export function sessionUsageByModel(session: {
  readonly state?: SessionStateMap;
}): UsageByModel | undefined {
  return storedProjection(session.state).view.usage.byModel;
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
): { readonly delta: TokenUsage; readonly deltaByModel?: UsageByModel; readonly session: T } {
  const total = sessionUsage(session);
  const byModel = sessionUsageByModel(session);
  const deltaByModel = usageByModelSince(byModel, reportedUsageByModel(session.state));
  return {
    delta: usageSince(total, reportedUsage(session.state)),
    ...(deltaByModel !== undefined && { deltaByModel }),
    session: withReported(session, total, byModel),
  };
}

export function markUsageReported<T extends { readonly state?: SessionStateMap }>(
  session: T,
  usage: TokenUsage,
  modelId?: string,
): T {
  const reportedByModel =
    modelId !== undefined && isSafeModelId(modelId)
      ? addUsageByModel(
          reportedUsageByModel(session.state),
          Object.assign(Object.create(null) as Record<string, TokenUsage>, { [modelId]: usage }),
        )
      : reportedUsageByModel(session.state);
  return withReported(session, addTokenUsage(reportedUsage(session.state), usage), reportedByModel);
}

export function withModelUsage(view: SessionView, usage: TokenUsage): SessionView {
  return { ...view, usage: { byKind: { model: usage }, total: usage } };
}

function reportedUsage(state: SessionStateMap | undefined): TokenUsage {
  return (state?.[REPORTED_SESSION_USAGE_STATE_KEY] as TokenUsage | undefined) ?? NO_USAGE;
}

function reportedUsageByModel(state: SessionStateMap | undefined): UsageByModel | undefined {
  return state?.[REPORTED_SESSION_USAGE_BY_MODEL_STATE_KEY] as UsageByModel | undefined;
}

function withReported<T extends { readonly state?: SessionStateMap }>(
  session: T,
  usage: TokenUsage,
  byModel?: UsageByModel,
): T {
  return {
    ...session,
    state: {
      ...session.state,
      [REPORTED_SESSION_USAGE_STATE_KEY]: usage,
      ...(byModel !== undefined && { [REPORTED_SESSION_USAGE_BY_MODEL_STATE_KEY]: byModel }),
    },
  };
}
