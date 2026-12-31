import { e2eAgentConfig } from "@eve-e2e/config";
import { defineAgent, defineDynamic, type DefinedAgent } from "eve";
import { mockModel } from "eve/evals";
import { defineHarness, textCompaction } from "eve/experimental/harness";

import {
  ASYNC_SIMULATED_DELAY_MS,
  COMPACTION_KEEP_RECENT_TOKENS,
  COMPACTION_THRESHOLD_TOKENS,
  detectScenarioFromMessages,
  OVERRIDE_TURN_CONTEXT_MARKER,
  respondToCompaction,
  respondToProductionStress,
  SCENARIO_CATALOG,
  SCENARIO_COMPACTION,
  SCENARIO_MEMORY,
  sleepMs,
  SYNTHETIC_OPAQUE_BLOB,
} from "./lib/scenarios";
import { createReadOnlyObserverHarness, telemetryHarness } from "./lib/telemetry";

const base = e2eAgentConfig();
const { model: _baseModel, modelContextWindowTokens: _baseWindow, ...agentConfig } = base;

const primaryStressModel = mockModel({
  modelId: "prod-stress-primary",
  respond: respondToProductionStress,
});

const workspaceRouterModel = mockModel({
  modelId: "prod-stress-workspace-router",
  respond: respondToProductionStress,
});

const compactionMockModel = mockModel({
  modelId: "prod-stress-compactor",
  respond: respondToCompaction,
});

const longHorizonCompact = textCompaction({
  keepRecentTokens: COMPACTION_KEEP_RECENT_TOKENS,
  model: compactionMockModel,
  thresholdTokens: COMPACTION_THRESHOLD_TOKENS,
}).layers[0]!.compact!;

const scenarioPolicyHarness = defineHarness({
  async instructions(ctx, below) {
    const blocks = await below();
    const scenario = detectScenarioFromMessages(await ctx.getHistory());
    if (scenario === SCENARIO_CATALOG) {
      return [
        ...blocks,
        {
          text: "Outer harness policy: preserve deterministic structured tool responses across catalog turns.",
        },
      ];
    }
    return blocks;
  },
  async selectTools(ctx, below) {
    return await below();
  },
  async turnContext(ctx, below) {
    if (ctx.input.includes(OVERRIDE_TURN_CONTEXT_MARKER)) {
      return [{ content: "TURN_CONTEXT_OVERRIDE=BETA_DIRECT", role: "user" }];
    }
    return await below();
  },
  async request(ctx, below) {
    const req = await below();
    if (ctx.purpose !== "turn") return req;
    const scenario = detectScenarioFromMessages(req.messages);
    if (scenario === SCENARIO_COMPACTION) {
      return {
        ...req,
        providerOptions: {
          ...req.providerOptions,
          synthetic: {
            opaqueBlob: SYNTHETIC_OPAQUE_BLOB,
            sessionTag: SCENARIO_COMPACTION,
            step: ctx.step,
          },
        },
      };
    }
    return req;
  },
  async compact(ctx, below) {
    const scenario = detectScenarioFromMessages(await ctx.getHistory());
    if (scenario === SCENARIO_COMPACTION) {
      return await longHorizonCompact(ctx, below);
    }
    return await below();
  },
});

const productionStressHarness = defineHarness([
  telemetryHarness,
  scenarioPolicyHarness,
  createReadOnlyObserverHarness("audit"),
  createReadOnlyObserverHarness("metrics"),
  createReadOnlyObserverHarness("trace"),
]);

const agent: DefinedAgent = defineAgent({
  ...agentConfig,
  defaultTools: false,
  experimental: {
    ...agentConfig.experimental,
    harness: productionStressHarness,
  },
  model: defineDynamic(async (ctx) => {
    const scenario = detectScenarioFromMessages(await ctx.messages());
    if (scenario === SCENARIO_MEMORY) {
      await sleepMs(ASYNC_SIMULATED_DELAY_MS);
      return {
        model: workspaceRouterModel,
        modelContextWindowTokens: 1_000_000,
      };
    }
    return {
      model: primaryStressModel,
      modelContextWindowTokens: 1_000_000,
    };
  }),
});

export default agent;
