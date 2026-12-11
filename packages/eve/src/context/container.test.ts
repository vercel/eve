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

  it("serializes conflicting concurrent async scopes via runExclusive and allows nested suspend without deadlocking", async () => {
    const fallback = createFallbackScopeStorage<{
      readonly context?: ContextContainer;
    }>();
    const ctxA = new ContextContainer();
    const ctxB = new ContextContainer();
    const ctxSub = new ContextContainer();
    const order: string[] = [];

    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    const pA = fallback.runExclusive!(async () =>
      fallback.run({ context: ctxA }, async () => {
        order.push("A:start");
        const nested = await fallback.suspend!(() =>
          fallback.runExclusive!(async () =>
            fallback.run({ context: ctxSub }, async () => {
              order.push("sub:run");
              await Promise.resolve();
              return fallback.getStore()?.context;
            }),
          ),
        );
        expect(nested).toBe(ctxSub);
        expect(fallback.getStore()?.context).toBe(ctxA);
        await gateA;
        order.push("A:end");
        return fallback.getStore()?.context;
      }),
    );

    const pB = fallback.runExclusive!(async () =>
      fallback.run({ context: ctxB }, async () => {
        order.push("B:start");
        await Promise.resolve();
        order.push("B:end");
        return fallback.getStore()?.context;
      }),
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["A:start", "sub:run"]);
    releaseA();

    expect(await Promise.all([pA, pB])).toEqual([ctxA, ctxB]);
    expect(order).toEqual(["A:start", "sub:run", "A:end", "B:start", "B:end"]);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("prioritizes foreground waiters over background waiters and aborts queued waiters immediately", async () => {
    const fallback = createFallbackScopeStorage<{ readonly tag: string }>();
    const order: string[] = [];

    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });

    const holder = fallback.runExclusive!(async () => {
      order.push("holder:start");
      await holderGate;
      order.push("holder:end");
    });

    const bg1 = fallback.runExclusive!(
      async () => {
        order.push("bg1");
      },
      { priority: "background" },
    );

    const abortController = new AbortController();
    const abortedWaiter = fallback.runExclusive!(
      async () => {
        order.push("aborted-should-not-run");
      },
      { priority: "foreground", signal: abortController.signal },
    );

    const fg1 = fallback.runExclusive!(
      async () => {
        order.push("fg1");
      },
      { priority: "foreground" },
    );
    const fg2 = fallback.runExclusive!(
      async () => {
        order.push("fg2");
      },
      { priority: "foreground" },
    );
    const bg2 = fallback.runExclusive!(
      async () => {
        order.push("bg2");
      },
      { priority: "background" },
    );

    const abortReason = new Error("user cancelled");
    abortController.abort(abortReason);
    await expect(abortedWaiter).rejects.toBe(abortReason);

    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    await expect(
      fallback.runExclusive!(
        async () => {
          order.push("preaborted-should-not-run");
        },
        { signal: preAborted.signal },
      ),
    ).rejects.toThrow("already aborted");

    releaseHolder();
    await Promise.all([holder, bg1, fg1, fg2, bg2]);
    expect(order).toEqual(["holder:start", "holder:end", "fg1", "fg2", "bg1", "bg2"]);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("suspending the parent scope lets a parked child cancel complete without deadlocking or corrupting a queued unrelated session", async () => {
    const fallback = createFallbackScopeStorage<{ readonly tag: string }>();
    const observed: string[] = [];

    const parent = fallback.runExclusive!(async () => {
      return await fallback.run({ tag: "parent" }, async () => {
        observed.push(`parent:start:${fallback.getStore()?.tag}`);
        await fallback.suspend!(async () => {
          await fallback.runExclusive!(async () => {
            await fallback.run({ tag: "child-cancel" }, async () => {
              observed.push(`child:start:${fallback.getStore()?.tag}`);
              await Promise.resolve();
              observed.push(`child:end:${fallback.getStore()?.tag}`);
            });
          });
        });
        observed.push(`parent:resume:${fallback.getStore()?.tag}`);
      });
    });

    const unrelated = fallback.runExclusive!(async () => {
      await fallback.run({ tag: "unrelated" }, async () => {
        observed.push(`unrelated:start:${fallback.getStore()?.tag}`);
        await Promise.resolve();
        observed.push(`unrelated:end:${fallback.getStore()?.tag}`);
      });
    });

    await Promise.all([parent, unrelated]);
    expect(observed).toContain("parent:start:parent");
    expect(observed).toContain("child:start:child-cancel");
    expect(observed).toContain("child:end:child-cancel");
    expect(observed).toContain("parent:resume:parent");
    expect(observed).toContain("unrelated:start:unrelated");
    expect(observed).toContain("unrelated:end:unrelated");
    expect(observed.indexOf("unrelated:start:unrelated") + 1).toBe(
      observed.indexOf("unrelated:end:unrelated"),
    );
    expect(fallback.getStore()).toBeUndefined();
  });

  it("wakes an already-queued child slice when the holding parent suspends to await it", async () => {
    const fallback = createFallbackScopeStorage<{ readonly tag: string }>();
    const order: string[] = [];
    let releaseQueuedChild!: () => void;
    const childQueued = new Promise<void>((resolve) => {
      releaseQueuedChild = resolve;
    });
    let queuedChildPromise!: Promise<string>;

    const parent = fallback.runExclusive!(async () => {
      return await fallback.run({ tag: "parent" }, async () => {
        order.push("parent:start");
        await childQueued;
        const childOutput = await fallback.suspend!(() => queuedChildPromise);
        order.push(`parent:resumed:${fallback.getStore()?.tag}:${childOutput}`);
        return childOutput;
      });
    });

    queuedChildPromise = fallback.runExclusive!(async () => {
      return await fallback.run({ tag: "queued-child" }, async () => {
        order.push(`child:run:${fallback.getStore()?.tag}`);
        await Promise.resolve();
        return "child-done";
      });
    });
    releaseQueuedChild();

    expect(await parent).toBe("child-done");
    expect(order).toEqual([
      "parent:start",
      "child:run:queued-child",
      "parent:resumed:parent:child-done",
    ]);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("refuses to suspend an unrelated session when an external wake/stop passes a non-owning token", async () => {
    const fallback = createFallbackScopeStorage<{ readonly tag: string }>();
    const sessionA = { tag: "session-a" };
    const sessionB = { tag: "session-b" };
    const events: string[] = [];

    let releaseToolA!: () => void;
    const toolAGate = new Promise<void>((r) => {
      releaseToolA = r;
    });
    let toolAEntered!: () => void;
    const toolAStarted = new Promise<void>((r) => {
      toolAEntered = r;
    });

    const runA = fallback.runExclusive!(async () => {
      return await fallback.run(sessionA, async () => {
        events.push(`A:before:${fallback.getStore()?.tag}`);
        toolAEntered();
        await toolAGate;
        events.push(`A:after:${fallback.getStore()?.tag}`);
        return fallback.getStore()?.tag;
      });
    });

    await toolAStarted;

    const externalWakeB = fallback.suspend!(
      () =>
        fallback.runExclusive!(async () => {
          await fallback.run(sessionB, async () => {
            events.push(`B:run:${fallback.getStore()?.tag}`);
          });
        }),
      sessionB,
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["A:before:session-a"]);

    releaseToolA();
    expect(await runA).toBe("session-a");
    await externalWakeB;
    expect(events).toEqual(["A:before:session-a", "A:after:session-a", "B:run:session-b"]);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("wakes queued exclusive waiters during async suspend and waits to re-acquire before restoring frames", async () => {
    const fallback = createFallbackScopeStorage<{ readonly context?: ContextContainer }>();
    const ctxA = new ContextContainer();
    const ctxB = new ContextContainer();

    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const arrive = async () => {
      arrived += 1;
      if (arrived === 2) releaseBarrier();
      await barrier;
    };

    let releaseBResume!: () => void;
    const bHoldGate = new Promise<void>((resolve) => {
      releaseBResume = resolve;
    });
    let bHolding!: () => void;
    const bEnteredHold = new Promise<void>((resolve) => {
      bHolding = resolve;
    });
    let releaseAResume!: () => void;
    const aWaitGate = new Promise<void>((resolve) => {
      releaseAResume = resolve;
    });

    const pA = fallback.runExclusive!(async () =>
      fallback.run({ context: ctxA }, async () => {
        await fallback.suspend!(async () => {
          await arrive();
          await aWaitGate;
        });
        return fallback.getStore()?.context;
      }),
    );

    const pB = fallback.runExclusive!(async () =>
      fallback.run({ context: ctxB }, async () => {
        await fallback.suspend!(async () => {
          await arrive();
        });
        expect(fallback.getStore()?.context).toBe(ctxB);
        bHolding();
        await bHoldGate;
        return fallback.getStore()?.context;
      }),
    );

    await bEnteredHold;
    releaseAResume();
    await Promise.resolve();
    await Promise.resolve();
    expect(fallback.getStore()?.context).toBe(ctxB);
    releaseBResume();

    expect(await Promise.all([pA, pB])).toEqual([ctxA, ctxB]);
    expect(arrived).toBe(2);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("restores frames cleanly after an async suspend rejects while a sibling holds the exclusive scope", async () => {
    const fallback = createFallbackScopeStorage<{ readonly context?: ContextContainer }>();
    const ctxA = new ContextContainer();
    const ctxB = new ContextContainer();
    const ctxC = new ContextContainer();

    let rejectA!: (reason: Error) => void;
    const aGate = new Promise<void>((_resolve, reject) => {
      rejectA = reject;
    });
    let bEntered!: () => void;
    const bActive = new Promise<void>((resolve) => {
      bEntered = resolve;
    });
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });

    let caughtCtx: ContextContainer | undefined;
    let finallyCtx: ContextContainer | undefined;

    const pA = fallback.runExclusive!(async () =>
      fallback.run({ context: ctxA }, async () => {
        try {
          await fallback.suspend!(() => aGate);
          return "unreachable";
        } catch (error) {
          caughtCtx = fallback.getStore()?.context;
          return (error as Error).message;
        } finally {
          finallyCtx = fallback.getStore()?.context;
        }
      }),
    );

    const pB = fallback.runExclusive!(async () =>
      fallback.run({ context: ctxB }, async () => {
        bEntered();
        await bGate;
        return fallback.getStore()?.context;
      }),
    );

    await bActive;
    rejectA(new Error("stream boom"));
    await Promise.resolve();
    await Promise.resolve();
    expect(fallback.getStore()?.context).toBe(ctxB);
    releaseB();

    expect(await Promise.all([pA, pB])).toEqual(["stream boom", ctxB]);
    expect(caughtCtx).toBe(ctxA);
    expect(finallyCtx).toBe(ctxA);
    expect(fallback.getStore()).toBeUndefined();

    const after = await fallback.runExclusive!(async () =>
      fallback.run({ context: ctxC }, async () => fallback.getStore()?.context),
    );
    expect(after).toBe(ctxC);
    expect(fallback.getStore()).toBeUndefined();
  });

  it("preserves background priority when a suspended background scope re-acquires the exclusive lock", async () => {
    const fallback = createFallbackScopeStorage<{ readonly context?: ContextContainer }>();
    const ctxBg = new ContextContainer();
    const ctxHold = new ContextContainer();
    const ctxFg = new ContextContainer();
    const order: string[] = [];

    const bgSuspended = Promise.withResolvers<void>();
    const resumeBg = Promise.withResolvers<void>();
    const holderActive = Promise.withResolvers<void>();
    const releaseHolder = Promise.withResolvers<void>();

    const pBg = fallback.runExclusive!(
      async () =>
        fallback.run({ context: ctxBg }, async () => {
          await fallback.suspend!(async () => {
            bgSuspended.resolve();
            await resumeBg.promise;
          });
          order.push("bg-resumed");
          return fallback.getStore()?.context;
        }),
      { priority: "background" },
    );

    await bgSuspended.promise;

    const pHold = fallback.runExclusive!(async () =>
      fallback.run({ context: ctxHold }, async () => {
        holderActive.resolve();
        await releaseHolder.promise;
        return fallback.getStore()?.context;
      }),
    );

    await holderActive.promise;
    resumeBg.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const pFg = fallback.runExclusive!(
      async () =>
        fallback.run({ context: ctxFg }, async () => {
          order.push("fg-ran");
          return fallback.getStore()?.context;
        }),
      { priority: "foreground" },
    );

    releaseHolder.resolve();
    expect(await Promise.all([pBg, pHold, pFg])).toEqual([ctxBg, ctxHold, ctxFg]);
    expect(order).toEqual(["fg-ran", "bg-resumed"]);
    expect(fallback.getStore()).toBeUndefined();
  });
});
