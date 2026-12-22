import { describe, expect, expectTypeOf, it } from "vitest";

import type { SessionParent } from "#context/keys.js";
import { defineDynamic as defineDynamicConnections } from "#public/connections/index.js";

import {
  defineAgent,
  defineDynamic as defineDynamicAgent,
  type DynamicSubagentResult,
} from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { createMaxStepsHarness } from "#execution/core/max-steps-harness.js";
import { defineHarness } from "#shared/harness-definition.js";
import { defineDynamic as defineDynamicTools, defineTool } from "#public/tools/index.js";
import {
  assertDynamicSentinelKeys,
  dynamicEvaluate,
  type DynamicSentinel,
  isDynamicSentinel,
} from "./definition.js";

const tool = defineTool({ description: "Echo.", execute: async () => null, inputSchema: {} });

describe("defineDynamic", () => {
  it("marks a function of the session for the compiler", () => {
    const fn = () => tool;
    const dynamic = defineDynamicTools(fn);

    expect(isDynamicSentinel(dynamic)).toBe(true);
    expect(dynamicEvaluate(dynamic)).toBe(fn);
    expect(Object.keys(dynamic)).toEqual([]);
  });

  it("does not accept a hand-written sentinel shape", () => {
    expect(isDynamicSentinel({ evaluate: () => tool, kind: "eve:dynamic" })).toBe(false);
  });

  it("rejects today's events map with the function form in the error", () => {
    expect(() =>
      // @ts-expect-error: defineDynamic takes a function.
      defineDynamicTools({ events: { "turn.started": () => tool } }),
    ).toThrow("takes a function of the session, not an events map");
  });

  it("takes only a function, so packaging configuration belongs on the root agent", () => {
    expect(() =>
      assertDynamicSentinelKeys(
        { ...defineDynamicAgent(() => null), build: {} } as never,
        "subagents/finance/agent.ts:",
      ),
    ).toThrow("Packaging configuration such as build.externalDependencies belongs on the root");
  });

  it("types a model field's context without ctx.model, and every other one with it", () => {
    const byId = <Id extends string>(id: Id) => defineDynamicAgent(() => id);
    expectTypeOf(byId("a/b")).toEqualTypeOf<DynamicSentinel<"a/b">>();
    defineAgent({
      model: defineDynamicAgent(async (ctx) => (ctx.turn === null ? "a/b" : "a/c")),
    });
    defineAgent({
      // @ts-expect-error: the model isn't chosen while the model field's function runs.
      model: defineDynamicAgent(async (ctx) => ctx.model.id),
    });
    defineAgent({
      // @ts-expect-error: the model isn't chosen while the model field's function runs.
      model: defineDynamicModel((ctx) => ctx.model.id),
    });
    defineDynamicTools((ctx) => (ctx.model.id === "a/b" ? tool : null));
  });

  it("rejects static settings when a dynamic resolver returns a local agent", () => {
    const child = { description: "Index books.", model: "a/b" };
    const retained = defineAgent({
      ...child,
      experimental: { workflow: { retention: "default" } },
    });
    expectTypeOf(retained).not.toExtend<DynamicSubagentResult>();
    // @ts-expect-error: a dynamic subagent cannot select experimental settings.
    defineDynamicAgent(() => retained);
    // @ts-expect-error: returning null on some calls does not permit experimental settings.
    defineDynamicAgent(async (ctx) => (ctx.turn ? retained : null));
    // @ts-expect-error: packaging is fixed at build time.
    defineDynamicAgent(() => defineAgent({ ...child, build: {} }));
    // @ts-expect-error: a dynamic subagent cannot change the default tools.
    defineDynamicAgent(() => defineAgent({ ...child, defaultTools: false }));
    // @ts-expect-error: the root agent supplies the approval policy.
    defineDynamicAgent(() => defineAgent({ ...child, approval: () => true }));
    // @ts-expect-error: the root agent supplies the session usage limit.
    defineDynamicAgent(() => defineAgent({ ...child, limits: { sessionUsage: false } }));

    const selected = defineDynamicAgent(async (ctx) =>
      ctx.turn
        ? defineAgent({
            ...child,
            experimental: {
              eagerToolExecution: true,
              harness: createMaxStepsHarness(500),
            },
            model: ctx.model.id,
            limits: { sessionTimeoutMs: false },
          })
        : null,
    );
    expectTypeOf(selected).toExtend<DynamicSentinel<DynamicSubagentResult>>();

    const disabledHarness = defineDynamicAgent(() =>
      defineAgent({
        ...child,
        experimental: { harness: false },
      }),
    );
    expectTypeOf(disabledHarness).toExtend<DynamicSentinel<DynamicSubagentResult>>();

    const replacedHarness = defineDynamicAgent(() =>
      defineAgent({
        ...child,
        experimental: { harness: { replace: defineHarness({ instructions: "Custom." }) } },
      }),
    );
    expectTypeOf(replacedHarness).toExtend<DynamicSentinel<DynamicSubagentResult>>();

    const undefinedExperimental = defineDynamicAgent(() =>
      defineAgent({
        ...child,
        experimental: undefined,
      }),
    );
    expectTypeOf(undefinedExperimental).toExtend<DynamicSentinel<DynamicSubagentResult>>();
  });

  it("types the parent lineage for every kind, including connections and model selection", () => {
    defineDynamicTools((ctx) => {
      expectTypeOf(ctx.session.parent).toEqualTypeOf<SessionParent | undefined>();
      return null;
    });
    defineDynamicConnections((ctx) => {
      expectTypeOf(ctx.session.parent).toEqualTypeOf<SessionParent | undefined>();
      return null;
    });
    defineDynamicModel((ctx) => {
      expectTypeOf(ctx.session.parent).toEqualTypeOf<SessionParent | undefined>();
      return "a/b";
    });
  });
});

describe("defineHook", () => {
  it("takes events handlers and nothing else", () => {
    const hook = defineHook({ events: { "turn.started": () => {} } });
    expect(Object.keys(hook)).toEqual(["events"]);

    expect(() =>
      // @ts-expect-error: a hook acts from an event handler.
      defineHook({ events: {}, select: () => null }),
    ).toThrow("defineHook() takes only events handlers; unknown key(s): select.");
  });
});
