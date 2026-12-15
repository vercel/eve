import { describe, expect, expectTypeOf, it } from "vitest";

import type { SessionParent } from "#context/keys.js";
import { defineDynamic as defineDynamicConnections } from "#public/connections/index.js";

import { defineAgent, defineDynamic as defineDynamicAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { defineDynamic as defineDynamicTools, defineTool } from "#public/tools/index.js";
import {
  assertDynamicSentinelKeys,
  dynamicEvaluate,
  dynamicLifetime,
  isDynamicSentinel,
} from "./definition.js";

const tool = defineTool({ description: "Echo.", execute: async () => null, inputSchema: {} });

describe("defineDynamic", () => {
  it("marks a function of the session for the compiler", () => {
    const fn = () => tool;
    const dynamic = defineDynamicTools(fn);

    expect(isDynamicSentinel(dynamic)).toBe(true);
    expect(dynamicEvaluate(dynamic)).toBe(fn);
    expect(dynamicLifetime(dynamic)).toBeUndefined();
    expect(Object.keys(dynamic)).toEqual([]);
  });

  it("records lifetime options without exposing enumerable keys and validates invalid options", () => {
    const turnTool = defineDynamicTools(() => tool, { lifetime: "turn" });
    const stepTool = defineDynamicTools(() => tool, { lifetime: "step" });
    const turnConnection = defineDynamicConnections(() => null, { lifetime: "turn" });
    const turnModel = defineDynamicModel(() => "a/b", { lifetime: "turn" });
    const turnSubagent = defineDynamicAgent(() => null, { lifetime: "turn" });

    expect(dynamicLifetime(turnTool)).toBe("turn");
    expect(dynamicLifetime(stepTool)).toBeUndefined();
    expect(dynamicLifetime(turnConnection)).toBe("turn");
    expect(dynamicLifetime(turnModel)).toBe("turn");
    expect(dynamicLifetime(turnSubagent)).toBe("turn");
    expect(Object.keys(turnTool)).toEqual([]);
    expect(() =>
      assertDynamicSentinelKeys(turnSubagent, "subagents/finance/agent.ts:"),
    ).not.toThrow();

    expect(() =>
      // @ts-expect-error: lifetime must be "step" or "turn".
      defineDynamicTools(() => tool, { lifetime: "session" }),
    ).toThrow('option "lifetime" must be "step" or "turn"; got "session"');
    expect(() =>
      // @ts-expect-error: non-JSON lifetime values format without throwing TypeError.
      defineDynamicTools(() => tool, { lifetime: 1n }),
    ).toThrow('option "lifetime" must be "step" or "turn"; got 1');
    expect(() =>
      // @ts-expect-error: symbol lifetime values format clearly.
      defineDynamicTools(() => tool, { lifetime: Symbol("bad") }),
    ).toThrow('option "lifetime" must be "step" or "turn"; got Symbol(bad)');
    expect(() =>
      defineDynamicTools(() => tool, { lifetime: Object.create(null) as never }),
    ).toThrow('option "lifetime" must be "step" or "turn"; got [object Object]');
    expect(() =>
      // @ts-expect-error: unknown options are rejected.
      defineDynamicTools(() => tool, { cache: true }),
    ).toThrow("unknown option(s): cache");
    expect(() =>
      // @ts-expect-error: options must be an object.
      defineDynamicTools(() => tool, "turn"),
    ).toThrow("options must be an object");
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
