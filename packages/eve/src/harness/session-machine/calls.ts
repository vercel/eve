import { callRequested, callSettledFrom, callStarted } from "#harness/call-facts.js";
import type { Commit } from "#harness/types.js";
import type { Clearance } from "#harness/clearance.js";
import { fact } from "#harness/facts.js";
import { commitOf } from "./commit.js";

type Requested = Parameters<typeof callRequested>[0];
type Settled = Parameters<typeof callSettledFrom>;

export function requestCalls(calls: readonly Requested[]): Commit {
  return commitOf(calls.map(callRequested));
}

export function requestCall(call: Requested): Commit {
  return requestCalls([call]);
}

export function requestProviderCalls(calls: readonly Requested[]): Commit {
  return commitOf(
    calls.flatMap((call) => [
      callRequested(call),
      callStarted(call.action.callId, { clearedBy: { policy: "provider" } }),
    ]),
  );
}

export function startCall(
  clearance: Clearance,
  task?: {
    readonly child?: {
      readonly name: string;
      readonly sessionId: string;
      readonly turnId?: string;
    };
    readonly kind: "agent" | "tool";
    readonly name: string;
    readonly reuseTask?: boolean;
    readonly taskId: string;
  },
): Commit {
  const { callId, clearedBy } = clearance;
  const started = callStarted(callId, {
    ...(clearedBy !== undefined && { clearedBy }),
    ...(task !== undefined && { taskId: task.taskId }),
  });
  if (task === undefined || task.reuseTask === true) return commitOf([started]);
  return commitOf([
    fact("task.started", {
      kind: task.kind,
      name: task.name,
      startedBy: { callId },
      taskId: task.taskId,
    }),
    started,
    ...(task.child !== undefined
      ? [
          {
            ...fact("child.opened", {
              name: task.child.name,
              owner: { callId },
              sessionId: task.child.sessionId,
              stream: `/eve/v1/session/${encodeURIComponent(task.child.sessionId)}/stream`,
            }),
            scope: {
              taskId: task.taskId,
              ...(task.child.turnId !== undefined && { turnId: task.child.turnId }),
            },
          },
        ]
      : []),
  ]);
}

export function settleCall(...settled: Settled): Commit {
  return commitOf([callSettledFrom(...settled)]);
}

export function interruptCalls(callIds: readonly string[], reason: string): Commit {
  return commitOf(
    callIds.map((callId) => fact("call.settled", { callId, outcome: "interrupted", reason })),
  );
}
