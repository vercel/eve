const REPLACED: Readonly<Record<string, string>> = {
  "action.input.appended": "`call.input`",
  "agent.started": "`child.opened`, which names the call whose run opened the child session",
  "approval.candidate":
    "`response.submitted` and `response.settled` (`refused`, `failed`, `expired`, `withdrawn`); the responder is the principal of the response's delivery",
  "approval.settled":
    '`interaction.settled` with `outcome: "accepted"` or `"declined"`; `cause.responseId` names the deciding response',
  "authorization.completed": "`interaction.settled` for the sign-in interaction",
  "authorization.required": '`interaction.opened` with `request.kind: "sign-in"`',
  "input.requested": "`interaction.opened`, one per request; one commit's requests are one batch",
  "input.resolved": "`interaction.settled`, one per request",
  "action.partial": "`call.progress`",
  "action.result": "`call.settled`, the only place a call's output appears",
  "actions.requested": "`call.requested`, one per call",
  "compaction.completed": '`context.settled` with `kind: "compaction"`',
  "compaction.requested": '`context.started` with `kind: "compaction"`',
  "context.cleared": '`context.settled` with `kind: "clear"`',
  "message.appended": '`content.delta` with `kind: "text"`',
  "message.completed":
    '`content.completed`; `phase: "reply"` marks the reply, instead of `finishReason`',
  "message.received": "`delivery.consumed`",
  "reasoning.appended": '`content.delta` with `kind: "reasoning"`',
  "reasoning.completed": '`content.completed` with `kind: "reasoning"`',
  "result.completed": '`content.completed` with `kind: "result"`',
  "session.completed": '`session.ended` with `outcome: "completed"`',
  "session.failed": '`session.ended` with `outcome: "failed"`',
  "session.waiting":
    "`delivery.settled` (a message's response is done) or `turn.settled`, and `idle(ctx.view)` from `eve/events` (nothing is running)",
  "step.completed": "`model.settled`",
  "step.failed": '`model.settled` with `outcome: "failed"`',
  "step.started": "`model.started`, or `model.requested` before the model is chosen",
  "task.settled": "`call.settled` for each call the task served",
  "turn.cancelled": '`turn.settled` with `outcome: "cancelled"`',
  "turn.completed": '`turn.settled` with `outcome: "completed"`',
  "turn.failed": '`turn.settled` with `outcome: "failed"`',
  "turn.waiting": "`turn.paused`",
  "turn.resumed":
    "the turn's next `model.requested` or `delivery.consumed`; `waiting(ctx.view, turnId)` from `eve/events` reads what an open turn waits on",
};

function removedEventKeyMessage(key: string): string | undefined {
  const replacement = Object.hasOwn(REPLACED, key) ? REPLACED[key] : undefined;
  return replacement === undefined
    ? undefined
    : `"${key}" was removed in session stream version 27. Key on ${replacement}.`;
}

export function assertKnownEventKey(
  key: string,
  knownKeys: ReadonlySet<string>,
  subject: string,
): void {
  const removed = removedEventKeyMessage(key);
  if (removed !== undefined) throw new Error(`${subject} handles ${removed}`);
  if (!knownKeys.has(key)) {
    throw new Error(
      `${subject} handles unknown event "${key}". Valid keys: ${[...knownKeys].join(", ")}.`,
    );
  }
}
