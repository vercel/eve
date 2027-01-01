import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import {
  abandonInstrumentationState,
  instrumentationStateSlot,
  isInstrumentationStateAbandoned,
  preserveSerializedInstrumentationState,
  releaseAllInstrumentationAttemptState,
  releaseAllInstrumentationState,
} from "#instrumentation/state.js";

describe("instrumentation state", () => {
  it("survives a serialized step boundary", async () => {
    const context = new ContextContainer();
    instrumentationStateSlot("sink", "model:1", { attemptId: "attempt-1" }, context).set({
      rowId: "row-1",
    });
    const restored = await deserializeContext(await serializeContext(context));
    expect(instrumentationStateSlot("sink", "model:1", {}, restored).get()).toEqual({
      rowId: "row-1",
    });
  });

  it("isolates providers and operations", () => {
    const context = new ContextContainer();
    instrumentationStateSlot("a", "turn:1", {}, context).set("a-1");
    instrumentationStateSlot("b", "turn:1", {}, context).set("b-1");
    instrumentationStateSlot("a", "turn:2", {}, context).set("a-2");
    expect(instrumentationStateSlot("a", "turn:1", {}, context).get()).toBe("a-1");
    expect(instrumentationStateSlot("b", "turn:1", {}, context).get()).toBe("b-1");
    expect(instrumentationStateSlot("a", "turn:2", {}, context).get()).toBe("a-2");
  });

  it("rejects values that cannot survive serialization", () => {
    const context = new ContextContainer();
    expect(() =>
      instrumentationStateSlot("sink", "turn:1", {}, context).set(new Date() as never),
    ).toThrow(TypeError);
  });

  it("revokes late reads and writes", () => {
    const context = new ContextContainer();
    const lease = instrumentationStateSlot("sink", "turn:1", {}, context);
    lease.set("before");
    lease.revoke();
    lease.set("after");
    expect(lease.get()).toBeUndefined();
    expect(instrumentationStateSlot("sink", "turn:1", {}, context).get()).toBe("before");
  });

  it("does not expose mutable durable state through a retained read", () => {
    const context = new ContextContainer();
    const original = { nested: { count: 1 } };
    const lease = instrumentationStateSlot("sink", "turn:1", {}, context);
    lease.set(original);
    original.nested.count = 2;

    const retained = lease.get() as { nested: { count: number } };
    lease.revoke();

    expect(Object.isFrozen(retained)).toBe(true);
    expect(Object.isFrozen(retained.nested)).toBe(true);
    expect(Reflect.set(retained.nested, "count", 3)).toBe(false);
    expect(instrumentationStateSlot("sink", "turn:1", {}, context).get()).toEqual({
      nested: { count: 1 },
    });
  });

  it("releases exact and attempt-owned state", () => {
    const context = new ContextContainer();
    instrumentationStateSlot("sink", "model:1", { attemptId: "attempt-1" }, context).set("one");
    instrumentationStateSlot("sink", "model:2", { attemptId: "attempt-2" }, context).set("two");
    releaseAllInstrumentationState("model:2", context);
    releaseAllInstrumentationAttemptState("attempt-1", context);
    expect(instrumentationStateSlot("sink", "model:1", {}, context).get()).toBeUndefined();
    expect(instrumentationStateSlot("sink", "model:2", {}, context).get()).toBeUndefined();
  });

  it("preserves state from a discarded step", () => {
    expect(
      preserveSerializedInstrumentationState(
        { authored: "original" },
        {
          "eve.harness.instrumentationState": { state: true },
        },
      ),
    ).toEqual({
      authored: "original",
      "eve.harness.instrumentationState": { state: true },
    });
  });

  it("persists abandonment across serialization", async () => {
    const context = new ContextContainer();
    abandonInstrumentationState("sink", "model:1", { attemptId: "attempt-1" }, context);
    const restored = await deserializeContext(await serializeContext(context));
    expect(isInstrumentationStateAbandoned("sink", "model:1", restored)).toBe(true);
  });

  it("reuses deeply frozen state values by reference across serialization", async () => {
    const frozenValue = Object.freeze({ nested: Object.freeze({ count: 1 }) });
    const restored = await deserializeContext(
      Object.freeze({
        "eve.harness.instrumentationState": Object.freeze({
          "sink\0model:1": Object.freeze({ value: frozenValue }),
        }),
      }),
    );
    expect(instrumentationStateSlot("sink", "model:1", {}, restored).get()).toBe(frozenValue);
    const serialized = serializeContext(restored) as Record<
      string,
      Record<string, { value?: unknown }>
    >;
    expect(serialized["eve.harness.instrumentationState"]?.["sink\0model:1"]?.value).toBe(
      frozenValue,
    );
  });
});
