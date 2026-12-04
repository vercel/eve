import { describe, expect, it } from "vitest";

import { conversationOf } from "#client/conversation.js";
import { buildDataPublication } from "#harness/session-machine/data.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { SessionLineTooLargeError } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { eventsOfLine, linesOf } from "#protocol/session-lines.js";
import {
  emptySessionView,
  foldEvents,
  latestData,
  sessionData,
  turnData,
} from "#protocol/session-projection/public-view.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { eventsOf } from "#harness/publication.js";

const AT = "2026-12-04T00:00:00.000Z";

type AppData = {
  "session-title": { title: string };
  preamble: { text: string };
  "investigation-status": { phase: string };
};

describe("custom data events", () => {
  it("validates payload kind, id, JSON-serializability, and size", () => {
    expect(() => buildDataPublication({ kind: "   ", value: { ok: true } })).toThrow(TypeError);
    expect(() =>
      buildDataPublication({ kind: "title", value: { ok: true }, options: { id: "" } }),
    ).toThrow(TypeError);
    expect(() => buildDataPublication({ kind: "title", value: undefined as never })).toThrow(
      TypeError,
    );
    expect(() =>
      buildDataPublication({ kind: "title", value: "x".repeat(1024 * 1024 + 16) }),
    ).toThrow(SessionLineTooLargeError);
  });

  it("emits schema-valid CommitLine and ProgressLine records that pass the stream checker", () => {
    const durable = buildDataPublication({
      kind: "session-title",
      value: { title: "Hello" },
      options: { id: "current" },
    });
    const transient = buildDataPublication({
      kind: "investigation-status",
      value: { phase: "scanning" },
      options: { transient: true },
      scope: { turnId: "turn_0" },
    });

    const lines = [
      ...linesOf([{ type: "session.started", data: {} }], AT),
      ...linesOf(eventsOf(durable), AT),
      ...linesOf(eventsOf(transient), AT),
    ];

    const checker = createStreamChecker({ validate: schemaViolation });
    lines.forEach((line, position) => {
      expect(checker.check(line, position)).toEqual([]);
    });
  });

  it("reconciles id-keyed durable data latest-wins, ignores transient data, and projects turn-scoped data inline into messages", () => {
    const turnScope = { turnId: "turn_0" };
    const runScope = { runId: "run_0", turnId: "turn_0" };
    const rawLines = [
      ...linesOf([{ type: "session.started", data: {} }], AT),
      ...linesOf(
        eventsOf(
          buildDataPublication({
            kind: "session-title",
            value: { title: "Draft title" },
            options: { id: "current" },
          }),
        ),
        AT,
      ),
      ...linesOf(
        [
          { type: "delivery.admitted", data: { deliveryId: "d_0" } },
          {
            type: "turn.started",
            scope: turnScope,
            data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
          },
          {
            type: "delivery.consumed",
            data: { deliveryId: "d_0", parts: [{ kind: "text", text: "Hi" }], turnId: "turn_0" },
          },
          { type: "model.requested", scope: runScope, data: { owner: turnScope, runId: "run_0" } },
        ],
        AT,
      ),
      ...linesOf(
        eventsOf(
          buildDataPublication({
            kind: "preamble",
            value: { text: "Looking into it..." },
            options: { id: "p1" },
            scope: turnScope,
          }),
        ),
        AT,
      ),
      ...linesOf(
        eventsOf(
          buildDataPublication({
            kind: "investigation-status",
            value: { phase: "searching" },
            options: { transient: true },
            scope: turnScope,
          }),
        ),
        AT,
      ),
      ...linesOf(
        eventsOf(
          buildDataPublication({
            kind: "preamble",
            value: { text: "Checked 3 files." },
            options: { id: "p1" },
            scope: turnScope,
          }),
        ),
        AT,
      ),
      ...linesOf(
        eventsOf(
          buildDataPublication({
            kind: "session-title",
            value: { title: "Final title" },
            options: { id: "current" },
          }),
        ),
        AT,
      ),
      ...linesOf(
        [
          {
            type: "content.completed",
            scope: runScope,
            data: {
              kind: "text",
              partId: "part_0",
              phase: "reply",
              runId: "run_0",
              value: "Done.",
            },
          },
          {
            type: "model.settled",
            scope: runScope,
            data: { outcome: "completed", runId: "run_0" },
          },
          {
            type: "turn.settled",
            scope: turnScope,
            data: { outcome: "completed", reply: ["part_0"], turnId: "turn_0" },
          },
          {
            type: "delivery.settled",
            data: { deliveryId: "d_0", outcome: "handled", turnId: "turn_0" },
          },
        ],
        AT,
      ),
    ];

    const streamEvents: SessionStreamEvent[] = rawLines.flatMap((line, index) =>
      eventsOfLine(line, index, AT),
    );

    const view = foldEvents(emptySessionView(), streamEvents);
    expect(latestData<AppData, "session-title">(view, "session-title")).toEqual({
      title: "Final title",
    });
    expect(sessionData<AppData, "session-title">(view, "session-title")).toHaveLength(1);
    expect(sessionData<AppData, "investigation-status">(view, "investigation-status")).toEqual([]);
    expect(turnData<AppData, "preamble">(view, "turn_0", "preamble")).toMatchObject([
      { id: "p1", kind: "preamble", turnId: "turn_0", value: { text: "Checked 3 files." } },
    ]);

    const conversation = conversationOf(streamEvents);
    const assistant = conversation.messages.find((message) => message.role === "assistant");
    expect(assistant).toBeDefined();
    const dataParts = assistant!.parts.filter((part) => part.type === "data");
    expect(dataParts).toEqual([
      {
        id: "p1",
        kind: "preamble",
        stepIndex: 0,
        type: "data",
        value: { text: "Checked 3 files." },
      },
    ]);
  });
});
