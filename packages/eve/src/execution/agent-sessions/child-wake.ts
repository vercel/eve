import type { ChildSettlePolicy } from "#execution/core/sessions-port.js";
import type { SessionAuth } from "#context/session-context.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { AgentSessionAddress, OpenedAgentSession } from "#execution/agent-sessions/start.js";
import { withdrawInteractions } from "#harness/session-machine/transitions.js";
import {
  detachedContinuations,
  foregroundContinuations,
  type SessionView,
} from "#harness/session-machine/view.js";
import type { HarnessSession, SessionStateMap } from "#harness/types.js";
import type { ContinuationWakePayload } from "#kernel/continuation.js";
import { SESSION_STATE_KEYS, sessionStateSlot } from "#kernel/session-state.js";
import type { RuntimeActionResult, RuntimeSubagentChildResult } from "#shared/action-types.js";
import type {
  AgentReasoningDefinition,
  ChildSandboxMode,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import type { TokenUsage } from "#shared/token-usage.js";
import { isPositiveTokenUsage } from "#shared/token-usage-math.js";

export const CHILD_RESULT_HOOK_PREFIX = "eve:child-result:v1:";

export const childResultHookToken = (callId: string): string =>
  `${CHILD_RESULT_HOOK_PREFIX}${callId}`;

export function childResultWakesFrom(
  results: readonly RuntimeActionResult[],
): ContinuationWakePayload[] {
  const wakes: ContinuationWakePayload[] = [];
  for (const result of results) {
    if (result.kind !== "subagent-result") continue;
    const payload: JsonObject = JSON.parse(JSON.stringify(result));
    wakes.push({
      hookToken: childResultHookToken(result.callId),
      payload,
    });
  }
  return wakes;
}

export function readChildResultPayload(
  payload: JsonValue | undefined,
): RuntimeSubagentChildResult | undefined {
  if (!isObject(payload) || payload.kind !== "subagent-result") return undefined;
  if (typeof payload.callId !== "string" || typeof payload.subagentName !== "string") {
    return undefined;
  }
  const raw: object = payload;
  return raw as RuntimeSubagentChildResult;
}

export interface WorkflowChildSessionRecord {
  readonly activeCallId?: string;
  readonly activeReplyId?: string;
  readonly address?: AgentSessionAddress;
  readonly auth?: SessionAuth;
  readonly cancelled?: true;
  readonly closed?: true;
  readonly context?: AgentSessionContext;
  readonly displayName?: string;
  readonly error?: string;
  readonly isRemote?: true;
  readonly key: string;
  readonly metadata?: JsonObject;
  readonly model?: string | RuntimeModelReference;
  readonly onSettle?: ChildSettlePolicy;
  readonly output?: JsonValue;
  readonly outputSchema?: JsonObject;
  readonly pendingResult?: JsonObject;
  readonly reasoning?: AgentReasoningDefinition;
  readonly remoteReplySeed?: string;
  readonly remoteReplyToken?: string;
  readonly resumable?: true;
  readonly sandbox?: ChildSandboxMode;
  readonly seq: number;
  readonly state: "cancelled" | "closed" | "completed" | "failed" | "idle" | "pending" | "working";
  readonly target: string;
  readonly toolName?: string;
}

export const WORKFLOW_CHILD_SESSIONS_SLOT = sessionStateSlot<
  Record<string, WorkflowChildSessionRecord>
>(SESSION_STATE_KEYS.childSessions);

export function readWorkflowChildSessionsState(
  state: SessionStateMap | undefined,
): Readonly<Record<string, WorkflowChildSessionRecord>> {
  return WORKFLOW_CHILD_SESSIONS_SLOT.read(state) ?? {};
}

export function openWorkflowChildSessions(
  state: SessionStateMap | undefined,
): readonly { readonly name: string; readonly session: OpenedAgentSession }[] {
  const out: { readonly name: string; readonly session: OpenedAgentSession }[] = [];
  for (const [name, rec] of Object.entries(readWorkflowChildSessionsState(state))) {
    if (rec.closed === true || rec.address === undefined || rec.context === undefined) continue;
    out.push({
      name,
      session: { address: rec.address, context: rec.context, key: rec.key },
    });
  }
  return out;
}

export interface ParsedWorkflowChildResult {
  readonly cancelled?: true;
  readonly error?: string;
  readonly kind: "cancelled" | "failed" | "settled";
  readonly output?: JsonValue;
  readonly state: "cancelled" | "completed" | "failed" | "idle";
  readonly usage?: TokenUsage;
}

function resultErrorMessage(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (isObject(value) && typeof value.message === "string" && value.message.length > 0) {
    return value.message;
  }
  return fallback;
}

export function parseWorkflowChildResult(
  rec: Pick<WorkflowChildSessionRecord, "resumable">,
  payload: JsonValue | undefined,
): ParsedWorkflowChildResult | undefined {
  const result = readChildResultPayload(payload);
  if (result === undefined) return undefined;
  const rawUsage = result.usage ?? result.outcome?.usageDelta;
  const usage = isPositiveTokenUsage(rawUsage) ? rawUsage : undefined;
  const outcomeResult = result.outcome?.result;
  if (outcomeResult?.kind === "cancelled") {
    return {
      cancelled: true,
      error: resultErrorMessage(result.output, "The agent invocation was cancelled."),
      kind: "cancelled",
      state: "cancelled",
      ...(usage !== undefined && { usage }),
    };
  }
  if (outcomeResult?.kind === "failed" || result.isError === true) {
    return {
      error: resultErrorMessage(
        outcomeResult?.kind === "failed" ? outcomeResult.error : result.output,
        "Subagent failed.",
      ),
      kind: "failed",
      state: "failed",
      ...(usage !== undefined && { usage }),
    };
  }
  return {
    kind: "settled",
    output: ((outcomeResult?.kind === "succeeded" ? outcomeResult.output : result.output) ??
      "") as JsonValue,
    state: rec.resumable === true ? "idle" : "completed",
    ...(usage !== undefined && { usage }),
  };
}

export interface DeliveredWorkflowChildReport {
  readonly callId: string;
  readonly childSessionId: string;
  readonly deliveryId: string;
  readonly name: string;
  readonly settled: ParsedWorkflowChildResult;
  readonly text: string;
}

function formatChildReportText(
  name: string,
  childSessionId: string,
  settled: ParsedWorkflowChildResult,
): string {
  const body =
    settled.kind === "settled"
      ? typeof settled.output === "string"
        ? settled.output
        : JSON.stringify(settled.output ?? "")
      : (settled.error ?? "Subagent failed.");
  const attrs = [
    `name=${JSON.stringify(name)}`,
    ...(childSessionId.length > 0 ? [`sessionId=${JSON.stringify(childSessionId)}`] : []),
    `status=${JSON.stringify(settled.kind)}`,
  ].join(" ");
  return `<subagent_report ${attrs}>\n${body}\n</subagent_report>`;
}

export function latchUnclaimedWorkflowChildWakes(
  session: HarnessSession,
  wakes: readonly ContinuationWakePayload[],
): {
  readonly changed: boolean;
  readonly deliveredReports: readonly DeliveredWorkflowChildReport[];
  readonly remainingWakes: readonly ContinuationWakePayload[];
  readonly session: HarnessSession;
} {
  if (wakes.length === 0) {
    return { changed: false, deliveredReports: [], remainingWakes: wakes, session };
  }
  const map = readWorkflowChildSessionsState(session.state);
  const tokenToName = new Map<string, string>();
  for (const [name, rec] of Object.entries(map)) {
    if (rec === undefined || rec.closed === true || rec.activeCallId === undefined) continue;
    tokenToName.set(childResultHookToken(rec.activeCallId), name);
  }
  if (tokenToName.size === 0) {
    return { changed: false, deliveredReports: [], remainingWakes: wakes, session };
  }
  const claimedTokens = new Set<string>();
  for (const entry of [
    ...foregroundContinuations(session.state),
    ...detachedContinuations(session.state),
  ]) {
    for (const token of entry.waiting?.hookTokens ?? []) claimedTokens.add(token);
  }

  const remainingWakes: ContinuationWakePayload[] = [];
  const deliveredReports: DeliveredWorkflowChildReport[] = [];
  let updatedMap: Record<string, WorkflowChildSessionRecord> | undefined;

  for (const wake of wakes) {
    const token = wake.hookToken;
    if (token === undefined || claimedTokens.has(token) || !tokenToName.has(token)) {
      remainingWakes.push(wake);
      continue;
    }
    const name = tokenToName.get(token)!;
    const rec = (updatedMap ?? map)[name];
    if (rec === undefined || !isObject(wake.payload)) {
      remainingWakes.push(wake);
      continue;
    }
    const parsedRaw = readChildResultPayload(wake.payload);
    if (
      parsedRaw !== undefined &&
      parsedRaw.replyId !== undefined &&
      rec.activeReplyId !== undefined &&
      parsedRaw.replyId !== rec.activeReplyId
    ) {
      continue;
    }
    const settled = parseWorkflowChildResult(rec, wake.payload);
    if (settled === undefined) {
      remainingWakes.push(wake);
      continue;
    }
    updatedMap ??= { ...map };
    if (rec.onSettle === "deliver") {
      const childSessionId = rec.address?.sessionId ?? "";
      updatedMap[name] = {
        ...rec,
        ...(settled.cancelled === true && { cancelled: true }),
        error: settled.error,
        output: settled.output,
        pendingResult: undefined,
        state: settled.state,
      };
      deliveredReports.push({
        callId: rec.activeCallId!,
        childSessionId,
        deliveryId: `child-settle:${rec.activeCallId!}:${rec.seq}`,
        name,
        settled,
        text: formatChildReportText(name, childSessionId, settled),
      });
    } else {
      updatedMap[name] = {
        ...rec,
        pendingResult: wake.payload,
      };
    }
  }

  if (updatedMap === undefined) {
    return { changed: false, deliveredReports, remainingWakes, session };
  }
  const nextState = WORKFLOW_CHILD_SESSIONS_SLOT.write(session.state, updatedMap);
  return {
    changed: true,
    deliveredReports,
    remainingWakes,
    session: { ...session, ...(nextState !== undefined && { state: nextState }) },
  };
}

export function withdrawChildSessionInteractions(
  view: SessionView,
  childSessionId: string | undefined,
  reason: "asker-ended" | "superseded-by-message" = "asker-ended",
) {
  if (childSessionId === undefined) return undefined;
  const ids = Object.values(view.projection.view.interactions)
    .filter((row) => row.status === "open" && row.origin?.sessionId === childSessionId)
    .map((row) => row.interactionId);
  return ids.length === 0 ? undefined : withdrawInteractions(view, ids, reason);
}
