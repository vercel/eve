import type { SessionView as SessionTables } from "#protocol/session-projection/tables.js";

export interface RelayTarget {
  readonly callId: string;
  readonly childSessionId: string;
}

export function resolveRelaySubjectCallId(
  tables: SessionTables,
  target: RelayTarget,
): string | undefined {
  const { callId, childSessionId } = target;
  const served = tables.calls[callId];
  const isRunningTask = (taskId: string | undefined): boolean =>
    taskId !== undefined && tables.tasks[taskId]?.status === "running";

  if (served !== undefined && served.status !== "settled") {
    return callId;
  }

  const child = tables.children[childSessionId];
  if (child?.deliveries !== undefined) {
    for (let i = child.deliveries.length - 1; i >= 0; i -= 1) {
      const candidate = child.deliveries[i]!.callId;
      const row = tables.calls[candidate];
      if (row !== undefined && (row.status !== "settled" || isRunningTask(row.taskId))) {
        return candidate;
      }
    }
  }

  const taskId =
    served?.taskId ??
    Object.values(tables.tasks).find(
      (task) => task.status === "running" && task.startedBy.callId === callId,
    )?.taskId;

  if (taskId !== undefined && isRunningTask(taskId)) {
    let newestCallId: string | undefined;
    let newestAt = served?.introducedAt ?? -1;
    for (const row of Object.values(tables.calls)) {
      if (row.taskId === taskId && row.introducedAt > newestAt) {
        newestAt = row.introducedAt;
        newestCallId = row.callId;
      }
    }
    if (newestCallId !== undefined) return newestCallId;
    return callId;
  }

  return undefined;
}
