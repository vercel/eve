import assert from "node:assert/strict";
import { test } from "node:test";

import {
  clearCalibrationTelemetry,
  createCalibrationHarness,
  isStandardProviderModelSlug,
  modelInputTokens,
  readCalibrationTelemetry,
} from "../src/calibration-harness.ts";

test("isStandardProviderModelSlug recognizes standard gateway provider slugs and ignores mock/test ids", () => {
  assert.equal(isStandardProviderModelSlug("openai/gpt-6.1-sol"), true);
  assert.equal(isStandardProviderModelSlug("anthropic/claude-opus-5.5"), true);
  assert.equal(isStandardProviderModelSlug("google/gemini-4-neon"), true);
  assert.equal(isStandardProviderModelSlug("compaction-regression-task-model"), false);
  assert.equal(isStandardProviderModelSlug("mock/local-model"), false);
  assert.equal(isStandardProviderModelSlug("custom/private"), false);
});

test("createCalibrationHarness records call, request, compact, usage ratio, and compaction counts passively", async (t) => {
  const sessionId = "cal-test-session-1";
  clearCalibrationTelemetry(sessionId);
  t.after(() => clearCalibrationTelemetry(sessionId));

  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));

  const harness = createCalibrationHarness({
    minActualTokensForRatio: 1_000,
    minEstimateRatio: 0.5,
    maxEstimateRatio: 1.5,
  });
  const layer = harness.layers[0];
  const baseRequest = {
    instructions: [],
    messages: [{ role: "user", content: "hello" }],
    tools: {},
  };

  await layer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId,
      model: { id: "openai/gpt-6.1-sol", contextWindowTokens: 400_000, maxOutputTokens: 32_768 },
      request: baseRequest,
      getEstimatedInputTokens: async () => 2_200,
    },
    async () => "ok",
  );

  const shaped = await layer.request(
    {
      attempt: 1,
      purpose: "turn",
      session: { id: sessionId },
      model: { id: "openai/gpt-6.1-sol", contextWindowTokens: 400_000, maxOutputTokens: 32_768 },
    },
    async () => baseRequest,
  );
  assert.equal(shaped, baseRequest);

  await layer.compact(
    {
      session: { id: sessionId },
      model: { id: "openai/gpt-6.1-sol", contextWindowTokens: 400_000, maxOutputTokens: 32_768 },
      tokens: 2_200,
      fixedTokens: 400,
      requested: false,
      overflow: false,
    },
    async () => undefined,
  );

  await layer.on["usage.recorded"](
    {
      type: "usage.recorded",
      data: {
        kind: "model",
        owner: { runId: "run-1" },
        usage: { inputTokens: 2_000 },
      },
    },
    { session: { id: sessionId } },
  );

  await layer.on["context.settled"](
    {
      type: "context.settled",
      data: { kind: "compaction", outcome: "completed" },
    },
    { session: { id: sessionId } },
  );

  const telemetry = readCalibrationTelemetry(sessionId);
  assert.equal(telemetry.calls.length, 1);
  assert.equal(telemetry.calls[0].actualInputTokens, 2_000);
  assert.equal(telemetry.calls[0].messageCount, 1);
  assert.equal(telemetry.requests.length, 1);
  assert.equal(telemetry.compactions.length, 1);
  assert.equal(telemetry.compactionCount, 1);
  assert.deepEqual(telemetry.actualInputTokens, [2_000]);
  assert.equal(telemetry.calibrations.length, 1);
  assert.equal(telemetry.calibrations[0].ratio, 1.1);
  assert.deepEqual(telemetry.warnings, []);
  assert.deepEqual(warnings, []);
});

test("createCalibrationHarness throws by default on missing contextWindowTokens for standard slugs and warns when opted out", async (t) => {
  const strictSessionId = "cal-test-session-missing-window-strict";
  const warnSessionId = "cal-test-session-warn";
  clearCalibrationTelemetry(strictSessionId);
  clearCalibrationTelemetry(warnSessionId);
  t.after(() => {
    clearCalibrationTelemetry(strictSessionId);
    clearCalibrationTelemetry(warnSessionId);
  });

  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));

  const defaultHarness = createCalibrationHarness();
  const defaultLayer = defaultHarness.layers[0];
  await assert.rejects(
    defaultLayer.call(
      {
        step: 0,
        purpose: "turn",
        sessionId: strictSessionId,
        model: {
          id: "google/gemini-4-neon",
          contextWindowTokens: undefined,
          maxOutputTokens: undefined,
        },
        request: { instructions: [], messages: [{ role: "user", content: "hi" }], tools: {} },
        getEstimatedInputTokens: async () => 5_000,
      },
      async () => "ok",
    ),
    /lost contextWindowTokens hydration/u,
  );
  assert.equal(readCalibrationTelemetry(strictSessionId).calls[0].failed, true);

  const harness = createCalibrationHarness({
    minActualTokensForRatio: 1_000,
    minEstimateRatio: 0.5,
    maxEstimateRatio: 1.5,
    throwOnMissingContextWindow: false,
  });
  const layer = harness.layers[0];

  await layer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId: warnSessionId,
      model: {
        id: "google/gemini-4-neon",
        contextWindowTokens: undefined,
        maxOutputTokens: undefined,
      },
      request: { instructions: [], messages: [{ role: "user", content: "hi" }], tools: {} },
      getEstimatedInputTokens: async () => 5_000,
    },
    async () => "ok",
  );
  await layer.on["usage.recorded"](
    {
      type: "usage.recorded",
      data: {
        kind: "model",
        owner: { runId: "run-1" },
        usage: { inputTokens: 1_500 },
      },
    },
    { session: { id: warnSessionId } },
  );

  const telemetry = readCalibrationTelemetry(warnSessionId);
  assert.equal(telemetry.warnings.length, 2);
  assert.match(telemetry.warnings[0], /lost contextWindowTokens hydration/u);
  assert.match(telemetry.warnings[1], /outside \[0\.5, 1\.5\]/u);
  assert.equal(warnings.length, 3);

  assert.deepEqual(
    modelInputTokens({
      events: [
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "r1" }, usage: { inputTokens: 1_234 } },
        },
        {
          type: "usage.recorded",
          data: { kind: "tool", owner: { callId: "c1" }, usage: { inputTokens: 999 } },
        },
      ],
    }),
    [1_234],
  );
});

test("createCalibrationHarness fails turns on extreme >5x phantom-token blowups via call and next while respecting opt-out, floor, and soft warnings", async (t) => {
  const syncSessionId = "cal-test-session-blowup-call";
  const nextSessionId = "cal-test-session-blowup-next";
  const softSessionId = "cal-test-session-blowup-soft";
  const floorSessionId = "cal-test-session-blowup-floor";
  const optOutSessionId = "cal-test-session-blowup-optout";
  for (const id of [syncSessionId, nextSessionId, softSessionId, floorSessionId, optOutSessionId]) {
    clearCalibrationTelemetry(id);
  }
  t.after(() => {
    for (const id of [
      syncSessionId,
      nextSessionId,
      softSessionId,
      floorSessionId,
      optOutSessionId,
    ]) {
      clearCalibrationTelemetry(id);
    }
  });

  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));

  const model = {
    id: "openai/gpt-6.1-sol",
    contextWindowTokens: 400_000,
    maxOutputTokens: 32_768,
  };
  const request = { instructions: [], messages: [{ role: "user", content: "hi" }], tools: {} };
  const defaultLayer = createCalibrationHarness().layers[0];

  await assert.rejects(
    defaultLayer.call(
      {
        step: 0,
        purpose: "turn",
        sessionId: syncSessionId,
        model,
        request,
        getEstimatedInputTokens: async () => 12_000,
      },
      async () => {
        await defaultLayer.on["usage.recorded"](
          {
            type: "usage.recorded",
            data: { kind: "model", owner: { runId: "run-sync" }, usage: { inputTokens: 2_000 } },
          },
          { session: { id: syncSessionId } },
        );
        return "ok";
      },
    ),
    /extreme token estimate blowup.*exceeds 5/u,
  );
  assert.equal(
    await defaultLayer.next({ session: { id: syncSessionId } }, async () => "settled"),
    "settled",
  );

  await defaultLayer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId: nextSessionId,
      model,
      request,
      getEstimatedInputTokens: async () => 12_000,
    },
    async () => "ok",
  );
  await defaultLayer.on["usage.recorded"](
    {
      type: "usage.recorded",
      data: { kind: "model", owner: { runId: "run-next" }, usage: { inputTokens: 2_000 } },
    },
    { session: { id: nextSessionId } },
  );
  await assert.rejects(
    defaultLayer.next({ session: { id: nextSessionId } }, async () => "settled"),
    /extreme token estimate blowup.*exceeds 5/u,
  );

  await defaultLayer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId: softSessionId,
      model,
      request,
      getEstimatedInputTokens: async () => 7_000,
    },
    async () => {
      await defaultLayer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "run-soft" }, usage: { inputTokens: 2_000 } },
        },
        { session: { id: softSessionId } },
      );
      return "ok";
    },
  );
  assert.equal(
    await defaultLayer.next({ session: { id: softSessionId } }, async () => "settled"),
    "settled",
  );
  assert.equal(readCalibrationTelemetry(softSessionId).warnings.length, 1);

  await defaultLayer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId: floorSessionId,
      model,
      request,
      getEstimatedInputTokens: async () => 15_000,
    },
    async () => {
      await defaultLayer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "run-floor" }, usage: { inputTokens: 1_500 } },
        },
        { session: { id: floorSessionId } },
      );
      return "ok";
    },
  );
  assert.equal(
    await defaultLayer.next({ session: { id: floorSessionId } }, async () => "settled"),
    "settled",
  );

  const optOutLayer = createCalibrationHarness({ failMaxEstimateRatio: false }).layers[0];
  await optOutLayer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId: optOutSessionId,
      model,
      request,
      getEstimatedInputTokens: async () => 20_000,
    },
    async () => {
      await optOutLayer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "run-optout" }, usage: { inputTokens: 2_000 } },
        },
        { session: { id: optOutSessionId } },
      );
      return "ok";
    },
  );
  assert.equal(
    await optOutLayer.next({ session: { id: optOutSessionId } }, async () => "settled"),
    "settled",
  );

  const abandonedSessionId = "cal-test-session-blowup-abandoned";
  clearCalibrationTelemetry(abandonedSessionId);
  try {
    await defaultLayer.call(
      {
        step: 0,
        purpose: "turn",
        sessionId: abandonedSessionId,
        model,
        request,
        getEstimatedInputTokens: async () => 12_000,
      },
      async () => {
        await defaultLayer.on["usage.recorded"](
          {
            type: "usage.recorded",
            data: {
              kind: "model",
              owner: { runId: "run-abandoned-blowup" },
              usage: { inputTokens: 2_000 },
            },
          },
          { session: { id: abandonedSessionId } },
        );
        await defaultLayer.on["model.settled"](
          {
            type: "model.settled",
            data: { runId: "run-abandoned-blowup", outcome: "abandoned" },
          },
          { session: { id: abandonedSessionId } },
        );
        return "ok";
      },
    );
    assert.equal(
      await defaultLayer.next({ session: { id: abandonedSessionId } }, async () => "settled"),
      "settled",
    );
  } finally {
    clearCalibrationTelemetry(abandonedSessionId);
  }

  assert.ok(warnings.length >= 5);
});

test("createCalibrationHarness pairs usage with the active call after a failed or cancelled call without usage", async (t) => {
  const sessionId = "cal-test-session-failed-then-ok";
  clearCalibrationTelemetry(sessionId);
  t.after(() => clearCalibrationTelemetry(sessionId));

  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));

  const harness = createCalibrationHarness({
    minActualTokensForRatio: 1_000,
    minEstimateRatio: 0.5,
    maxEstimateRatio: 1.5,
  });
  const layer = harness.layers[0];

  await assert.rejects(
    layer.call(
      {
        step: 0,
        purpose: "turn",
        sessionId,
        model: {
          id: "openai/gpt-6.1-sol",
          contextWindowTokens: 400_000,
          maxOutputTokens: 32_768,
        },
        request: { instructions: [], messages: [{ role: "user", content: "first" }], tools: {} },
        getEstimatedInputTokens: async () => 1_000,
      },
      async () => {
        throw new Error("transient upstream error");
      },
    ),
    /transient upstream error/u,
  );

  await layer.call(
    {
      step: 1,
      purpose: "turn",
      sessionId,
      model: {
        id: "anthropic/claude-opus-5.5",
        contextWindowTokens: 200_000,
        maxOutputTokens: 16_384,
      },
      request: { instructions: [], messages: [{ role: "user", content: "second" }], tools: {} },
      getEstimatedInputTokens: async () => 10_000,
    },
    async () => "ok",
  );
  await layer.on["usage.recorded"](
    {
      type: "usage.recorded",
      data: {
        kind: "model",
        owner: { runId: "run-2" },
        usage: { inputTokens: 10_000 },
      },
    },
    { session: { id: sessionId } },
  );

  const telemetry = readCalibrationTelemetry(sessionId);
  assert.equal(telemetry.calls.length, 2);
  assert.equal(telemetry.calls[0].failed, true);
  assert.equal(telemetry.calls[0].actualInputTokens, undefined);
  assert.equal(telemetry.calls[1].actualInputTokens, 10_000);
  assert.deepEqual(telemetry.calibrations, [
    {
      step: 1,
      modelId: "anthropic/claude-opus-5.5",
      estimatedInputTokens: 10_000,
      actualInputTokens: 10_000,
      ratio: 1,
    },
  ]);
  assert.deepEqual(telemetry.warnings, []);
  assert.deepEqual(warnings, []);
});

test("createCalibrationHarness preserves calibration when an attempt is abandoned and retried within one call", async (t) => {
  const sessionId = "cal-test-session-abandoned-retry";
  clearCalibrationTelemetry(sessionId);
  t.after(() => clearCalibrationTelemetry(sessionId));

  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));

  const harness = createCalibrationHarness({
    minActualTokensForRatio: 1_000,
    minEstimateRatio: 0.5,
    maxEstimateRatio: 1.5,
  });
  const layer = harness.layers[0];

  await layer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId,
      model: {
        id: "openai/gpt-6.1-sol",
        contextWindowTokens: 400_000,
        maxOutputTokens: 32_768,
      },
      request: { instructions: [], messages: [{ role: "user", content: "retry me" }], tools: {} },
      getEstimatedInputTokens: async () => 5_000,
    },
    async () => {
      await layer.on["model.settled"](
        {
          type: "model.settled",
          data: { runId: "run-abandoned", outcome: "abandoned" },
        },
        { session: { id: sessionId } },
      );
      await layer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            owner: { runId: "run-abandoned" },
            usage: { inputTokens: 200 },
          },
        },
        { session: { id: sessionId } },
      );
      await layer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            owner: { runId: "run-retry-ok" },
            usage: { inputTokens: 5_000 },
          },
        },
        { session: { id: sessionId } },
      );
      await layer.on["model.settled"](
        {
          type: "model.settled",
          data: { runId: "run-retry-ok", outcome: "completed" },
        },
        { session: { id: sessionId } },
      );
      return "ok";
    },
  );

  const telemetry = readCalibrationTelemetry(sessionId);
  assert.equal(telemetry.calls.length, 1);
  assert.equal(telemetry.calls[0].failed, undefined);
  assert.equal(telemetry.calls[0].actualInputTokens, 5_000);
  assert.equal(telemetry.calls[0].runId, "run-retry-ok");
  assert.deepEqual(telemetry.calibrations, [
    {
      step: 0,
      modelId: "openai/gpt-6.1-sol",
      estimatedInputTokens: 5_000,
      actualInputTokens: 5_000,
      ratio: 1,
    },
  ]);
  assert.deepEqual(telemetry.warnings, []);
  assert.deepEqual(warnings, []);
});

test("createCalibrationHarness excludes in-turn compaction summary usage from turn calibration pairing", async (t) => {
  const sessionId = "cal-test-session-in-turn-compaction";
  clearCalibrationTelemetry(sessionId);
  t.after(() => clearCalibrationTelemetry(sessionId));

  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));

  const harness = createCalibrationHarness({
    minActualTokensForRatio: 1_000,
    minEstimateRatio: 0.5,
    maxEstimateRatio: 1.5,
  });
  const layer = harness.layers[0];
  const view = {
    runs: {
      "run-compact": { owner: { changeId: "chg-1" } },
      "run-turn": { owner: { turnId: "turn-1" } },
    },
  };

  await layer.call(
    {
      step: 0,
      purpose: "turn",
      sessionId,
      model: {
        id: "openai/gpt-6.1-sol",
        contextWindowTokens: 400_000,
        maxOutputTokens: 32_768,
      },
      request: { instructions: [], messages: [{ role: "user", content: "big turn" }], tools: {} },
      getEstimatedInputTokens: async () => 10_000,
    },
    async () => {
      await layer.on["model.requested"](
        {
          type: "model.requested",
          data: { runId: "run-compact", owner: { changeId: "chg-1" } },
        },
        { session: { id: sessionId }, view },
      );
      await layer.call(
        {
          step: 0,
          purpose: "compaction",
          sessionId,
          model: {
            id: "openai/gpt-6.1-sol",
            contextWindowTokens: 400_000,
            maxOutputTokens: 32_768,
          },
          request: {
            instructions: [],
            messages: [{ role: "user", content: "summarize" }],
            tools: {},
          },
          getEstimatedInputTokens: async () => 2_000,
        },
        async () => "summary",
      );
      await layer.on["model.settled"](
        {
          type: "model.settled",
          data: { runId: "run-compact", outcome: "completed" },
        },
        { session: { id: sessionId }, view },
      );
      await layer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            owner: { runId: "run-compact" },
            usage: { inputTokens: 2_000 },
          },
        },
        { session: { id: sessionId }, view },
      );
      await layer.on["context.settled"](
        {
          type: "context.settled",
          data: { kind: "compaction", outcome: "completed" },
        },
        { session: { id: sessionId }, view },
      );
      await layer.on["model.settled"](
        {
          type: "model.settled",
          data: { runId: "run-turn", outcome: "completed" },
        },
        { session: { id: sessionId }, view },
      );
      await layer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: {
            kind: "model",
            owner: { runId: "run-turn" },
            usage: { inputTokens: 10_000 },
          },
        },
        { session: { id: sessionId }, view },
      );
      return "ok";
    },
  );

  const telemetry = readCalibrationTelemetry(sessionId);
  assert.equal(telemetry.calls.length, 2);
  assert.equal(telemetry.calls[0].purpose, "turn");
  assert.equal(telemetry.calls[0].actualInputTokens, 10_000);
  assert.equal(telemetry.calls[0].runId, "run-turn");
  assert.equal(telemetry.calls[1].purpose, "compaction");
  assert.equal(telemetry.calls[1].actualInputTokens, 2_000);
  assert.equal(telemetry.calls[1].runId, "run-compact");
  assert.equal(telemetry.compactionCount, 1);
  assert.deepEqual(telemetry.actualInputTokens, [10_000]);
  assert.deepEqual(telemetry.calibrations, [
    {
      step: 0,
      modelId: "openai/gpt-6.1-sol",
      estimatedInputTokens: 10_000,
      actualInputTokens: 10_000,
      ratio: 1,
    },
  ]);
  assert.deepEqual(telemetry.warnings, []);
  assert.deepEqual(warnings, []);
});

test("createCalibrationHarness refreshes turn estimatedInputTokens from the post-compaction request before pairing usage", async (t) => {
  const sessionId = "cal-test-session-post-compaction-estimate";
  clearCalibrationTelemetry(sessionId);
  t.after(() => clearCalibrationTelemetry(sessionId));

  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));

  const layer = createCalibrationHarness().layers[0];
  const model = {
    id: "anthropic/claude-opus-5.5",
    contextWindowTokens: 200_000,
    maxOutputTokens: 16_384,
  };
  let currentEstimatedTokens = 28_000;

  await layer.call(
    {
      step: 1,
      purpose: "turn",
      sessionId,
      model,
      request: {
        instructions: [],
        messages: [
          { role: "user", content: "large turn 1" },
          { role: "assistant", content: "large reply 1" },
          { role: "user", content: "large turn 2" },
          { role: "assistant", content: "large reply 2" },
        ],
        tools: {},
      },
      getEstimatedInputTokens: async () => currentEstimatedTokens,
    },
    async () => {
      await layer.on["model.requested"](
        { type: "model.requested", data: { runId: "run-compact", owner: { changeId: "chg-1" } } },
        { session: { id: sessionId } },
      );
      await layer.call(
        {
          step: 0,
          purpose: "compaction",
          sessionId,
          model,
          request: {
            instructions: [],
            messages: [{ role: "user", content: "summarize" }],
            tools: {},
          },
          getEstimatedInputTokens: async () => 18_000,
        },
        async () => {
          await layer.request(
            { attempt: 0, purpose: "compaction", session: { id: sessionId }, model },
            async () => ({
              instructions: [],
              messages: [{ role: "user", content: "summarize" }],
              tools: {},
            }),
          );
          return "summary";
        },
      );
      await layer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "run-compact" }, usage: { inputTokens: 18_000 } },
        },
        { session: { id: sessionId } },
      );
      await layer.on["context.settled"](
        { type: "context.settled", data: { kind: "compaction", outcome: "completed" } },
        { session: { id: sessionId } },
      );

      currentEstimatedTokens = 2_100;
      await layer.request(
        { attempt: 0, purpose: "turn", session: { id: sessionId }, model },
        async () => ({
          instructions: [],
          messages: [
            { role: "user", content: "compacted checkpoint" },
            { role: "user", content: "latest turn" },
          ],
          tools: {},
        }),
      );
      await layer.on["usage.recorded"](
        {
          type: "usage.recorded",
          data: { kind: "model", owner: { runId: "run-turn" }, usage: { inputTokens: 2_050 } },
        },
        { session: { id: sessionId } },
      );
      return "ok";
    },
  );
  assert.equal(await layer.next({ session: { id: sessionId } }, async () => "settled"), "settled");

  const telemetry = readCalibrationTelemetry(sessionId);
  assert.equal(telemetry.calls.length, 2);
  assert.equal(telemetry.calls[0].purpose, "turn");
  assert.equal(telemetry.calls[0].estimatedInputTokens, 2_100);
  assert.equal(telemetry.calls[0].messageCount, 2);
  assert.equal(telemetry.calls[0].actualInputTokens, 2_050);
  assert.equal(telemetry.calibrations.length, 1);
  assert.equal(telemetry.calibrations[0].estimatedInputTokens, 2_100);
  assert.equal(telemetry.calibrations[0].actualInputTokens, 2_050);
  assert.ok(Math.abs(telemetry.calibrations[0].ratio - 2_100 / 2_050) < 1e-9);
  assert.deepEqual(telemetry.warnings, []);
  assert.deepEqual(warnings, []);
});
