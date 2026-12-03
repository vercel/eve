import { describe, expect, it } from "vitest";

import { transcriptOf } from "#client/transcript.js";
import { stampTestEvent } from "#internal/testing/events.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { UserPart } from "#protocol/session-events/envelope.js";

const TURN = "turn_0";
let deliveries = 0;
let parts = 0;

function received(message: string | readonly UserPart[]): SessionEvent {
  deliveries += 1;
  return {
    data: {
      deliveryId: `delivery_${deliveries}`,
      parts: typeof message === "string" ? [{ kind: "text", text: message }] : message,
      turnId: TURN,
    },
    type: "delivery.consumed",
  };
}

function content(
  value: string,
  options: { readonly kind?: string; readonly phase?: string; readonly interrupted?: true } = {},
): SessionEvent {
  parts += 1;
  const data: {
    kind: string;
    partId: string;
    phase: string;
    runId: string;
    value: string;
    interrupted?: true;
  } = {
    kind: options.kind ?? "text",
    partId: `part_${parts}`,
    phase: options.phase ?? "reply",
    runId: "run_0",
    value,
  };
  if (options.interrupted !== undefined) data.interrupted = options.interrupted;
  return { data, scope: { turnId: TURN }, type: "content.completed" };
}

function cleared(): SessionEvent {
  return {
    data: { changeId: "change_0", kind: "clear", outcome: "completed", selects: null },
    type: "context.settled",
  };
}

const stranded = { code: "session_stranded", message: "ended" };

function strandedReset(): SessionEvent[] {
  return [
    { data: { deliveryId: "reset_0", source: { control: "reset" } }, type: "delivery.admitted" },
    {
      data: { cause: { deliveryId: "reset_0" }, error: stranded, outcome: "failed" },
      type: "session.ended",
    },
  ];
}

function strandedByMessage(): SessionEvent {
  return {
    data: { cause: { policy: "stranded-message" }, error: stranded, outcome: "failed" },
    type: "session.ended",
  };
}

function line(at: number, events: readonly SessionEvent[]) {
  return events.map((event, index) => ({
    ...event,
    meta: {
      at: new Date(Date.UTC(2026, 0, 1) + at).toISOString(),
      endOfLine: index === events.length - 1,
      position: { index, line: at },
    },
  }));
}

function importing(
  history: readonly {
    readonly id?: string;
    readonly role: "user" | "assistant";
    readonly text: string;
  }[],
  message: string,
): SessionEvent {
  const event = received(message);
  return { ...event, data: { ...event.data, history } } as SessionEvent;
}

function reduce(events: readonly SessionEvent[], options?: { readonly maxMessages?: number }) {
  return transcriptOf(
    events.map((event, index) => stampTestEvent(event, index)),
    options,
  );
}

describe("transcriptOf", () => {
  it("keeps user text and completed reply text, oldest first", () => {
    expect(
      reduce([
        { data: {}, type: "session.started" },
        received([
          { kind: "text", text: "Alice shares the venue list." },
          { filename: "venues.pdf", kind: "file", mediaType: "application/pdf" },
        ]),
        content("Compare capacity.", { kind: "reasoning" }),
        content("Checking the venues.", { phase: "narration" }),
        content("The second venue seats everyone."),
        content("Booking it", { interrupted: true }),
      ]).messages,
    ).toEqual([
      { role: "user", text: "Alice shares the venue list." },
      { role: "assistant", text: "The second venue seats everyone." },
    ]);
  });

  it("starts over at a clear and at a reset that ended a stranded session", () => {
    expect(
      reduce([
        received("Alice asks about the budget."),
        cleared(),
        received("Bob asks about the schedule."),
      ]).messages,
    ).toEqual([{ role: "user", text: "Bob asks about the schedule." }]);

    expect(reduce([received("Bob asks about the schedule."), ...strandedReset()]).messages).toEqual(
      [],
    );
    expect(
      reduce([received("Bob asks about the schedule."), strandedByMessage()]).messages,
    ).toHaveLength(1);
  });

  it("keeps only the newest maxMessages", () => {
    const events = Array.from({ length: 5 }, (_, index) => received(`Note ${index}`));
    expect(reduce(events, { maxMessages: 2 }).messages).toEqual([
      { role: "user", text: "Note 3" },
      { role: "user", text: "Note 4" },
    ]);
  });

  it.each([0, -1, 1.5])("rejects maxMessages %s", (maxMessages) => {
    expect(() => transcriptOf([], { maxMessages })).toThrow(
      `"maxMessages" must be a positive integer; received ${maxMessages}.`,
    );
  });
  it("reads imported history before what its line's deliveries sent, as the model does", () => {
    const events = [
      ...line(0, [
        importing(
          [
            { id: "app-1", role: "user", text: "Earlier question" },
            { role: "assistant", text: "Earlier answer" },
          ],
          "Deploy it.",
        ),
        importing([{ role: "user", text: "Bob's note" }], "Use staging."),
      ]),
      ...line(1, [content("Done.")]),
      ...line(2, [importing([{ role: "user", text: "Carol's note" }], "Ship it.")]),
    ];
    expect(transcriptOf(events).messages).toEqual([
      { role: "user", text: "Earlier question" },
      { role: "assistant", text: "Earlier answer" },
      { role: "user", text: "Bob's note" },
      { role: "user", text: "Deploy it." },
      { role: "user", text: "Use staging." },
      { role: "assistant", text: "Done." },
      { role: "user", text: "Carol's note" },
      { role: "user", text: "Ship it." },
    ]);
  });

  it("keeps only the turns the selected conversation follows back", () => {
    const exchange = (turnId: string, follows: string | null, ask: string, answer: string) =>
      [
        { data: { cause: { deliveryId: `d_${turnId}` }, follows, turnId }, type: "turn.started" },
        {
          data: { deliveryId: `d_${turnId}`, parts: [{ kind: "text", text: ask }], turnId },
          type: "delivery.consumed",
        },
        {
          data: {
            kind: "text",
            partId: `p_${turnId}`,
            phase: "reply",
            runId: `r_${turnId}`,
            value: answer,
          },
          scope: { runId: `r_${turnId}`, turnId },
          type: "content.completed",
        },
      ] as SessionEvent[];
    const selecting = (turnId: string): SessionEvent => ({
      data: { changeId: "change_1", kind: "rewind", outcome: "completed", selects: { turnId } },
      type: "context.settled",
    });
    const original = [...exchange("t1", null, "Q1", "A1"), ...exchange("t2", "t1", "Q2", "A2")];

    expect(reduce([...original, selecting("t1")]).messages).toEqual([
      { role: "user", text: "Q1" },
      { role: "assistant", text: "A1" },
    ]);
    expect(
      reduce([...original, selecting("t1"), ...exchange("t3", "t1", "Q2 again", "A3")]).messages,
    ).toEqual([
      { role: "user", text: "Q1" },
      { role: "assistant", text: "A1" },
      { role: "user", text: "Q2 again" },
      { role: "assistant", text: "A3" },
    ]);
    expect(reduce([...original, ...exchange("t3", "t1", "Q2 again", "A3")]).messages).toEqual([
      { role: "user", text: "Q1" },
      { role: "assistant", text: "A1" },
      { role: "user", text: "Q2 again" },
      { role: "assistant", text: "A3" },
    ]);
    expect(
      reduce([
        ...original,
        {
          ...selecting("t1"),
          data: { changeId: "c", kind: "rewind", outcome: "failed" },
        } as SessionEvent,
      ]).messages,
    ).toHaveLength(4);
  });

  it("leaves out completed reply text from an abandoned model run", () => {
    expect(
      reduce([
        received("Alice asks for the weekly summary."),
        {
          data: {
            kind: "text",
            partId: "part_abandoned",
            phase: "reply",
            runId: "run_0",
            value: "Draft summary.",
          },
          scope: { runId: "run_0", turnId: TURN },
          type: "content.completed",
        },
        {
          data: { outcome: "abandoned", runId: "run_0" },
          scope: { runId: "run_0", turnId: TURN },
          type: "model.settled",
        },
        {
          data: {
            kind: "text",
            partId: "part_kept",
            phase: "reply",
            runId: "run_1",
            value: "Final summary.",
          },
          scope: { runId: "run_1", turnId: TURN },
          type: "content.completed",
        },
        {
          data: { outcome: "completed", runId: "run_1" },
          scope: { runId: "run_1", turnId: TURN },
          type: "model.settled",
        },
      ]).messages,
    ).toEqual([
      { role: "user", text: "Alice asks for the weekly summary." },
      { role: "assistant", text: "Final summary." },
    ]);
  });
});
