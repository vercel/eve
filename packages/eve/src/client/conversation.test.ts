import { describe, expect, it } from "vitest";

import {
  call,
  interaction,
  reply,
  showsActivity,
  turn,
} from "#protocol/session-projection/public-view.js";
import { Conversation, conversationOf } from "#client/conversation.js";
import type { EveMessagePart, EveToolPart } from "#client/message-types.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { InteractionOrigin } from "#protocol/session-events/families/interaction.js";
import { stampTestEvent } from "#testing/events.js";
import { eventsOfLine, linesOf } from "#protocol/session-lines.js";

const turnId = "turn_0";
const runId = "run_0";
const scope = { runId, turnId };

const started: SessionEvent[] = [
  { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
  {
    data: { cause: { deliveryId: "d_0" }, follows: null, turnId },
    scope: { turnId },
    type: "turn.started",
  },
  {
    data: { deliveryId: "d_0", parts: [{ kind: "text", text: "Deploy it." }], turnId },
    scope: { turnId },
    type: "delivery.consumed",
  },
  { data: { owner: { turnId }, runId }, scope, type: "model.requested" },
];

function text(partId: string, value: string): SessionEvent {
  return {
    data: { kind: "text", partId, phase: "narration", runId, value },
    scope,
    type: "content.completed",
  };
}

const requested: SessionEvent = {
  data: {
    callId: "call_0",
    capability: { kind: "tool", name: "deploy", label: "Deploying" },
    input: { env: "prod" },
    owner: { runId },
  },
  scope,
  type: "call.requested",
};

function approval(interactionId: string, origin?: InteractionOrigin): SessionEvent {
  return {
    data: {
      interactionId,
      request: {
        kind: "approval",
        options: [{ id: "approve", label: "Approve" }],
        prompt: "Deploy?",
      },
      subject: { callId: "call_0" },
      ...(origin !== undefined && { origin }),
    },
    scope,
    type: "interaction.opened",
  };
}

function observe(events: readonly SessionEvent[], conversation = new Conversation()) {
  const start = conversation.view.position;
  events.forEach((event, index) => conversation.observe(stampTestEvent(event, start + index)));
  return conversation;
}

function assistantParts(conversation: Conversation): readonly EveMessagePart[] {
  return conversation.state.messages.find((message) => message.role === "assistant")?.parts ?? [];
}

function tool(conversation: Conversation): EveToolPart | undefined {
  return assistantParts(conversation).find((part): part is EveToolPart => part.type === "tool");
}

describe("the conversation", () => {
  it("retains a structured result when a trailing person message has no assistant content", () => {
    const conversation = observe([
      ...started,
      text("p_0", "Done."),
      {
        type: "content.completed",
        data: {
          kind: "result",
          phase: "reply",
          partId: "result_0",
          runId,
          value: { deployed: true },
        },
      },
      { type: "delivery.admitted", data: { deliveryId: "d_1" } },
      {
        type: "delivery.consumed",
        data: { deliveryId: "d_1", turnId, parts: [{ kind: "text", text: "Thanks." }] },
      },
      { type: "model.settled", data: { runId, outcome: "completed" } },
      { type: "turn.settled", data: { turnId, outcome: "completed" } },
    ]);
    const assistants = conversation.state.messages.filter(
      (message) => message.role === "assistant",
    );
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.metadata?.result).toEqual({ deployed: true });
  });

  it("exposes a committed line together, retaining the preceding snapshot", () => {
    const conversation = observe(started);
    const before = conversation.state;
    const at = "2026-10-10T00:00:00.000Z";
    const events = eventsOfLine(
      linesOf([requested, approval("i_0")], at)[0]!,
      conversation.view.position,
      at,
    );
    conversation.observe(events[0]!);
    expect(call(conversation.state.view, "call_0")).toBeUndefined();
    conversation.observe(events[1]!);
    expect(call(conversation.state.view, "call_0")?.state).toBe("approval");
    expect(interaction(conversation.state.view, "i_0")?.status).toBe("open");
    expect(call(before.view, "call_0")).toBeUndefined();
  });

  it("shows a turn's parts and calls in the order the stream introduced them", () => {
    const conversation = observe([
      ...started,
      text("p_0", "Checking."),
      requested,
      text("p_1", "Done."),
    ]);
    expect(conversation.state.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
    ]);
    expect(
      assistantParts(conversation).map((part) =>
        part.type === "text" ? part.text : part.type === "tool" ? part.callId : part.type,
      ),
    ).toEqual(["Checking.", "call_0", "Done."]);
  });

  it("shows a call and a reply the turn made without a model run in the turn's message", () => {
    const own = { turnId };
    const conversation = observe([
      ...started.filter((event) => event.type !== "model.requested"),
      { data: { ...requested.data, owner: own }, scope: own, type: "call.requested" },
      { data: { callId: "call_0" }, scope: own, type: "call.started" },
      { data: { callId: "call_0", outcome: "completed" }, scope: own, type: "call.settled" },
      {
        data: { kind: "text", partId: "p_0", phase: "reply", value: "Deployed." },
        scope: own,
        type: "content.completed",
      },
      {
        data: { outcome: "completed", reply: ["p_0"], turnId },
        scope: own,
        type: "turn.settled",
      },
    ]);
    expect(
      assistantParts(conversation).map((part) =>
        part.type === "text" ? part.text : part.type === "tool" ? part.callId : part.type,
      ),
    ).toEqual(["call_0", "Deployed."]);
    expect(reply(conversation.state.view, turnId).map((part) => part.value)).toEqual(["Deployed."]);
  });

  it("shows what still streams as previews, until its fact completes it", () => {
    const conversation = observe([
      ...started,
      { data: { delta: "Check", kind: "text", partId: "p_0" }, scope, type: "content.delta" },
      {
        data: { callId: "call_0", delta: '{"env"', kind: "tool", name: "deploy" },
        scope,
        type: "call.input",
      },
    ]);
    expect(assistantParts(conversation)).toMatchObject([
      { state: "streaming", text: "Check", type: "text" },
      { inputText: '{"env"', kind: "tool", name: "deploy", state: "streaming", type: "tool" },
    ]);

    observe([text("p_0", "Checking."), requested], conversation);
    expect(assistantParts(conversation)).toMatchObject([
      { state: "done", text: "Checking." },
      { input: { env: "prod" }, kind: "tool", label: "Deploying", state: "requested" },
    ]);
    expect(tool(conversation)?.inputText).toBeUndefined();
  });

  it("reads a call's part from its row: state, output, and label", () => {
    const conversation = observe([
      ...started,
      requested,
      { data: { callId: "call_0" }, scope, type: "call.started" },
      {
        data: { callId: "call_0", output: { done: 1 }, label: "Deployed 1 of 2" },
        scope,
        type: "call.progress",
      },
    ]);
    expect(tool(conversation)).toMatchObject({
      label: "Deployed 1 of 2",
      output: { done: 1 },
      state: "running",
    });

    observe(
      [
        {
          data: { callId: "call_0", outcome: "completed", output: { done: 2 }, label: "Deployed" },
          scope,
          type: "call.settled",
        },
      ],
      conversation,
    );
    expect(tool(conversation)).toMatchObject({
      label: "Deployed",
      output: { done: 2 },
      state: "completed",
    });
  });

  it("marks a call whose tool set label: false, so showsActivity leaves its part out", () => {
    const hidden = observe([
      ...started,
      {
        data: {
          callId: "call_0",
          capability: { hidden: true, kind: "tool", name: "react" },
          input: { emoji: "eyes" },
          owner: { runId },
        },
        scope,
        type: "call.requested",
      },
    ]);
    expect(tool(hidden)).toMatchObject({ hidden: true, name: "react" });
    expect(showsActivity(tool(hidden)!)).toBe(false);
    expect(tool(observe([...started, requested]))).not.toHaveProperty("hidden");
  });

  it("names the call a nested call runs inside, and keeps parts in stream order", () => {
    const nested = (callId: string): SessionEvent => ({
      data: {
        callId,
        capability: { kind: "tool", name: "read_file" },
        input: {},
        owner: { callId: "call_0" },
      },
      scope,
      type: "call.requested",
    });
    const conversation = observe([
      ...started,
      requested,
      nested("call_0/1"),
      text("p_0", "Reading."),
      nested("call_0/2"),
    ]);
    expect(
      assistantParts(conversation).map((part) =>
        part.type === "tool" ? [part.callId, part.parentCallId] : part.type,
      ),
    ).toEqual([["call_0", undefined], ["call_0/1", "call_0"], "text", ["call_0/2", "call_0"]]);
    expect(tool(conversation)).not.toHaveProperty("parentCallId");
    expect(call(conversation.state.view, "call_0/1")?.parentCallId).toBe("call_0");
    expect(call(conversation.state.view, "call_0")).not.toHaveProperty("parentCallId");
  });

  it("leaves out a call a retry replaced", () => {
    const conversation = observe([
      ...started,
      requested,
      { data: { callId: "call_0", outcome: "abandoned" }, scope, type: "call.settled" },
    ]);
    expect(tool(conversation)).toBeUndefined();
  });

  it("drops streamed and completed parts from an abandoned model run", () => {
    const replacement = { runId: "run_1", turnId };
    const initial: SessionEvent[] = [
      ...started,
      {
        data: { kind: "reasoning", partId: "r_0", phase: "narration", runId, value: "Checking." },
        scope,
        type: "content.completed",
      },
      text("p_0", "Looking."),
      {
        data: { kind: "result", partId: "res_0", phase: "reply", runId, value: { draft: true } },
        scope,
        type: "content.completed",
      },
      requested,
      {
        data: { callId: "call_0", outcome: "completed", output: { ok: true } },
        scope,
        type: "call.settled",
      },
      { data: { delta: "The", kind: "text", partId: "p_1" }, scope, type: "content.delta" },
    ];
    const conversation = observe(initial);
    expect(assistantParts(conversation)).toHaveLength(4);

    const abandoned: SessionEvent[] = [
      { data: { outcome: "abandoned", runId }, scope, type: "model.settled" },
    ];
    observe(abandoned, conversation);
    expect(assistantParts(conversation)).toEqual([]);
    expect(
      conversation.state.messages.find((message) => message.role === "assistant")?.metadata?.result,
    ).toBeUndefined();

    const retried: SessionEvent[] = [
      { data: { owner: { turnId }, runId: "run_1" }, scope: replacement, type: "model.requested" },
      {
        data: {
          kind: "reasoning",
          partId: "r_1",
          phase: "narration",
          runId: "run_1",
          value: "Checking.",
        },
        scope: replacement,
        type: "content.completed",
      },
      {
        data: { kind: "text", partId: "p_2", phase: "reply", runId: "run_1", value: "Here it is." },
        scope: replacement,
        type: "content.completed",
      },
      { data: { outcome: "completed", runId: "run_1" }, scope: replacement, type: "model.settled" },
    ];
    observe(retried, conversation);
    const expected = [
      { id: "r_1", state: "done", text: "Checking.", type: "reasoning" },
      { id: "p_2", state: "done", text: "Here it is.", type: "text" },
    ];
    expect(assistantParts(conversation)).toMatchObject(expected);

    const replayed = conversationOf(
      [...initial, ...abandoned, ...retried].map((event, index) => stampTestEvent(event, index)),
    );
    expect(replayed.messages.find((message) => message.role === "assistant")?.parts).toMatchObject(
      expected,
    );

    const interrupted = observe([
      ...started,
      {
        data: {
          interrupted: true,
          kind: "reasoning",
          partId: "r_int",
          phase: "narration",
          runId,
          value: "Stopped.",
        },
        scope,
        type: "content.completed",
      },
      { data: { outcome: "interrupted", runId }, scope, type: "model.settled" },
    ]);
    expect(assistantParts(interrupted)).toMatchObject([
      { id: "r_int", state: "done", text: "Stopped.", type: "reasoning" },
    ]);
  });

  it("shows an approval on its call, and every other interaction as a part of its own", () => {
    const conversation = observe([
      ...started,
      requested,
      approval("approval_0"),
      {
        data: {
          interactionId: "budget_0",
          request: {
            kind: "budget",
            options: [{ id: "continue", label: "Continue" }],
            prompt: "More?",
          },
          subject: { turnId },
        },
        scope: { turnId },
        type: "interaction.opened",
      },
    ]);
    expect(tool(conversation)?.interaction).toMatchObject({
      interactionId: "approval_0",
      status: "open",
    });
    expect(
      assistantParts(conversation).flatMap((part) =>
        part.type === "interaction" ? [part.interactionId] : [],
      ),
    ).toEqual(["budget_0"]);
  });

  it("shows every parallel relayed approval on a single agent call", () => {
    const agentCall: SessionEvent = {
      ...requested,
      data: { ...requested.data, capability: { kind: "agent", name: "writer" } },
    };
    const conversation = observe([
      ...started,
      agentCall,
      approval("child:approval_0", {
        call: { callId: "child_call_0", name: "save", input: { id: "first" } },
        sessionId: "child",
        interactionId: "approval_0",
      }),
      approval("child:approval_1", {
        call: { callId: "child_call_1", name: "save", input: { id: "second" } },
        sessionId: "child",
        interactionId: "approval_1",
      }),
    ]);
    expect(tool(conversation)?.interaction).toMatchObject({
      call: { callId: "child_call_1", name: "save" },
      interactionId: "child:approval_1",
      status: "open",
    });
    expect(
      assistantParts(conversation).filter((part) => part.type === "interaction"),
    ).toMatchObject([
      {
        call: { callId: "child_call_0", name: "save" },
        interactionId: "child:approval_0",
        status: "open",
      },
    ]);
  });

  it.each(["receipt-first", "stream-first"])(
    "hands optimistic answers to the view (%s), then reopens a refused answer",
    (order) => {
      const conversation = observe([...started, requested, approval("approval_0")]);
      const pending = conversation.answer([{ interactionId: "approval_0", optionId: "approve" }]);
      expect(tool(conversation)?.interaction).toMatchObject({
        status: "open",
        answer: { optionId: "approve" },
      });
      if (order === "receipt-first") pending.accept("d_1");
      const at = "2026-10-15T00:00:00Z";
      for (const event of eventsOfLine(
        {
          at,
          facts: [
            { type: "delivery.admitted", data: { deliveryId: "d_1" } },
            {
              type: "response.submitted",
              data: {
                deliveryId: "d_1",
                interactionId: "approval_0",
                responseId: "response_0",
                value: { optionId: "approve" },
              },
            },
          ],
        },
        conversation.view.position,
        at,
      ))
        conversation.observe(event);
      if (order === "stream-first") pending.accept("d_1");
      expect(tool(conversation)?.interaction).toMatchObject({
        status: "open",
        answer: { optionId: "approve" },
      });
      observe(
        [
          {
            type: "response.settled",
            data: { outcome: "refused", reason: "Wrong responder.", responseId: "response_0" },
          },
        ],
        conversation,
      );
      expect(tool(conversation)?.interaction?.status).toBe("open");
      expect(tool(conversation)?.interaction?.answer).toBeUndefined();
    },
  );

  it("reconciles a split answer while its interaction is still open and the message waits", () => {
    const conversation = observe([...started, requested, approval("approval_0")]);
    const pending = conversation.answer([{ interactionId: "approval_0", optionId: "approve" }]);
    conversation.setSubmissions([{ id: "bob", message: "Bob follows up." }]);
    pending.accept("d_1");
    expect(tool(conversation)?.interaction?.answer).toMatchObject({ optionId: "approve" });

    observe([{ type: "delivery.admitted", data: { deliveryId: "answers_d_1" } }], conversation);
    expect(tool(conversation)?.interaction?.status).toBe("open");
    expect(tool(conversation)?.interaction?.answer).toBeUndefined();
    expect(
      conversation.state.messages.some((message) =>
        message.parts.some((part) => part.type === "text" && part.text === "Bob follows up."),
      ),
    ).toBe(true);

    observe(
      [
        { type: "delivery.consumed", data: { deliveryId: "answers_d_1", turnId, parts: [] } },
        {
          type: "response.submitted",
          data: {
            deliveryId: "answers_d_1",
            interactionId: "approval_0",
            responseId: "response_1",
            value: { optionId: "approve" },
          },
        },
        { type: "response.admitted", data: { responseId: "response_1" } },
      ],
      conversation,
    );
    expect(tool(conversation)?.interaction?.answer).toMatchObject({ optionId: "approve" });
    expect(conversation.view.deliveries["d_1"]).toBeUndefined();
  });

  it("does not retract a newer answer when an earlier POST fails", () => {
    const conversation = observe([...started, requested, approval("approval_0")]);
    const retract = conversation.answer([{ interactionId: "approval_0", optionId: "approve" }]);
    conversation.answer([{ interactionId: "approval_0", optionId: "deny" }]);
    retract();
    expect(tool(conversation)?.interaction?.answer).toEqual({
      interactionId: "approval_0",
      optionId: "deny",
    });
  });

  it("shows an admitted answer from another client while its prompt stays open", () => {
    const conversation = observe([
      ...started,
      requested,
      approval("approval_0"),
      {
        data: {
          deliveryId: "d_1",
          interactionId: "approval_0",
          responseId: "response_0",
          value: { optionId: "approve" },
        },
        type: "response.submitted",
      },
      { data: { responseId: "response_0" }, type: "response.admitted" },
    ]);
    expect(tool(conversation)?.interaction).toMatchObject({
      answer: { interactionId: "approval_0", optionId: "approve" },
      status: "open",
    });
    expect(tool(conversation)?.interaction?.status).toBe("open");
  });

  it("keeps a settled turn's message while a later turn streams", () => {
    const conversation = observe([
      ...started,
      text("p_0", "Done."),
      { data: { outcome: "completed", runId }, scope, type: "model.settled" },
      {
        data: { outcome: "completed", reply: [], turnId },
        scope: { turnId },
        type: "turn.settled",
      },
    ]);
    const settled = conversation.state.messages[1];
    observe(
      [
        { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: "d_1" }, follows: turnId, turnId: "turn_1" },
          scope: { turnId: "turn_1" },
          type: "turn.started",
        },
        {
          data: { owner: { turnId: "turn_1" }, runId: "run_1" },
          scope: { runId: "run_1", turnId: "turn_1" },
          type: "model.requested",
        },
      ],
      conversation,
    );
    expect(conversation.state.messages[1]).toBe(settled);
    expect(conversation.state.messages.at(-1)?.metadata).toMatchObject({
      status: "streaming",
      turnId: "turn_1",
    });
  });

  it("shows a message sent while the turn works where the turn took it in", () => {
    const conversation = observe([
      ...started,
      requested,
      { data: { callId: "call_0", outcome: "completed" }, scope, type: "call.settled" },
    ]);
    const before = conversation.state.messages[1];
    conversation.setSubmissions([{ id: "s_0", message: "Use staging.", turnId }]);
    const echoId = conversation.state.messages.at(-1)?.id;
    const shown = () =>
      conversation.state.messages.map(
        (message) =>
          `${message.role}: ${message.parts
            .map((part) =>
              part.type === "text" ? part.text : part.type === "tool" ? part.callId : part.type,
            )
            .join(", ")}`,
      );
    expect(shown()).toEqual(["user: Deploy it.", "assistant: call_0", "user: Use staging."]);

    conversation.confirmSubmission("s_0", "d_1");
    conversation.setSubmissions([]);
    observe(
      [
        { data: { outcome: "completed", runId }, scope, type: "model.settled" },
        { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
        {
          data: { deliveryId: "d_1", parts: [{ kind: "text", text: "Use staging." }], turnId },
          scope: { turnId },
          type: "delivery.consumed",
        },
        { data: { owner: { turnId }, runId: "run_1" }, scope, type: "model.requested" },
      ],
      conversation,
    );
    expect(shown()).toEqual([
      "user: Deploy it.",
      "assistant: call_0",
      "user: Use staging.",
      "assistant: ",
    ]);
    expect(conversation.state.messages[1]?.id).toBe(before?.id);
    expect(conversation.state.messages[2]?.id).toBe(echoId);
    expect(conversation.state.messages.at(-1)?.metadata?.status).toBe("streaming");

    observe(
      [
        {
          data: { kind: "text", partId: "p_1", phase: "reply", runId: "run_1", value: "Done." },
          scope: { runId: "run_1", turnId },
          type: "content.completed",
        },
      ],
      conversation,
    );
    expect(shown()).toEqual([
      "user: Deploy it.",
      "assistant: call_0",
      "user: Use staging.",
      "assistant: Done.",
    ]);
  });

  it("reads a complete stream at once", () => {
    const state = conversationOf(
      [...started, text("p_0", "Done.")].map((event, index) => stampTestEvent(event, index)),
    );
    expect(turn(state.view, turnId)?.status).toBe("running");
    expect(state.messages).toHaveLength(2);
  });
  it("shows imported history before what its line's deliveries sent, apart from the reply", () => {
    const line = (at: number, events: readonly SessionEvent[]) =>
      events.map((event, index) => ({
        ...event,
        meta: {
          at: new Date(Date.UTC(2026, 0, 1) + at).toISOString(),
          endOfLine: index === events.length - 1,
          position: { index, line: at },
        },
      }));
    const consumed = (
      deliveryId: string,
      history: readonly {
        readonly id?: string;
        readonly role: "user" | "assistant";
        readonly text: string;
      }[],
      message: string,
    ): SessionEvent => ({
      data: { deliveryId, history, parts: [{ kind: "text", text: message }], turnId },
      scope: { turnId },
      type: "delivery.consumed",
    });
    const conversation = new Conversation();
    for (const event of [
      ...line(0, [
        { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
        { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
      ]),
      ...line(1, [
        {
          data: { cause: { deliveryId: "d_0" }, follows: null, turnId },
          scope: { turnId },
          type: "turn.started",
        },
        consumed(
          "d_0",
          [
            { id: "app-1", role: "user", text: "Earlier question" },
            { role: "assistant", text: "Earlier answer" },
          ],
          "Deploy it.",
        ),
        consumed("d_1", [{ role: "user", text: "Bob's note" }], "Use staging."),
        { data: { owner: { turnId }, runId }, scope, type: "model.requested" },
      ]),
      ...line(2, [text("p_0", "Done.")]),
    ])
      conversation.observe(event);

    const { messages } = conversation.state;
    expect(
      messages.map(
        (message) =>
          `${message.role}: ${message.parts.map((part) => ("text" in part ? part.text : part.type)).join("")}`,
      ),
    ).toEqual([
      "user: Earlier question",
      "assistant: Earlier answer",
      "user: Bob's note",
      "user: Deploy it.",
      "user: Use staging.",
      "assistant: Done.",
    ]);
    expect(messages[0]?.metadata).toEqual({
      historyId: "app-1",
      imported: true,
      status: "complete",
    });
    expect(messages[1]?.metadata).toEqual({ imported: true, status: "complete" });
    expect(new Set(messages.map((message) => message.id)).size).toBe(messages.length);
    expect(conversation.view.deliveries.d_0).not.toHaveProperty("history");
  });

  it("renders structured imported tool parts without populating live call rows", () => {
    const conversation = new Conversation();
    const events: readonly SessionEvent[] = [
      { data: {}, type: "session.started" },
      { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId },
        scope: { turnId },
        type: "turn.started",
      },
      {
        data: {
          deliveryId: "d_0",
          history: [
            {
              id: "u1",
              parts: [
                { text: "Is T-1 open?", type: "text" },
                {
                  filename: "contract.pdf",
                  mediaType: "application/pdf",
                  size: 1024,
                  type: "file",
                  url: "https://example.com/contract.pdf",
                },
              ],
              role: "user",
              text: "Is T-1 open?",
            },
            {
              id: "a1",
              parts: [
                { text: "Checking T-1.", type: "text" },
                {
                  input: { id: "T-1" },
                  name: "lookup_ticket",
                  output: { status: "open" },
                  type: "tool",
                },
                { error: "Timed out", name: "list_notes", type: "tool" },
                { text: "T-1 is open.", type: "text" },
              ],
              role: "assistant",
              text: "Checking T-1.\nT-1 is open.",
            },
          ],
          parts: [{ kind: "text", text: "Thanks." }],
          turnId,
        },
        scope: { turnId },
        type: "delivery.consumed",
      },
    ];
    for (const [index, event] of events.entries()) {
      conversation.observe(stampTestEvent(event, index));
    }

    expect(conversation.state.messages[0]).toEqual({
      id: "d_0:imported:0",
      metadata: { historyId: "u1", imported: true, status: "complete" },
      parts: [
        { state: "done", text: "Is T-1 open?", type: "text" },
        {
          filename: "contract.pdf",
          mediaType: "application/pdf",
          size: 1024,
          type: "file",
          url: "https://example.com/contract.pdf",
        },
      ],
      role: "user",
    });
    expect(conversation.state.messages[1]).toEqual({
      id: "d_0:imported:1",
      metadata: { historyId: "a1", imported: true, status: "complete" },
      parts: [
        { state: "done", stepIndex: 0, text: "Checking T-1.", type: "text" },
        {
          callId: "d_0:imported:1:tool:1",
          input: { id: "T-1" },
          kind: "tool",
          label: "Lookup ticket",
          name: "lookup_ticket",
          output: { status: "open" },
          state: "completed",
          stepIndex: 0,
          type: "tool",
        },
        {
          callId: "d_0:imported:1:tool:2",
          error: { code: "tool_error", message: "Timed out" },
          input: {},
          kind: "tool",
          label: "List notes",
          name: "list_notes",
          state: "failed",
          stepIndex: 0,
          type: "tool",
        },
        { state: "done", stepIndex: 1, text: "T-1 is open.", type: "text" },
      ],
      role: "assistant",
    });
    expect(Object.keys(conversation.view.calls)).toEqual([]);
  });

  it("shows only the turns of the current conversation", () => {
    const exchange = (id: string, follows: string | null, ask: string): SessionEvent[] => {
      const at = { runId: `run_${id}`, turnId: `turn_${id}` };
      return [
        { data: { deliveryId: `d_${id}` }, type: "delivery.admitted" },
        {
          data: { cause: { deliveryId: `d_${id}` }, follows, turnId: at.turnId },
          scope: { turnId: at.turnId },
          type: "turn.started",
        },
        {
          data: { deliveryId: `d_${id}`, parts: [{ kind: "text", text: ask }], turnId: at.turnId },
          scope: { turnId: at.turnId },
          type: "delivery.consumed",
        },
        {
          data: { owner: { turnId: at.turnId }, runId: at.runId },
          scope: at,
          type: "model.requested",
        },
        {
          data: {
            kind: "text",
            partId: `p_${id}`,
            phase: "reply",
            runId: at.runId,
            value: `Re: ${ask}`,
          },
          scope: at,
          type: "content.completed",
        },
        { data: { outcome: "completed", runId: at.runId }, scope: at, type: "model.settled" },
        {
          data: { outcome: "completed", reply: [`p_${id}`], turnId: at.turnId },
          scope: { turnId: at.turnId },
          type: "turn.settled",
        },
      ];
    };
    const contextChange = (
      changeId: string,
      selects: null | { turnId: string },
    ): SessionEvent[] => [
      { data: { changeId, kind: selects === null ? "clear" : "rewind" }, type: "context.started" },
      {
        data: {
          changeId,
          kind: selects === null ? "clear" : "rewind",
          outcome: "completed",
          selects,
        },
        type: "context.settled",
      },
    ];
    const shown = (conversation: Conversation) =>
      conversation.state.messages.map(
        (message) =>
          `${message.role}: ${message.parts.map((part) => ("text" in part ? part.text : part.type)).join("")}`,
      );

    const conversation = observe([...exchange("1", null, "Q1"), ...exchange("2", "turn_1", "Q2")]);
    observe(contextChange("c_1", { turnId: "turn_1" }), conversation);
    expect(shown(conversation)).toEqual(["user: Q1", "assistant: Re: Q1"]);
    expect(conversation.view.turns).toHaveProperty("turn_2");

    observe(exchange("3", "turn_1", "Q2 again"), conversation);
    expect(shown(conversation)).toEqual([
      "user: Q1",
      "assistant: Re: Q1",
      "user: Q2 again",
      "assistant: Re: Q2 again",
    ]);

    observe(contextChange("c_2", null), conversation);
    conversation.setSubmissions([{ id: "local_0", message: "Q4", turnId: "turn_3" }]);
    expect(shown(conversation)).toEqual(["user: Q4"]);
    observe(exchange("4", null, "Q5"), conversation);
    expect(shown(conversation)).toEqual(["user: Q5", "assistant: Re: Q5", "user: Q4"]);
  });

  it("surfaces turn metadata on TurnObservation and EveMessageMetadata", async () => {
    const { turn } = await import("#protocol/session-projection/public-view.js");
    const conversation = observe([
      {
        data: {
          deliveryId: "d_meta",
        },
        type: "delivery.admitted",
      },
      {
        data: {
          cause: { deliveryId: "d_meta" },
          follows: null,
          metadata: { source: "dashboard", trace: 42 },
          turnId: "turn_meta",
        },
        scope: { turnId: "turn_meta" },
        type: "turn.started",
      },
      {
        data: {
          deliveryId: "d_meta",
          parts: [{ kind: "text" as const, text: "Hello with metadata" }],
          turnId: "turn_meta",
        },
        scope: { turnId: "turn_meta" },
        type: "delivery.consumed",
      },
      {
        data: { owner: { turnId: "turn_meta" }, runId: "run_meta" },
        scope: { runId: "run_meta", turnId: "turn_meta" },
        type: "model.requested",
      },
      {
        data: { kind: "text", partId: "p_meta", phase: "reply", value: "Hi back" },
        scope: { runId: "run_meta", turnId: "turn_meta" },
        type: "content.completed",
      },
      {
        data: { outcome: "completed", runId: "run_meta" },
        scope: { runId: "run_meta", turnId: "turn_meta" },
        type: "model.settled",
      },
      {
        data: { outcome: "completed", turnId: "turn_meta" },
        scope: { turnId: "turn_meta" },
        type: "turn.settled",
      },
    ]);

    expect(turn(conversation.state.view, "turn_meta")?.metadata).toEqual({
      source: "dashboard",
      trace: 42,
    });
    expect(conversation.state.messages[0]?.metadata?.turnMetadata).toEqual({
      source: "dashboard",
      trace: 42,
    });
    expect(conversation.state.messages[1]?.metadata?.turnMetadata).toEqual({
      source: "dashboard",
      trace: 42,
    });
  });
});
