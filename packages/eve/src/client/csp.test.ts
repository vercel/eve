import { afterEach, expect, it, vi } from "vitest";

const RealFunction = globalThis.Function;

afterEach(() => {
  globalThis.Function = RealFunction;
});

it("loads and validates browser client entrypoints without compiling code from strings", async () => {
  const compiled: unknown[][] = [];
  globalThis.Function = new Proxy(RealFunction, {
    apply(target, thisArg, args) {
      compiled.push(args);
      return Reflect.apply(target, thisArg, args);
    },
    construct(target, args, newTarget) {
      compiled.push(args);
      return Reflect.construct(target, args, newTarget);
    },
  });
  vi.resetModules();

  const [clientMod, healthMod, deliveryMod, prewarmMod] = await Promise.all([
    import("#client/index.js"),
    import("#client/health-schema.js"),
    import("#protocol/delivery.js"),
    import("#protocol/prewarm-session.js"),
  ]);

  expect(healthMod.parseHealthResult({ ok: true, status: "ready", workflowId: "wf_1" })).toEqual({
    success: true,
    data: { ok: true, status: "ready", workflowId: "wf_1" },
  });
  expect(healthMod.parseHealthResult({ host: "world", ok: true, status: "ready" })).toEqual({
    success: true,
    data: { host: "world", ok: true, status: "ready" },
  });
  expect(
    deliveryMod.parseDeliveryResponse({ ok: true, sessionId: "s_1", deliveryId: "d_1" }),
  ).toEqual({
    ok: true,
    sessionId: "s_1",
    deliveryId: "d_1",
  });
  expect(prewarmMod.parsePrewarmResponse({ ok: true, status: "ready" })).toEqual({
    ok: true,
    status: "ready",
  });
  expect(clientMod.parseAnswer({ interactionId: "i_1", optionId: "approve" })).toEqual({
    interactionId: "i_1",
    optionId: "approve",
  });
  expect(compiled).toEqual([]);
});
