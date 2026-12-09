import { describe, expect, it } from "vitest";

import {
  ContextContainer,
  contextScopeValue,
  contextStorage,
  createFallbackScopeStorage,
  withContextScopeValue,
} from "./container.js";

describe("createFallbackScopeStorage", () => {
  it("fails closed when two concurrent async sessions overlap", async () => {
    const fallback = createFallbackScopeStorage<{
      readonly context?: ContextContainer;
      readonly values?: ReadonlyMap<symbol, unknown>;
    }>();
    const ctxA = new ContextContainer();
    const ctxB = new ContextContainer();

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    const runA = fallback.run({ context: ctxA }, async () => {
      await gateA;
      return fallback.getStore()?.context;
    });

    expect(() => fallback.run({ context: ctxB }, async () => fallback.getStore()?.context)).toThrow(
      /AsyncLocalStorage|AsyncContext/,
    );

    expect(fallback.getStore()?.context).toBe(ctxA);
    releaseA();
    expect(await runA).toBe(ctxA);
    expect(fallback.getStore()).toBeUndefined();

    const after = await fallback.run({ context: ctxB }, async () => fallback.getStore()?.context);
    expect(after).toBe(ctxB);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("allows nested same-session scopes for distinct keys and rejects conflicting value overrides", async () => {
    const fallback = createFallbackScopeStorage<{
      readonly context?: ContextContainer;
      readonly values?: ReadonlyMap<symbol, unknown>;
    }>();
    const ctx = new ContextContainer();
    const key = Symbol("usage-sink");

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const outer = fallback.run({ context: ctx }, async () => {
      const inner = fallback.run({ context: ctx, values: new Map([[key, "sink-1"]]) }, async () => {
        await firstGate;
        return fallback.getStore()?.values?.get(key);
      });
      expect(() =>
        fallback.run({ context: ctx, values: new Map([[key, "sink-2"]]) }, async () => "conflict"),
      ).toThrow(/AsyncLocalStorage|AsyncContext/);
      releaseFirst();
      return await inner;
    });

    expect(await outer).toBe("sink-1");
    expect(fallback.getStore()).toBeUndefined();
  });

  it("allows synchronous nested scope overrides and restores the outer value", () => {
    const fallback = createFallbackScopeStorage<{
      readonly context?: ContextContainer;
      readonly values?: ReadonlyMap<symbol, unknown>;
    }>();
    const ctx = new ContextContainer();
    const key = Symbol("usage-sink");
    const sink = { publish: "p" };

    const seen: unknown[] = [];
    fallback.run({ context: ctx, values: new Map([[key, sink]]) }, () => {
      seen.push(fallback.getStore()?.values?.get(key));
      fallback.run(
        { context: ctx, values: new Map([[key, { ...sink, callId: "call-1" }]]) },
        () => {
          seen.push(fallback.getStore()?.values?.get(key));
        },
      );
      seen.push(fallback.getStore()?.values?.get(key));
    });

    expect(seen).toEqual([sink, { callId: "call-1", publish: "p" }, sink]);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("allows async nested distinct-key scopes such as usage sink, callId, and inEffect", async () => {
    const fallback = createFallbackScopeStorage<{
      readonly context?: ContextContainer;
      readonly values?: ReadonlyMap<symbol, unknown>;
    }>();
    const ctx = new ContextContainer();
    const sinkKey = Symbol("sink");
    const callKey = Symbol("call");
    const effectKey = Symbol("effect");
    const sink = { id: 1 };

    const observed = await fallback.run(
      { context: ctx, values: new Map([[sinkKey, sink]]) },
      async () => {
        await Promise.resolve();
        const inCall = await fallback.run(
          {
            context: ctx,
            values: new Map<symbol, unknown>([
              [sinkKey, sink],
              [callKey, "call-1"],
            ]),
          },
          async () => {
            await Promise.resolve();
            const inEffect = await fallback.run(
              {
                context: ctx,
                values: new Map<symbol, unknown>([
                  [sinkKey, sink],
                  [callKey, "call-1"],
                  [effectKey, true],
                ]),
              },
              async () => {
                await Promise.resolve();
                return fallback.getStore()?.values?.get(effectKey);
              },
            );
            return [fallback.getStore()?.values?.get(callKey), inEffect];
          },
        );
        return [fallback.getStore()?.values?.get(sinkKey), inCall];
      },
    );

    expect(observed).toEqual([sink, ["call-1", true]]);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("preserves outer contextScopeValue entries across nested contextStorage.run calls", async () => {
    const key = Symbol("preserved-host-scope");
    const ctx = new ContextContainer();
    const observed = await withContextScopeValue(key, "outer-port", async () =>
      contextStorage.run(ctx, async () => {
        await Promise.resolve();
        return contextScopeValue<string>(key);
      }),
    );
    expect(observed).toBe("outer-port");
  });

  it("suspends outer fallback scopes around awaited nested child scopes and restores them", async () => {
    const fallback = createFallbackScopeStorage<{
      readonly context?: ContextContainer;
    }>();
    const parentCtx = new ContextContainer();
    const childCtx = new ContextContainer();

    const seen = await fallback.run({ context: parentCtx }, async () => {
      await Promise.resolve();
      const childSeen = await fallback.suspend!(async () =>
        fallback.run({ context: childCtx }, async () => {
          await Promise.resolve();
          return fallback.getStore()?.context;
        }),
      );
      return [childSeen, fallback.getStore()?.context];
    });

    expect(seen).toEqual([childCtx, parentCtx]);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("does not restore suspended frames that already settled while suspended", async () => {
    const fallback = createFallbackScopeStorage<{ readonly context?: ContextContainer }>();
    const ctxA = new ContextContainer();
    const ctxB = new ContextContainer();
    let releaseInner!: () => void;
    let suspendedPromise!: Promise<void>;

    await fallback.run({ context: ctxA }, async () => {
      suspendedPromise = fallback.suspend!(
        () =>
          new Promise<void>((resolve) => {
            releaseInner = resolve;
          }),
      );
    });

    releaseInner();
    await suspendedPromise;

    expect(fallback.getStore()).toBeUndefined();
    const after = await fallback.run({ context: ctxB }, async () => {
      await Promise.resolve();
      return fallback.getStore()?.context;
    });
    expect(after).toBe(ctxB);
  });

  it("preserves live synchronous ancestor frames across synchronous suspend", () => {
    const fallback = createFallbackScopeStorage<{ readonly context?: ContextContainer }>();
    const outer = new ContextContainer();
    const inner = new ContextContainer();

    const observed = fallback.run({ context: outer }, () => {
      const during = fallback.suspend!(() =>
        fallback.run({ context: inner }, () => fallback.getStore()?.context),
      );
      return [during, fallback.getStore()?.context];
    });

    expect(observed).toEqual([inner, outer]);
    expect(fallback.getStore()).toBeUndefined();
  });
});
