import { test } from "node:test";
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

test("keeps each model's modelOptions", () => {
  assert.deepEqual(configured.models, { analyst, maintainer });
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
