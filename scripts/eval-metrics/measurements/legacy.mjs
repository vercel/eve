// Upgrade pre-v27 captures for release backfills. Keep the old meta.id (it
// also identifies client arrivals); all facts from one event share a line.
const CAPABILITY = {
  "tool-call": "tool",
  "workflow-tool-call": "tool",
  "subagent-call": "agent",
  "remote-agent-call": "agent",
  "load-skill": "skill",
};
const TASK_OUTCOME = { completed: "completed", failed: "failed", cancelled: "interrupted" };

// eve before 0.69.0 delegated through these events instead of `agent.started`
// and `task.*`: its child sessions read as root sessions and its delegated
// work as nothing, so no metric of such an attempt means what it does today.
const PRE_TASK_DELEGATION = new Set([
  "subagent.called",
  "subagent.started",
  "subagent.completed",
  "subagent.event",
  "execution.background_task",
]);

/** Whether a capture predates tasks (eve before 0.69.0), which this upgrade can't express. */
export function predatesTasks(events) {
  return Array.isArray(events) && events.some((event) => PRE_TASK_DELEGATION.has(event?.type));
}

/** Whether a capture predates v27: its events carry `meta.id`, never a position. */
export function isLegacyCapture(events) {
  return events.some(
    (event) => typeof event?.meta?.id === "string" && event.meta.position === undefined,
  );
}

/** @param {object[]} events one session's pre-v27 events, deduplicated, in capture order */
export function upgradeLegacyEvents(events) {
  const byType = Map.groupBy(events, (e) => e.type);
  const facts = (type) => byType.get(type) ?? [];
  const array = (value) => (Array.isArray(value) ? value : []);
  const taskStarts = facts("task.started");
  const callsOf = (entries) => new Set(entries.map((e) => e.data?.callId));
  const taskCalls = callsOf(taskStarts);
  const agentCalls = callsOf(taskStarts.filter((e) => e.data?.kind !== "tool"));
  const requestedCalls = new Set(
    facts("actions.requested").flatMap((e) => array(e.data?.actions).map((a) => a?.callId)),
  );
  const approvalCandidates = new Set(
    facts("approval.candidate")
      .filter((e) => e.data?.outcome === "pending")
      .map((e) => e.data?.requestId),
  );
  const out = [];
  const announcedParts = new Set();
  events.forEach((event, line) => {
    let index = 0;
    const emit = (type, data, scope) =>
      out.push({
        type,
        ...(scope !== undefined && { scope }),
        data,
        meta: { ...event.meta, position: { line, index: index++ } },
      });
    const d = event.data ?? {};
    const { turnId, callId, taskId, requestId, finishReason, usage } = d;
    const runId = `${turnId}/${d.stepIndex}`;
    const kind =
      event.type === "message.appended" || event.type === "message.completed"
        ? "text"
        : "reasoning";
    const delta = (part, kind, text) => {
      const partId = `${runId}:${part}`;
      const scope = announcedParts.has(partId) ? undefined : { runId, turnId };
      announcedParts.add(partId);
      emit("content.delta", { partId, kind, delta: text }, scope);
    };
    const open = (interactionId) =>
      emit("interaction.opened", { interactionId, subject: { turnId } });
    const settle = (interactionId, outcome = "accepted") =>
      emit("interaction.settled", { interactionId, outcome });
    const error = { code: d.code ?? "UNKNOWN", message: d.message ?? "", details: d.details };
    switch (event.type) {
      case "session.started":
        return emit("session.started", {
          ...d,
          ...(d.invocation?.kind === "subagent" && { parent: d.invocation }),
        });
      case "turn.started": {
        const deliveryIds = event.meta?.deliveryIds ?? [];
        emit("turn.started", {
          turnId,
          trace: d.trace,
          ...(deliveryIds[0] !== undefined && { cause: { deliveryId: deliveryIds[0] } }),
        });
        for (const deliveryId of deliveryIds)
          emit("delivery.consumed", { deliveryId, turnId, parts: [] });
        return;
      }
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled":
        return emit("turn.settled", {
          turnId,
          outcome: event.type.slice("turn.".length),
          ...(event.type === "turn.failed" && { error }),
        });
      case "session.failed":
        return emit("session.ended", { outcome: "failed", error });
      case "step.started":
        emit("model.requested", { runId, owner: { turnId } });
        return emit("model.started", { runId, modelId: d.modelId, attempt: 0 });
      case "step.completed":
        emit("model.settled", { runId, outcome: "completed", finishReason });
        if (usage !== undefined) emit("usage.recorded", { owner: { runId }, kind: "model", usage });
        return;
      case "step.failed":
        return emit("model.settled", { runId, outcome: "failed", error });
      case "message.appended":
      case "reasoning.appended":
        return delta(kind, kind, d.messageDelta ?? d.reasoningDelta ?? "");
      case "message.completed":
      case "reasoning.completed":
        return emit("content.completed", {
          partId: `${runId}:${kind}`,
          runId,
          kind,
          phase: "reply",
        });
      case "action.input.appended":
        if (requestedCalls.has(callId))
          return emit("call.input", { callId, delta: d.inputTextDelta ?? "" });
        // An unrequested call streamed but was never shown, like reasoning.
        return delta("input", "reasoning", d.inputTextDelta ?? "");
      case "actions.requested":
        for (const action of array(d.actions))
          emit("call.requested", {
            callId: action?.callId,
            owner: { runId },
            capability: {
              kind: agentCalls.has(action?.callId)
                ? "agent"
                : (CAPABILITY[action?.kind] ?? action?.kind),
              name: action?.toolName,
            },
          });
        return;
      case "action.result":
        if (taskCalls.has(d.result?.callId)) return;
        return emit("call.settled", {
          callId: d.result?.callId,
          outcome: d.status === "failed" ? "failed" : "completed",
        });
      case "task.started":
        return emit("call.started", { callId, taskId });
      case "task.settled":
        return emit("call.settled", {
          callId,
          outcome: TASK_OUTCOME[d.status] ?? "completed",
        });
      case "agent.started":
        return emit("child.opened", {
          sessionId: d.sessionId,
          owner: { callId },
          name: d.name,
        });
      case "input.requested":
        for (const item of array(d.requests)) open(`input:${item?.requestId}`);
        return;
      case "input.resolved":
        for (const item of array(d.resolutions))
          settle(`input:${item?.requestId}`, item?.outcome === "invalid" ? "invalid" : "accepted");
        return;
      case "approval.candidate":
        if (d.outcome === "pending") open(`approval:${requestId}`);
        return;
      case "approval.settled":
        if (approvalCandidates.has(requestId)) settle(`approval:${requestId}`);
        return;
      case "authorization.required":
        return open(`authorization:${turnId}/${d.name}`);
      case "authorization.completed":
        return settle(`authorization:${turnId}/${d.name}`);
      case "compaction.requested":
        return emit("context.started", { changeId: runId, kind: "compaction", turnId });
      case "compaction.completed":
        return emit("context.settled", {
          changeId: runId,
          kind: "compaction",
          outcome: "completed",
        });
      case "context.cleared":
        return emit("context.settled", {
          changeId: event.meta?.id,
          kind: "clear",
          outcome: "completed",
        });
    }
  });
  return out;
}
