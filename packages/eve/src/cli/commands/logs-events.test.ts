import { describe, expect, it } from "vitest";

import { encodeLine } from "#protocol/session-events/envelope.js";
import { parseSessionEventLines, unwrapWorldActorFrame } from "./logs-events.js";

const CREATED_AT = new Date("2026-06-01T12:00:00.000Z");
const WINDOW = {
  from: new Date("2026-06-01T11:59:00.000Z"),
  to: new Date("2026-06-01T12:05:00.000Z"),
};
const RUN = { createdAt: CREATED_AT, runId: "wrun_01test" };

describe("parseSessionEventLines", () => {
  it("decodes WorldActor fenced commit and progress lines alongside NDJSON", () => {
    const at1 = "2026-06-01T12:00:01.000Z";
    const at2 = "2026-06-01T12:00:02.000Z";
    const at3 = "2026-06-01T12:00:03.000Z";
    const text = [
      `0 1 ${JSON.stringify({ at: at1, facts: [{ data: { deliveryId: "d1" }, type: "delivery.admitted" }] })}`,
      `P 1 ${JSON.stringify({ $eve: "progress", progress: { data: { text: "hel" }, type: "content.delta" } })}`,
      `L 1 1 ${JSON.stringify({ at: at2, facts: [{ data: { outcome: "completed" }, type: "turn.settled" }] })}`,
      `M 2 nonce-abc`,
      `0 1 ${JSON.stringify({ at: at1, facts: [{ data: { stale: true }, type: "stale.ignored" }] })}`,
      `S 2 2`,
      `3 2 ${JSON.stringify({ at: at3, facts: [{ data: { ok: true }, type: "session.ended" }] })}`,
      `P 2 ${JSON.stringify({ progress: { data: { text: "lo" }, type: "content.delta" } })}`,
    ].join("\n");

    expect(parseSessionEventLines(text, RUN, WINDOW)).toEqual([
      {
        at: at1,
        data: { deliveryId: "d1" },
        runId: RUN.runId,
        source: "event",
        type: "delivery.admitted",
      },
      {
        at: at1,
        data: { text: "hel" },
        runId: RUN.runId,
        source: "event",
        type: "content.delta",
      },
      {
        at: at2,
        data: { outcome: "completed" },
        runId: RUN.runId,
        source: "event",
        type: "turn.settled",
      },
      {
        at: at3,
        data: { ok: true },
        runId: RUN.runId,
        source: "event",
        type: "session.ended",
      },
      {
        at: at3,
        data: { text: "lo" },
        runId: RUN.runId,
        source: "event",
        type: "content.delta",
      },
    ]);
  });

  it("decodes WorldActor out-of-band O frames without advancing maxEpoch", () => {
    const at1 = "2026-06-01T12:00:01.000Z";
    const at2 = "2026-06-01T12:00:02.000Z";
    const at3 = "2026-06-01T12:00:03.000Z";
    const at4 = "2026-06-01T12:00:04.000Z";
    const text = [
      `0 2 ${JSON.stringify({ at: at1, facts: [{ data: { id: "a" }, type: "turn.started" }] })}`,
      `O 99 ${JSON.stringify({ at: at2, facts: [{ data: { note: "high-epoch" }, type: "data.emitted" }], outOfBand: true })}`,
      `O 1 ${JSON.stringify({ at: at3, facts: [{ data: { note: "low-epoch" }, type: "data.emitted" }], outOfBand: true })}`,
      `1 2 ${JSON.stringify({ at: at4, facts: [{ data: { outcome: "completed" }, type: "turn.settled" }] })}`,
    ].join("\n");

    expect(parseSessionEventLines(text, RUN, WINDOW)).toEqual([
      { at: at1, data: { id: "a" }, runId: RUN.runId, source: "event", type: "turn.started" },
      {
        at: at2,
        data: { note: "high-epoch" },
        runId: RUN.runId,
        source: "event",
        type: "data.emitted",
      },
      {
        at: at3,
        data: { note: "low-epoch" },
        runId: RUN.runId,
        source: "event",
        type: "data.emitted",
      },
      {
        at: at4,
        data: { outcome: "completed" },
        runId: RUN.runId,
        source: "event",
        type: "turn.settled",
      },
    ]);
  });

  it("keeps decoding plain NDJSON lines and rejects pre-v27 runs", () => {
    const at = "2026-06-01T12:00:05.000Z";
    const ndjson = encodeLine({ at, facts: [{ data: { id: "x" }, type: "turn.started" }] });

    expect(parseSessionEventLines(ndjson, RUN, WINDOW)).toEqual([
      { at, data: { id: "x" }, runId: RUN.runId, source: "event", type: "turn.started" },
    ]);

    const legacy = `${JSON.stringify({ data: {}, meta: { at, id: "evt_0" }, type: "session.started" })}\n`;
    expect(parseSessionEventLines(legacy, RUN, WINDOW)).toBeUndefined();
  });

  it("unwraps 4-byte big-endian length-prefixed WorldActor frames and preserves raw bytes", () => {
    const payload = new TextEncoder().encode('0 1 {"at":"2026-06-01T12:00:00.000Z","facts":[]}');
    const framed = new Uint8Array(4 + payload.byteLength);
    new DataView(framed.buffer).setUint32(0, payload.byteLength, false);
    framed.set(payload, 4);

    expect(new TextDecoder().decode(unwrapWorldActorFrame(framed))).toBe(
      new TextDecoder().decode(payload),
    );
    expect(new TextDecoder().decode(unwrapWorldActorFrame(payload))).toBe(
      new TextDecoder().decode(payload),
    );
  });
});
