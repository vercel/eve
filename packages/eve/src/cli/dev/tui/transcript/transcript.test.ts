import { describe, expect, it } from "vitest";

import { Conversation } from "#client/conversation.js";
import type { SessionStoreSnapshot } from "#client/session-store-state.js";
import { stampTestEvent, testTurnFacts } from "#testing/events.js";
import type { SessionEvent } from "#protocol/session-event.js";

import { conversationView, tuiSessionData } from "./conversation-view.js";
import { ConversationTranscript, turnActivity } from "./transcript.js";

const OPTIONS = {
  connectionAuth: "full",
  reasoning: "full",
  subagents: "full",
  tools: "full",
} as const;

function projectBlocks(events: readonly SessionEvent[]) {
  const conversation = new Conversation();
  events.forEach((event, index) => conversation.observe(stampTestEvent(event, index)));
  const snapshot: SessionStoreSnapshot = {
    ...conversation.state,
    error: undefined,
    events: [],
    session: undefined,
    status: "idle",
  };
  const view = conversationView(snapshot, tuiSessionData(conversation.state));
  return new ConversationTranscript().project(view, OPTIONS);
}

function project(events: readonly SessionEvent[]) {
  return projectBlocks(events).map((block) =>
    block.kind === "tool"
      ? `tool: ${block.title} ${block.status}`
      : `${block.kind}: ${block.body ?? ""}`,
  );
}

describe("ConversationTranscript", () => {
  it.each([true, false])(
    "shows linked activity, or generic child activity without links (linked: %s)",
    (linked) => {
      const parent = new Conversation();
      const child = new Conversation();
      const events: SessionEvent[] = [
        ...testTurnFacts(0, "Review the plan.", ["parent_delivery"]).slice(0, 4),
        {
          type: "call.requested",
          scope: { turnId: "turn_0", runId: "run_0" },
          data: {
            callId: "review",
            capability: { kind: "agent", name: "reviewer" },
            input: {},
            owner: { runId: "run_0" },
          },
        },
        {
          type: "task.started",
          data: {
            taskId: "task",
            startedBy: { callId: "review" },
            kind: "agent",
            name: "reviewer",
          },
        },
        { type: "call.started", data: { callId: "review", taskId: "task" } },
        {
          type: "child.opened",
          scope: { turnId: "turn_0", taskId: "task" },
          data: { name: "reviewer", owner: { callId: "review" }, sessionId: "child", stream: "" },
        },
        ...(linked
          ? [
              {
                type: "child.sent",
                data: { callId: "review", childDeliveryId: "d_0", sessionId: "child" },
              } satisfies SessionEvent,
            ]
          : []),
      ];
      events.forEach((event, index) => parent.observe(stampTestEvent(event, index)));
      [
        ...testTurnFacts(0, "Linked work.", ["d_0"]),
        ...testTurnFacts(1, "Other work.", ["d_1"]),
      ].forEach((event, index) => child.observe(stampTestEvent(event, index)));
      parent.observeAgent("child", {
        status: "caught-up",
        conversation: child.state,
        caughtUp: true,
        position: child.view.position,
      });
      const snapshot: SessionStoreSnapshot = {
        ...parent.state,
        error: undefined,
        events: [],
        session: undefined,
        status: "busy",
      };
      const transcript = new ConversationTranscript();
      transcript.project(conversationView(snapshot, tuiSessionData(parent.state)), OPTIONS);
      expect(transcript.tasks).toHaveLength(1);
      expect(transcript.tasks[0]?.step).toBe(linked ? "Linked work." : "Other work.");

      const replacement = new Conversation();
      testTurnFacts(0, "Replacement work.", ["replacement_delivery"]).forEach((event, index) =>
        replacement.observe(stampTestEvent(event, index)),
      );
      const redirected: SessionEvent[] = [
        {
          type: "child.opened",
          scope: { turnId: "turn_0", taskId: "task" },
          data: {
            name: "reviewer",
            owner: { callId: "review" },
            sessionId: "replacement",
            stream: "",
          },
        },
        {
          type: "child.sent",
          data: {
            callId: "review",
            childDeliveryId: "replacement_delivery",
            sessionId: "replacement",
          },
        },
      ];
      redirected.forEach((event, index) =>
        parent.observe(stampTestEvent(event, events.length + index)),
      );
      parent.observeAgent("replacement", {
        status: "caught-up",
        conversation: replacement.state,
        caughtUp: true,
        position: replacement.view.position,
      });
      const updated: SessionStoreSnapshot = { ...snapshot, ...parent.state };
      transcript.project(conversationView(updated, tuiSessionData(parent.state)), OPTIONS);
      expect(transcript.tasks[0]?.step).toBe("Replacement work.");
    },
  );

  it("shows one cancellation after the last piece of a turn split by a follow-up", () => {
    const scope = { turnId: "turn_0", runId: "run_followup" };
    const blocks = project([
      ...testTurnFacts(0, "One.", ["d_0"]).slice(0, 6),
      { type: "delivery.admitted", data: { deliveryId: "followup" } },
      {
        type: "delivery.consumed",
        data: {
          deliveryId: "followup",
          turnId: "turn_0",
          parts: [{ kind: "text", text: "continue" }],
        },
      },
      {
        type: "model.requested",
        scope,
        data: { runId: "run_followup", owner: { turnId: "turn_0" } },
      },
      {
        type: "content.completed",
        scope,
        data: {
          partId: "followup_part",
          kind: "text",
          phase: "reply",
          runId: "run_followup",
          value: "Two.",
        },
      },
      { type: "model.settled", scope, data: { runId: "run_followup", outcome: "completed" } },
      { type: "turn.settled", data: { turnId: "turn_0", outcome: "cancelled" } },
    ]);
    expect(blocks).toEqual([
      "user: one.",
      "assistant: One.",
      "user: continue",
      "assistant: Two.",
      "notice: Cancelled.",
    ]);
  });

  it("shows a failed turn's error where the turn ended, before the next turn", () => {
    const failed = testTurnFacts(0, "One.", ["d_0"]).map((event) =>
      event.type === "turn.settled"
        ? ({
            ...event,
            data: {
              error: { code: "MODEL_FAILED", message: "The model failed." },
              outcome: "failed",
              turnId: "turn_0",
            },
          } as SessionEvent)
        : event,
    );
    const blocks = project([
      { data: {}, type: "session.started" },
      ...failed,
      ...testTurnFacts(1, "Two.", ["d_1"]),
    ]);

    expect(blocks.filter((block) => !block.startsWith("notice"))).toEqual([
      "user: one.",
      "assistant: One.",
      "error: MODEL_FAILED: The model failed.",
      "user: two.",
      "assistant: Two.",
    ]);
  });

  it("shows a failed session's error in place of the turn it cancelled", () => {
    const cancelled = testTurnFacts(0, "One.", ["d_0"]).map((event) =>
      event.type === "turn.settled"
        ? ({ ...event, data: { outcome: "cancelled", turnId: "turn_0" } } as SessionEvent)
        : event,
    );
    const blocks = project([
      { data: {}, type: "session.started" },
      ...cancelled,
      {
        data: {
          cause: { turnId: "turn_0" },
          error: { code: "MODEL_FAILED", message: "The model failed." },
          outcome: "failed",
        },
        type: "session.ended",
      },
    ]);

    expect(blocks).toEqual([
      "user: one.",
      "assistant: One.",
      "error: MODEL_FAILED: The model failed.",
    ]);
  });

  it("shows a turn's narration, each call's outcome, and its reply in stream order", () => {
    const turn = { turnId: "turn_0" };
    const run = (runId: string) => ({ runId, turnId: "turn_0" });
    const blocks = project([
      { data: {}, type: "session.started" },
      { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        scope: turn,
        type: "turn.started",
      },
      {
        data: {
          deliveryId: "d_0",
          parts: [{ kind: "text", text: "Deploy it." }],
          turnId: "turn_0",
        },
        scope: turn,
        type: "delivery.consumed",
      },
      { data: { owner: turn, runId: "run_0" }, scope: run("run_0"), type: "model.requested" },
      {
        data: {
          kind: "text",
          partId: "p_0",
          phase: "narration",
          runId: "run_0",
          value: "Checking first.",
        },
        scope: run("run_0"),
        type: "content.completed",
      },
      {
        data: {
          callId: "call_check",
          capability: { kind: "tool", name: "check" },
          input: {},
          owner: { runId: "run_0" },
        },
        scope: run("run_0"),
        type: "call.requested",
      },
      {
        data: {
          callId: "call_deploy",
          capability: { kind: "tool", name: "deploy" },
          input: {},
          owner: { runId: "run_0" },
        },
        scope: run("run_0"),
        type: "call.requested",
      },
      {
        data: { callId: "call_check", outcome: "completed", output: "ok" },
        scope: run("run_0"),
        type: "call.settled",
      },
      {
        data: {
          interactionId: "i_0",
          request: {
            kind: "approval",
            options: [
              { id: "approve", label: "Approve" },
              { id: "deny", label: "Deny" },
            ],
            prompt: "Deploy?",
          },
          subject: { callId: "call_deploy" },
        },
        scope: turn,
        type: "interaction.opened",
      },
      {
        data: { outcome: "completed", runId: "run_0" },
        scope: run("run_0"),
        type: "model.settled",
      },
      {
        data: { cause: { responseId: "r_0" }, interactionId: "i_0", outcome: "declined" },
        scope: turn,
        type: "interaction.settled",
      },
      {
        data: { callId: "call_deploy", cause: { interactionId: "i_0" }, outcome: "rejected" },
        scope: run("run_0"),
        type: "call.settled",
      },
      { data: { owner: turn, runId: "run_1" }, scope: run("run_1"), type: "model.requested" },
      {
        data: {
          kind: "text",
          partId: "p_1",
          phase: "reply",
          runId: "run_1",
          value: "Not deployed.",
        },
        scope: run("run_1"),
        type: "content.completed",
      },
      {
        data: { outcome: "completed", runId: "run_1" },
        scope: run("run_1"),
        type: "model.settled",
      },
      {
        data: { outcome: "completed", reply: ["p_1"], turnId: "turn_0" },
        scope: turn,
        type: "turn.settled",
      },
    ] as SessionEvent[]);

    expect(blocks).toEqual([
      "user: Deploy it.",
      "assistant: Checking first.",
      "tool: Check done",
      "tool: Deploy denied",
      "assistant: Not deployed.",
    ]);
  });

  it("shows a program's calls under its row, with the one waiting for approval", () => {
    const scope = { runId: "run_0", turnId: "turn_0" };
    const requested = (
      callId: string,
      capability: { kind: "tool" | "agent"; name: string },
      owner: { runId: string } | { callId: string },
    ): SessionEvent => ({
      data: { callId, capability, input: {}, owner },
      scope,
      type: "call.requested",
    });
    const program = { callId: "call_run" };
    const blocks = projectBlocks([
      ...testTurnFacts(0, "Ship it.", ["d_0"]).slice(0, 4),
      requested("call_run", { kind: "tool", name: "workflow" }, { runId: "run_0" }),
      requested("call_status", { kind: "tool", name: "status" }, { runId: "run_0" }),
      { data: { callId: "call_run" }, scope, type: "call.started" },
      requested("call_run/1", { kind: "tool", name: "check" }, program),
      {
        data: { callId: "call_run/1", outcome: "completed", output: "ok" },
        scope,
        type: "call.settled",
      },
      requested("call_run/2", { kind: "agent", name: "reviewer" }, program),
      requested("call_run/3", { kind: "tool", name: "deploy" }, program),
      {
        data: {
          interactionId: "i_0",
          request: {
            kind: "approval",
            options: [
              { id: "approve", label: "Approve" },
              { id: "deny", label: "Deny" },
            ],
            prompt: "Deploy?",
          },
          subject: { callId: "call_run/3" },
        },
        scope: { turnId: "turn_0" },
        type: "interaction.opened",
      },
    ] as SessionEvent[]);

    expect(
      blocks
        .filter((block) => block.kind === "tool")
        .map((block) => [block.toolName, block.depth ?? 0, block.status]),
    ).toEqual([
      ["workflow", 0, "running"],
      ["check", 1, "done"],
      ["reviewer", 1, "running"],
      ["deploy", 1, "approval"],
      ["status", 0, "running"],
    ]);
  });

  it("keeps replayed child activity between task start and completion ahead of later turns", () => {
    const parent = new Conversation();
    const child = new Conversation();
    const parentEvents: SessionEvent[] = [
      ...testTurnFacts(0, "Review it.", ["d_0"]).slice(0, 4),
      {
        type: "call.requested",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: {
          callId: "review",
          capability: { kind: "agent", name: "researcher__agent" },
          input: {},
          owner: { runId: "run_0" },
        },
      },
      {
        type: "task.started",
        data: {
          kind: "agent",
          name: "researcher__agent",
          startedBy: { callId: "review" },
          taskId: "task_review",
        },
      },
      { type: "call.started", data: { callId: "review", taskId: "task_review" } },
      {
        type: "child.opened",
        scope: { turnId: "turn_0", taskId: "task_review" },
        data: {
          name: "researcher__agent",
          owner: { taskId: "task_review" },
          sessionId: "child_session",
          stream: "",
        },
      },
      {
        type: "call.settled",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: { callId: "review", outcome: "completed", output: "done" },
      },
      {
        type: "task.ended",
        data: { outcome: "completed", taskId: "task_review" },
      },
      {
        type: "model.settled",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: { outcome: "completed", runId: "run_0" },
      },
      {
        type: "turn.settled",
        scope: { turnId: "turn_0" },
        data: { outcome: "completed", reply: [], turnId: "turn_0" },
      },
      ...testTurnFacts(1, "Later question.", ["d_1"]),
    ];
    parentEvents.forEach((event, index) => parent.observe(stampTestEvent(event, index)));
    const childEvents: SessionEvent[] = [
      ...testTurnFacts(0, "Check files", ["c_0"]).slice(0, 4),
      {
        type: "call.requested",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: {
          callId: "child_read",
          capability: { kind: "tool", name: "read_file" },
          input: { filePath: "README.md" },
          owner: { runId: "run_0" },
        },
      },
      {
        type: "call.settled",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: { callId: "child_read", outcome: "completed", output: "ok" },
      },
    ];
    childEvents.forEach((event, index) => child.observe(stampTestEvent(event, index)));

    parent.observeAgent("child_session", {
      status: "caught-up",
      conversation: child.state,
      caughtUp: true,
      position: child.view.position,
    });
    const snapshot: SessionStoreSnapshot = {
      ...parent.state,
      error: undefined,
      events: [],
      session: undefined,
      status: "idle",
    };
    const view = conversationView(snapshot, tuiSessionData(parent.state));
    const ids = new ConversationTranscript().project(view, OPTIONS).map((block) => block.id);

    const startIdx = ids.indexOf("task:review:start");
    const toolIdx = ids.indexOf("subagent:review:tool:child_read");
    const endIdx = ids.indexOf("task:review:end");
    const laterIdx = ids.findIndex((id) => id?.startsWith("user:") && id !== ids[0]);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(toolIdx).toBeGreaterThan(startIdx);
    expect(endIdx).toBeGreaterThan(toolIdx);
    expect(laterIdx).toBeGreaterThan(endIdx);
  });

  it("normalizes agent names in waiting fallback when subagents are hidden", () => {
    const conversation = new Conversation();
    const events: SessionEvent[] = [
      ...testTurnFacts(0, "Wait on it.", ["d_0"]).slice(0, 4),
      {
        type: "call.requested",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: {
          callId: "review",
          capability: { kind: "agent", name: "researcher__agent" },
          input: {},
          owner: { runId: "run_0" },
        },
      },
      {
        type: "task.started",
        data: {
          kind: "agent",
          name: "researcher__agent",
          startedBy: { callId: "review" },
          taskId: "task_review",
        },
      },
      { type: "call.started", data: { callId: "review", taskId: "task_review" } },
      {
        type: "model.settled",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: { outcome: "completed", runId: "run_0" },
      },
    ];
    events.forEach((event, index) => conversation.observe(stampTestEvent(event, index)));
    const snapshot: SessionStoreSnapshot = {
      ...conversation.state,
      error: undefined,
      events: [],
      session: undefined,
      status: "busy",
    };
    const view = conversationView(snapshot, tuiSessionData(conversation.state));
    expect(turnActivity(view, [])).toBe("Waiting for subagent(researcher)");
  });

  it("places replayed task completion after joined follow-up message blocks", () => {
    const events: SessionEvent[] = [
      ...testTurnFacts(0, "Review it.", ["d_0"]).slice(0, 4),
      {
        type: "call.requested",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: {
          callId: "review_1",
          capability: { kind: "agent", name: "reviewer" },
          input: {},
          owner: { runId: "run_0" },
        },
      },
      {
        type: "task.started",
        data: {
          kind: "agent",
          name: "reviewer",
          startedBy: { callId: "review_1" },
          taskId: "task_review",
        },
      },
      { type: "call.started", data: { callId: "review_1", taskId: "task_review" } },
      {
        type: "call.requested",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: {
          callId: "review_2",
          capability: { kind: "agent", name: "reviewer" },
          input: { message: "Check edge cases" },
          owner: { runId: "run_0" },
        },
      },
      { type: "call.started", data: { callId: "review_2", taskId: "task_review" } },
      {
        type: "call.settled",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: { callId: "review_1", outcome: "completed", output: "ok" },
      },
      {
        type: "call.settled",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: { callId: "review_2", outcome: "completed", output: "done" },
      },
      {
        type: "task.ended",
        data: { outcome: "completed", taskId: "task_review" },
      },
      {
        type: "model.settled",
        scope: { turnId: "turn_0", runId: "run_0" },
        data: { outcome: "completed", runId: "run_0" },
      },
      {
        type: "turn.settled",
        scope: { turnId: "turn_0" },
        data: { outcome: "completed", reply: [], turnId: "turn_0" },
      },
      ...testTurnFacts(1, "Next turn.", ["d_1"]),
    ];

    const ids = projectBlocks(events).map((block) => block.id);
    const startIdx = ids.indexOf("task:review_1:start");
    const followUpIdx = ids.indexOf("task:review_2:message");
    const endIdx = ids.indexOf("task:review_1:end");
    const laterIdx = ids.findIndex((id) => id?.startsWith("user:") && id !== ids[0]);
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(followUpIdx).toBeGreaterThan(startIdx);
    expect(endIdx).toBeGreaterThan(followUpIdx);
    expect(laterIdx).toBeGreaterThan(endIdx);
  });
});
