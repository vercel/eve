import type { SessionAuth } from "#context/session-context.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { AgentSessionAddress, OpenedAgentSession } from "#execution/agent-sessions/start.js";
import { withdrawInteractions } from "#harness/session-machine/transitions.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { SessionStateMap } from "#harness/types.js";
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
