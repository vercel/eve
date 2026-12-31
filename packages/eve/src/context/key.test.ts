import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { ContextKey, resolveKey } from "#context/key.js";

describe("ContextKey", () => {
  it("registers in the global key registry", () => {
    const key = new ContextKey<string>("test.registry");
    expect(resolveKey("test.registry")).toBe(key);
  });

  it("returns undefined for unknown key names", () => {
    expect(resolveKey("test.nonexistent.key")).toBeUndefined();
  });

  it("stores codec when provided via options", () => {
    const key = new ContextKey<number>("test.withCodec", {
      codec: {
        deserialize: (data) => data as number,
        serialize: (value) => value,
      },
    });

    expect(key.codec).toBeDefined();
    expect(key.codec?.serialize(42)).toBe(42);
  });

  it("does not expose an initial factory", () => {
    const key = new ContextKey<{ count: number }>("test.withoutInitial");
    expect("initial" in key).toBe(false);
  });

  it("throws when a name collides with a differing codec presence", () => {
    new ContextKey<number>("test.collision.codec", {
      codec: { deserialize: (data) => data as number, serialize: (value) => value },
    });

    expect(() => new ContextKey<number>("test.collision.codec")).toThrow(/collision/);
  });

  it("allows re-registering the same name with matching codec presence", () => {
    new ContextKey<string>("test.collision.codecless");
    expect(() => new ContextKey<string>("test.collision.codecless")).not.toThrow();

    const codec = {
      deserialize: (data: unknown) => data as number,
      serialize: (value: number) => value,
    };
    new ContextKey<number>("test.collision.bothcodec", { codec });
    expect(() => new ContextKey<number>("test.collision.bothcodec", { codec })).not.toThrow();
  });

  it("defaults persistence to virtual, stores durable persistence, and rejects persistence collisions", () => {
    const virtualKey = new ContextKey<string>("test.persistence.virtual");
    expect(virtualKey.persistence).toBe("virtual");

    const durableKey = new ContextKey<string>("test.persistence.durable", {
      persistence: "durable",
    });
    expect(durableKey.persistence).toBe("durable");

    expect(
      () => new ContextKey<string>("test.persistence.virtual", { persistence: "durable" }),
    ).toThrow(/collision/);
    expect(() => new ContextKey<string>("test.persistence.durable")).toThrow(/collision/);
    expect(
      () => new ContextKey<string>("test.persistence.durable", { persistence: "durable" }),
    ).not.toThrow();
    expect(
      () => new ContextKey<string>("test.persistence.virtual", { persistence: "virtual" }),
    ).not.toThrow();
  });

  it("routes ContextContainer.set() on virtual keys to virtual storage without shadowing", () => {
    const virtualKey = new ContextKey<string>("test.container.virtual.set");
    const durableKey = new ContextKey<string>("test.container.durable.set", {
      persistence: "durable",
    });
    const ctx = new ContextContainer();

    ctx.set(durableKey, "durable-val");
    ctx.setVirtualContext(virtualKey, "first");
    expect(ctx.get(virtualKey)).toBe("first");

    ctx.set(virtualKey, "second");
    expect(ctx.get(virtualKey)).toBe("second");
    expect(ctx.set(virtualKey, (current) => `${current}-updated`)).toBe("second-updated");
    expect(ctx.get(virtualKey)).toBe("second-updated");
    expect([...ctx.entries()].map(([key]) => key.name)).toEqual([durableKey.name]);

    ctx.clearVirtualContext();
    expect(ctx.has(virtualKey)).toBe(false);
    expect(ctx.get(virtualKey)).toBeUndefined();
    expect(ctx.get(durableKey)).toBe("durable-val");
  });
});
