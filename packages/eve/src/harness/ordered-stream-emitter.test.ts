import { describe, expect, it, vi } from "vitest";

import { createOrderedStreamEmitter } from "#harness/ordered-stream-emitter.js";
import type { SessionPublication } from "#harness/types.js";
import type { ProgressOf } from "#protocol/session-events/facts.js";

const scope = { runId: "run_1", turnId: "turn_1" } as const;

function textDelta(delta: string, partId = "part_text"): ProgressOf<"content.delta"> {
  return {
    data: { delta, kind: "text", partId },
    scope,
    type: "content.delta",
  };
}

function reasoningDelta(delta: string, partId = "part_reasoning"): ProgressOf<"content.delta"> {
  return {
    data: { delta, kind: "reasoning", partId },
    scope,
    type: "content.delta",
  };
}

function inputDelta(callId: string, delta: string): ProgressOf<"call.input"> {
  return {
    data: { callId, delta },
    scope,
    type: "call.input",
  };
}

function progressEvent(callId: string, output: string): ProgressOf<"call.progress"> {
  return {
    data: { callId, output },
    scope,
    type: "call.progress",
  };
}

describe("createOrderedStreamEmitter", () => {
  it("batches trailing deltas when the sink acknowledges writes immediately", async () => {
    vi.useFakeTimers();
    try {
      const events: SessionPublication[] = [];
      const emitter = createOrderedStreamEmitter(async (publication) => {
        events.push(publication);
      });

      await emitter.emit(inputDelta("call_1", "{"));
      for (const delta of ['"title"', ":", '"Hello"', "}"]) {
        await vi.advanceTimersByTimeAsync(8);
        await emitter.emit(inputDelta("call_1", delta));
      }
      expect(events).toEqual([inputDelta("call_1", "{")]);

      await vi.advanceTimersByTimeAsync(100);
      expect(events).toEqual([inputDelta("call_1", "{"), inputDelta("call_1", '"title":"Hello"}')]);

      await vi.advanceTimersByTimeAsync(100);
      await emitter.emit(inputDelta("call_1", " "));
      await vi.advanceTimersByTimeAsync(0);
      expect(events.at(-1)).toEqual(inputDelta("call_1", " "));
      await emitter.closeAndDrain();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes a waiting delta at a barrier or close without waiting for the interval", async () => {
    vi.useFakeTimers();
    try {
      const events: SessionPublication[] = [];
      const emitter = createOrderedStreamEmitter(async (publication) => {
        events.push(publication);
      });
      const barrier = progressEvent("call_1", "Running");

      await emitter.emit(textDelta("A"));
      await vi.advanceTimersByTimeAsync(8);
      await emitter.emit(textDelta("B"));
      await vi.advanceTimersByTimeAsync(8);
      await emitter.emit(textDelta("C"));
      await emitter.emit(barrier);
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toEqual([textDelta("A"), textDelta("BC"), barrier]);

      await emitter.emit(reasoningDelta("R"));
      await vi.advanceTimersByTimeAsync(8);
      await emitter.emit(reasoningDelta("S"));
      await vi.advanceTimersByTimeAsync(8);
      await emitter.emit(reasoningDelta("T"));
      await emitter.closeAndDrain();
      expect(events).toEqual([
        textDelta("A"),
        textDelta("BC"),
        barrier,
        reasoningDelta("R"),
        reasoningDelta("ST"),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes waiting deltas once capacity is reached", async () => {
    vi.useFakeTimers();
    try {
      const events: SessionPublication[] = [];
      const emitter = createOrderedStreamEmitter(
        async (publication) => {
          events.push(publication);
        },
        { maxPendingEvents: 3 },
      );

      await emitter.emit(textDelta("A"));
      await emitter.emit(textDelta("B"));
      await emitter.emit(textDelta("C"));
      expect(events).toEqual([textDelta("A")]);

      await emitter.emit(textDelta("D"));
      expect(events).toEqual([textDelta("A"), textDelta("BCD")]);
      await emitter.closeAndDrain();
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a failed delayed delta write to later emissions and close", async () => {
    vi.useFakeTimers();
    try {
      const writeError = new Error("durable write failed");
      const events: SessionPublication[] = [];
      const emitter = createOrderedStreamEmitter(async (publication) => {
        events.push(publication);
        if (events.length === 2) throw writeError;
      });

      await emitter.emit(textDelta("A"));
      await emitter.emit(textDelta("B"));
      await vi.advanceTimersByTimeAsync(100);

      expect(events).toEqual([textDelta("A"), textDelta("B")]);
      await expect(emitter.emit(textDelta("C"))).rejects.toBe(writeError);
      await expect(emitter.closeAndDrain()).rejects.toBe(writeError);
    } finally {
      vi.useRealTimers();
    }
  });
});
