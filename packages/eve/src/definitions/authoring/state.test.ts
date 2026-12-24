import { describe, expect, it } from "vitest";

import { defineState } from "#definitions/authoring/state.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";

function runInContext<T>(fn: () => T): T {
  return contextStorage.run(new ContextContainer(), fn);
}

describe("defineState", () => {
  it("get() throws outside ALS", () => {
    const counter = defineState("test.get.throws", () => ({ count: 0 }));

    expect(() => counter.get()).toThrow(/No active eve context/);
  });

  it("rejects names using the reserved eve. prefix", () => {
    expect(() => defineState("eve.channel", () => null)).toThrow(/reserved/);
    expect(() => defineState("eve.budget", () => ({ count: 0 }))).toThrow(/reserved/);
    expect(() => defineState("eve:mount.v1:extensions%2Fcrm:requests", () => 0)).toThrow(
      /reserved/,
    );
  });

  it("get() returns initial() on first read inside ALS", () => {
    const counter = defineState("test.get.initial", () => ({ count: 0 }));

    runInContext(() => {
      expect(counter.get()).toEqual({ count: 0 });
    });
  });

  it("update() applies a function to the current value", () => {
    const counter = defineState("test.update.apply", () => ({ count: 0 }));

    runInContext(() => {
      counter.update((s) => ({ count: s.count + 1 }));
      counter.update((s) => ({ count: s.count + 1 }));
      expect(counter.get()).toEqual({ count: 2 });
    });
  });

  it("update() throws outside ALS", () => {
    const counter = defineState("test.update.throws", () => ({ count: 0 }));

    expect(() => counter.update((s) => ({ count: s.count + 1 }))).toThrow(/No active eve context/);
  });

  it("separate handles with different names are independent", () => {
    const a = defineState("test.independent.a2", () => ({ value: "a" }));
    const b = defineState("test.independent.b2", () => ({ value: "b" }));

    runInContext(() => {
      a.update(() => ({ value: "aa" }));
      expect(a.get()).toEqual({ value: "aa" });
      expect(b.get()).toEqual({ value: "b" });
    });
  });

  it("lazily thaws frozen durable state on get() or update() while leaving untouched slots shared", async () => {
    const readFirst = defineState("test.frozen.touched", () => ({ items: [] as string[] }));
    const updateFirst = defineState("test.frozen.updated", () => ({ items: [] as string[] }));
    defineState("test.frozen.untouched", () => ({ items: [] as string[] }));
    const frozenTouched = Object.freeze({ items: Object.freeze(["a"]) });
    const frozenUpdated = Object.freeze({ items: Object.freeze(["x"]) });
    const frozenUntouched = Object.freeze({ items: Object.freeze(["keep"]) });
    const restored = await deserializeContext(
      Object.freeze({
        "test.frozen.touched": frozenTouched,
        "test.frozen.updated": frozenUpdated,
        "test.frozen.untouched": frozenUntouched,
      }),
    );

    contextStorage.run(restored, () => {
      const value = readFirst.get();
      value.items.push("b");
      updateFirst.update((current) => {
        current.items.push("y");
        return current;
      });
    });

    const serialized = serializeContext(restored);
    expect(serialized["test.frozen.touched"]).toEqual({ items: ["a", "b"] });
    expect(serialized["test.frozen.updated"]).toEqual({ items: ["x", "y"] });
    expect(frozenTouched).toEqual({ items: ["a"] });
    expect(frozenUpdated).toEqual({ items: ["x"] });
    expect(serialized["test.frozen.untouched"]).toBe(frozenUntouched);
  });
});
