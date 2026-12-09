import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { config } from "./fixtures.js";

const analyst = {
  model: "fixture/analyst",
  modelContextWindowTokens: 200_000,
  modelOptions: { providerOptions: { gateway: { zeroDataRetention: true } } },
};
const maintainer = {
  model: "fixture/maintainer",
  modelOptions: {
    providerOptions: { gateway: { order: ["bedrock"], zeroDataRetention: true } },
    promptCache: { anthropic: { ttl: "1h" } },
  },
};
const configured = config({ models: { analyst, maintainer } });

mock.module("eve", {
  exports: {
    defineAgent: <T>(definition: T) => definition,
    defineDynamic: <T>(select: () => T) => ({ select }),
  },
});
mock.module("../../extension/extension.js", { exports: { default: { config: configured } } });

const subagents = "../../extension/subagents/coordinator";
const agents = {
  coordinator: (await import(`${subagents}/agent.js`)).default,
  analyst: (await import(`${subagents}/subagents/analyst/agent.js`)).default,
  maintainer: (await import(`${subagents}/subagents/maintainer/agent.js`)).default,
} as Record<string, { model: { select: () => unknown } }>;

test("keeps each model's modelOptions for the subagents that run on it", () => {
  assert.deepEqual(configured.models, { analyst, maintainer });
  assert.deepEqual(agents.coordinator?.model.select(), analyst);
  assert.deepEqual(agents.analyst?.model.select(), analyst);
  assert.deepEqual(agents.maintainer?.model.select(), maintainer);
});

test("rejects modelOptions keys it doesn't know", () => {
  assert.throws(
    () =>
      config({
        models: {
          analyst: { model: "fixture/analyst", modelOptions: { providerOption: {} } },
          maintainer: "fixture/maintainer",
        },
      }),
    /providerOption/,
  );
});
