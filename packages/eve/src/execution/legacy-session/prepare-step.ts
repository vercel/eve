import type { DeliverHookPayload, SessionCapabilities } from "#channel/types.js";
import { hydrateWorkflowArguments } from "#compiled/@workflow/core/serialization.js";
import { DEFAULT_SESSION_TIMEOUT_MS } from "#execution/session/timeout.js";
import { SESSION_INBOX_CONTEXT_KEY } from "#execution/session-inbox/address.js";
import { getWorld, resolveRunEncryptionKey } from "#internal/workflow/runtime.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import { importConversation, readLegacySnapshot } from "./snapshot.js";

export interface LegacyTurnInput {
  readonly completionToken: string;
  readonly capabilities?: SessionCapabilities;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: Record<string, unknown> & { sessionId: string };
  readonly delivery: DeliverHookPayload | undefined;
  readonly inputCommitted: boolean;
}

export function readLegacyTurnInput(value: unknown): LegacyTurnInput {
  if (!isObject(value) || (value.version !== 1 && value.version !== 2))
    throw new Error("Unsupported legacy turn input version.");
  const step = value.stepInput;
  if (!isObject(step) || typeof value.completionToken !== "string" || !value.completionToken)
    throw new Error("Invalid legacy turn input.");
  const committed =
    isObject(value.initialStep) && isObject(value.initialStep.result)
      ? value.initialStep.result
      : undefined;
  const state = committed?.sessionState ?? step.sessionState;
  const context = committed?.serializedContext ?? step.serializedContext;
  if (
    !isObject(state) ||
    typeof state.sessionId !== "string" ||
    !state.sessionId ||
    !isObject(context) ||
    step.parentWritable === undefined
  )
    throw new Error("Legacy turn input has no session checkpoint or output stream.");
  const delivery = step.input;
  if (
    committed === undefined &&
    delivery !== undefined &&
    (!isObject(delivery) ||
      !["deliver", "clear", "compact", "runtime-action-result"].includes(String(delivery.kind)) ||
      (delivery.kind === "deliver" && !Array.isArray(delivery.payloads)))
  )
    throw new Error("Unsupported legacy turn delivery.");
  const uncommittedDelivery =
    committed === undefined && isObject(delivery) && delivery.kind === "deliver"
      ? (delivery as DeliverHookPayload | Record<string, unknown>)
      : undefined;
  return {
    completionToken: value.completionToken,
    capabilities: value.capabilities as SessionCapabilities | undefined,
    retention: value.retention as AgentWorkflowRetentionDefinition | undefined,
    sessionWritable: step.parentWritable as WritableStream<Uint8Array>,
    serializedContext: context,
    sessionState: state as LegacyTurnInput["sessionState"],
    delivery: uncommittedDelivery as DeliverHookPayload | undefined,
    inputCommitted: committed !== undefined,
  };
}

const RETIRED_CONTEXT_KEYS = [
  "eve.activityObserver",
  "eve.activityPendingBlockers",
  "eve.activityRootTurnId",
  "eve.connectionSearchResults",
  "eve.internal.backgroundToolExecution",
  "eve.mode",
  "eve.pendingSkillAnnouncement",
  "eve.pendingTurnSleepDuration",
  "eve.subagentDepth",
  "eve.tasksEnabled",
  "eve.todo",
  "eve.turnTaskDelivery",
  "eve.turnTaskState",
];

export async function prepareLegacySessionStep(rawInput: unknown) {
  "use step";
  const input = readLegacyTurnInput(rawInput);
  const originalSession = readLegacySnapshot(input.sessionState);
  const { history, sessionState } = importConversation(originalSession);
  const world = await getWorld();
  const run = await world.runs.get(sessionState.sessionId);
  const args: unknown = await hydrateWorkflowArguments(
    run.input,
    run.runId,
    await resolveRunEncryptionKey(world, run),
  );
  const driverInput = Array.isArray(args) && isObject(args[0]) ? args[0] : undefined;
  if (driverInput === undefined) throw new Error("Cannot read the original session timeout.");
  const timeout = driverInput.sessionTimeoutMs;
  if (
    timeout !== undefined &&
    timeout !== false &&
    (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0)
  )
    throw new Error("Invalid original session timeout.");
  const serializedContext: Record<string, unknown> = {
    ...input.serializedContext,
    "eve.sessionId": sessionState.sessionId,
    [SESSION_INBOX_CONTEXT_KEY]: { sessionId: sessionState.sessionId },
  };
  delete serializedContext["eve.sessionCallback"];
  for (const key of RETIRED_CONTEXT_KEYS) delete serializedContext[key];
  const channel = serializedContext["eve.channel"];
  if (isObject(channel) && channel.kind === "subagent" && isObject(channel.state)) {
    serializedContext["eve.channel"] = {
      ...channel,
      state: { ...channel.state, parentContinuationToken: "" },
    };
  }
  return {
    input: {
      ...input,
      retention: input.retention ?? (driverInput.retention as LegacyTurnInput["retention"]),
    },
    history,
    originalSession,
    sessionState,
    serializedContext,
    sessionTimeoutMs: (timeout ?? DEFAULT_SESSION_TIMEOUT_MS) as number | false,
    deploymentId: process.env.VERCEL_DEPLOYMENT_ID?.trim() || (await world.getDeploymentId()),
  };
}
export type PreparedLegacySession = Awaited<ReturnType<typeof prepareLegacySessionStep>>;
