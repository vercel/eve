import { describe, expect, expectTypeOf, it } from "vitest";

import type {
  UseEveAgentOptions,
  UseEveAgentReturn,
} from "#client/frameworks/react/use-eve-agent.js";
import type { UseEveAgentReturn as VueUseEveAgentReturn } from "#client/frameworks/vue/use-eve-agent.js";
import type { UseEveAgentReturn as SolidUseEveAgentReturn } from "#client/frameworks/solid/use-eve-agent.js";
import type { UseEveAgentReturn as SvelteUseEveAgentReturn } from "#client/frameworks/svelte/use-eve-agent.js";
import type { EveDataPart } from "#client/message-types.js";
import { conversationOf } from "#client/conversation.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import { SESSION_PROJECTION_STATE_KEY, storedProjection } from "#harness/session-machine/view.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { SessionLineTooLargeError } from "#protocol/session-events/envelope.js";
import { validateCustomDataPayload } from "#protocol/session-events/families/data.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { eventsOfLine, linesOf } from "#protocol/session-lines.js";
import {
  copyView,
  emptySessionView as emptyTables,
  foldLine,
} from "#protocol/session-projection/fold.js";
import {
  data,
  emptySessionView,
  foldEvents,
  latestData,
} from "#protocol/session-projection/public-view.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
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
    expect(() => validateCustomDataPayload("   ", { ok: true })).toThrow(TypeError);
    expect(() => validateCustomDataPayload("title", { ok: true }, { id: "" })).toThrow(TypeError);
    expect(() => validateCustomDataPayload("title", undefined as never)).toThrow(TypeError);
    expect(() => validateCustomDataPayload("title", "x".repeat(1024 * 1024 + 16))).toThrow(
      new RegExp(`limit is ${1024 * 1024}\\.`),
    );
    expect(() => validateCustomDataPayload("x".repeat(1024 * 1024), { ok: true })).toThrow(
      SessionLineTooLargeError,
    );
  });

  it("reconciles id-keyed durable data latest-wins, passes stream checks, and filters abandoned runs from messages", () => {
    const turnScope = { turnId: "turn_0" };
    const runScope = { runId: "run_0", turnId: "turn_0" };
    const rawLines = [
      ...linesOf([{ type: "session.started", data: {} }], AT),
      ...linesOf(
        eventsOf(
          commitDataFact(
            validateCustomDataPayload("session-title", { title: "Draft title" }, { id: "current" }),
          ),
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
          commitDataFact(
            validateCustomDataPayload("preamble", { text: "Looking into it..." }, { id: "p1" }),
            turnScope,
          ),
        ),
        AT,
      ),
      ...linesOf(
        eventsOf(
          commitDataFact(
            validateCustomDataPayload("preamble", { text: "Checked 3 files." }, { id: "p1" }),
            turnScope,
          ),
        ),
        AT,
      ),
      ...linesOf(
        eventsOf(
          commitDataFact(
            validateCustomDataPayload("session-title", { title: "Final title" }, { id: "current" }),
          ),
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

    const checker = createStreamChecker({ validate: schemaViolation });
    rawLines.forEach((line, index) => {
      expect(checker.check(line, index)).toEqual([]);
    });

    const streamEvents: SessionStreamEvent[] = rawLines.flatMap((line, index) =>
      eventsOfLine(line, index, AT),
    );

    const view = foldEvents(emptySessionView(), streamEvents);
    expect(latestData<AppData, "session-title">(view, "session-title")).toEqual({
      title: "Final title",
    });
    expect(data<AppData, "session-title">(view, { kind: "session-title" })).toHaveLength(1);
    expect(data<AppData, "investigation-status">(view, { kind: "investigation-status" })).toEqual(
      [],
    );
    expect(data<AppData, "preamble">(view, { kind: "preamble", turnId: "turn_0" })).toMatchObject([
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

    const abandonedLines = [
      ...linesOf(
        [
          { type: "session.started", data: {} },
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
          {
            type: "model.requested",
            scope: { runId: "run_abandoned", turnId: "turn_0" },
            data: { owner: turnScope, runId: "run_abandoned" },
          },
          {
            type: "data.emitted",
            scope: { runId: "run_abandoned", turnId: "turn_0" },
            data: { kind: "preamble", value: { text: "Stale retry" } },
          },
          {
            type: "model.settled",
            scope: { runId: "run_abandoned", turnId: "turn_0" },
            data: { outcome: "abandoned", runId: "run_abandoned" },
          },
          {
            type: "model.requested",
            scope: { runId: "run_kept", turnId: "turn_0" },
            data: { owner: turnScope, runId: "run_kept" },
          },
          {
            type: "data.emitted",
            scope: { runId: "run_kept", turnId: "turn_0" },
            data: { kind: "preamble", value: { text: "Kept run" } },
          },
        ],
        AT,
      ),
    ];
    const abandonedAssistant = conversationOf(
      abandonedLines.flatMap((line, index) => eventsOfLine(line, index, AT)),
    ).messages.find((message) => message.role === "assistant");
    expect(abandonedAssistant?.parts.filter((part) => part.type === "data")).toEqual([
      { kind: "preamble", stepIndex: 1, type: "data", value: { text: "Kept run" } },
    ]);
  });

  it("handles pre-change handed-off projections without a data field", () => {
    const legacyView = { ...emptyTables() };
    delete (legacyView as { data?: unknown }).data;

    const projection = storedProjection({
      [SESSION_PROJECTION_STATE_KEY]: { counters: {}, view: legacyView },
    });
    expect(projection.view.data).toEqual([]);

    const copied = copyView(legacyView);
    expect(copied.data).toEqual([]);

    foldLine(legacyView, { at: AT, facts: [{ type: "session.started", data: {} }] }, 0);
    foldLine(
      legacyView,
      {
        at: AT,
        facts: [
          {
            type: "data.emitted",
            data: { id: "current", kind: "session-title", value: { title: "Recovered" } },
          },
        ],
      },
      1,
    );
    const snap = snapshotOf(legacyView);
    expect(latestData(snap, "session-title")).toEqual({ title: "Recovered" });
  });

  it("prunes past-turn, unkeyed, and oversized data rows under operational retention", () => {
    const view = emptyTables();
    const lines = [
      { at: AT, facts: [{ type: "session.started", data: {} }] },
      {
        at: AT,
        facts: [
          {
            type: "turn.started",
            scope: { turnId: "turn_0" },
            data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
          },
          {
            type: "data.emitted",
            scope: { turnId: "turn_0" },
            data: { id: "p0", kind: "preamble", value: { text: "Turn 0" } },
          },
          {
            type: "data.emitted",
            data: { id: "current", kind: "session-title", value: { title: "Keep me" } },
          },
          {
            type: "data.emitted",
            data: { kind: "unkeyed-log", value: { msg: "Drop me" } },
          },
          {
            type: "data.emitted",
            data: { id: "huge", kind: "blob", value: "x".repeat(20_000) },
          },
          {
            type: "turn.settled",
            scope: { turnId: "turn_0" },
            data: { outcome: "completed", reply: [], turnId: "turn_0" },
          },
        ],
      },
      {
        at: AT,
        facts: [
          {
            type: "turn.started",
            scope: { turnId: "turn_1" },
            data: { cause: { deliveryId: "d_1" }, follows: "turn_0", turnId: "turn_1" },
          },
        ],
      },
      {
        at: AT,
        facts: [
          {
            type: "data.emitted",
            scope: { turnId: "turn_1" },
            data: { id: "p1", kind: "preamble", value: { text: "Turn 1" } },
          },
        ],
      },
    ];
    lines.forEach((line, pos) => foldLine(view, line, pos, { retention: "operational" }));

    expect(view.data.map((row) => ({ id: row.id, kind: row.kind, turnId: row.turnId }))).toEqual([
      { id: "current", kind: "session-title", turnId: undefined },
      { id: "p1", kind: "preamble", turnId: "turn_1" },
    ]);

    for (let i = 0; i < 80; i += 1) {
      foldLine(
        view,
        {
          at: AT,
          facts: [
            { type: "data.emitted", data: { id: `k_${i}`, kind: "tag", value: i } },
            {
              type: "data.emitted",
              scope: { turnId: "turn_1" },
              data: { kind: "turn-log", value: i },
            },
          ],
        },
        lines.length + i,
        { retention: "operational" },
      );
    }
    foldLine(
      view,
      {
        at: AT,
        facts: [
          {
            type: "turn.settled",
            scope: { turnId: "turn_1" },
            data: { outcome: "completed", reply: [], turnId: "turn_1" },
          },
        ],
      },
      lines.length + 80,
      { retention: "operational" },
    );
    const retainedSessionRows = view.data.filter((row) => row.turnId === undefined);
    expect(retainedSessionRows).toHaveLength(64);
    expect(retainedSessionRows[0]?.id).toBe("k_16");
    expect(retainedSessionRows.at(-1)?.id).toBe("k_79");
    const retainedTurnRows = view.data.filter((row) => row.turnId === "turn_1");
    expect(retainedTurnRows).toHaveLength(64);
    expect(retainedTurnRows[0]?.value).toBe(16);
    expect(retainedTurnRows.at(-1)?.value).toBe(79);
  });

  it("narrows data<TData>() as a discriminated union and filters latestData by turnId and id", () => {
    const view = foldEvents(
      emptySessionView(),
      (
        [
          {
            at: AT,
            facts: [
              { type: "session.started", data: {} },
              {
                type: "turn.started",
                scope: { turnId: "turn_0" },
                data: { cause: { deliveryId: "d_0" }, turnId: "turn_0" },
              },
              {
                type: "data.emitted",
                scope: { turnId: "turn_0" },
                data: { id: "a", kind: "preamble", value: { text: "T0 A" } },
              },
              {
                type: "data.emitted",
                scope: { turnId: "turn_0" },
                data: { id: "b", kind: "preamble", value: { text: "T0 B" } },
              },
              {
                type: "data.emitted",
                data: { id: "current", kind: "session-title", value: { title: "Title" } },
              },
              {
                type: "turn.settled",
                scope: { turnId: "turn_0" },
                data: { outcome: "completed", reply: [], turnId: "turn_0" },
              },
            ],
          },
          {
            at: AT,
            facts: [
              {
                type: "turn.started",
                scope: { turnId: "turn_1" },
                data: { cause: { deliveryId: "d_1" }, follows: "turn_0", turnId: "turn_1" },
              },
              {
                type: "data.emitted",
                scope: { turnId: "turn_1" },
                data: { id: "a", kind: "preamble", value: { text: "T1 A" } },
              },
            ],
          },
        ] as const
      ).flatMap((line, pos) => eventsOfLine(line, pos, "s_0")),
    );

    const rows = data<AppData>(view);
    expect(rows[0]?.timing).toEqual({ startedAt: AT, endedAt: AT });
    const summaries: string[] = [];
    for (const row of rows) {
      if (row.kind === "session-title") {
        expectTypeOf(row.value).toEqualTypeOf<{ title: string }>();
        summaries.push(`title:${row.value.title}`);
      } else if (row.kind === "preamble") {
        expectTypeOf(row.value).toEqualTypeOf<{ text: string }>();
        summaries.push(`preamble:${row.value.text}`);
      } else {
        expectTypeOf(row.value).toEqualTypeOf<{ phase: string }>();
        summaries.push(`status:${row.value.phase}`);
      }
    }
    expect(summaries).toEqual(["preamble:T0 A", "preamble:T0 B", "title:Title", "preamble:T1 A"]);

    expect(latestData<AppData, "preamble">(view, "preamble")).toEqual({ text: "T1 A" });
    expect(latestData<AppData, "preamble">(view, "preamble", { turnId: "turn_0" })).toEqual({
      text: "T0 B",
    });
    expect(latestData<AppData, "preamble">(view, "preamble", { id: "a" })).toEqual({
      text: "T1 A",
    });
    expect(
      latestData<AppData, "preamble">(view, "preamble", { turnId: "turn_0", id: "a" }),
    ).toEqual({ text: "T0 A" });
    expect(
      latestData<AppData, "preamble">(view, "preamble", { turnId: "turn_1", id: "b" }),
    ).toBeUndefined();
  });

  it("narrows EveDataPart and useEveAgent<TData> message parts as discriminated unions", () => {
    type ReactPart = UseEveAgentReturn<AppData>["messages"][number]["parts"][number];
    type ReactDataPart = Extract<ReactPart, { type: "data" }>;
    expectTypeOf<ReactDataPart>().toEqualTypeOf<EveDataPart<AppData>>();

    type VuePart = ReturnType<VueUseEveAgentReturn<AppData>["messages"]["value"]["at"]>;
    type VueDataPart = Extract<NonNullable<VuePart>["parts"][number], { type: "data" }>;
    expectTypeOf<VueDataPart>().toEqualTypeOf<EveDataPart<AppData>>();

    type SolidPart = ReturnType<
      SolidUseEveAgentReturn<AppData>["messages"]
    >[number]["parts"][number];
    type SolidDataPart = Extract<SolidPart, { type: "data" }>;
    expectTypeOf<SolidDataPart>().toEqualTypeOf<EveDataPart<AppData>>();

    type SveltePart = SvelteUseEveAgentReturn<AppData>["messages"][number]["parts"][number];
    type SvelteDataPart = Extract<SveltePart, { type: "data" }>;
    expectTypeOf<SvelteDataPart>().toEqualTypeOf<EveDataPart<AppData>>();

    type OnFinishPart = Parameters<
      NonNullable<UseEveAgentOptions<AppData>["onFinish"]>
    >[0]["messages"][number]["parts"][number];
    type OnFinishDataPart = Extract<OnFinishPart, { type: "data" }>;
    expectTypeOf<OnFinishDataPart>().toEqualTypeOf<EveDataPart<AppData>>();

    const inspectPart = (part: ReactPart): string | undefined => {
      if (part.type !== "data") return undefined;
      if (part.kind === "session-title") return part.value.title;
      if (part.kind === "preamble") return part.value.text;
      return part.value.phase;
    };
    expect(inspectPart({ type: "data", kind: "session-title", value: { title: "Hi" } })).toBe("Hi");
  });
});
