import { describe, expect, it } from "vitest";

import { GenerationSteering } from "#harness/generation-steering.js";
import type { SessionEvent } from "#protocol/session-event.js";

function steeredAfter(event: SessionEvent): boolean {
  const steering = new AbortController();
  const generation = new GenerationSteering({ steeringSignal: steering.signal });
  generation.begin();
  generation.beforeEvent(event);
  steering.abort();
  generation.dispose();
  return generation.interrupted;
}

describe("GenerationSteering", () => {
  it("cuts a generation that has published nothing a reader keeps", () => {
    expect(
      steeredAfter({
        data: { delta: "Thinking", kind: "reasoning", partId: "r" },
        type: "content.delta",
      }),
    ).toBe(true);
  });

  it("keeps a generation streaming a tool call's input", () => {
    expect(
      steeredAfter({ data: { callId: "call_0", delta: '{"contents":' }, type: "call.input" }),
    ).toBe(false);
  });

  it("cuts a replacement attempt after an earlier attempt only streamed tool call input", () => {
    const steering = new AbortController();
    const generation = new GenerationSteering({ steeringSignal: steering.signal });
    generation.begin();
    generation.beforeEvent({
      data: { callId: "call_0", delta: '{"contents":' },
      type: "call.input",
    });
    generation.begin();
    steering.abort();
    generation.dispose();
    expect(generation.interrupted).toBe(true);
  });

  it("interrupts immediately when discarding an attempt that streamed tool call input after steering arrived", () => {
    const steering = new AbortController();
    const generation = new GenerationSteering({ steeringSignal: steering.signal });
    generation.begin();
    generation.beforeEvent({
      data: { callId: "call_0", delta: '{"contents":' },
      type: "call.input",
    });
    steering.abort();
    expect(generation.interrupted).toBe(false);
    expect(() => generation.discardAttempt()).toThrow("Model generation superseded by steering.");
    expect(generation.interrupted).toBe(true);
    generation.dispose();
  });

  it("keeps a replacement attempt when an earlier attempt streamed assistant text", () => {
    const steering = new AbortController();
    const generation = new GenerationSteering({ steeringSignal: steering.signal });
    generation.begin();
    generation.beforeEvent({
      data: { delta: "Hello", kind: "text", partId: "t" },
      type: "content.delta",
    });
    generation.beforeEvent({
      data: { callId: "call_0", delta: '{"contents":' },
      type: "call.input",
    });
    steering.abort();
    expect(() => generation.discardAttempt()).not.toThrow();
    expect(() => generation.begin()).not.toThrow();
    generation.dispose();
    expect(generation.interrupted).toBe(false);
  });
});
