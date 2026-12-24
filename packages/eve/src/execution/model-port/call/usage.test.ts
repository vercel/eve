import { describe, expect, it } from "vitest";

import {
  extractGatewayCostUsd,
  extractGatewayMarketCostUsd,
  extractProviderCostUsd,
  readResponseModelId,
  runUsageOf,
} from "./usage.js";
import { addTokenUsage, sameTokenUsage, usageSince } from "#shared/token-usage-math.js";

const response = (modelId: string) => ({
  id: "resp_1",
  messages: [],
  modelId,
  timestamp: new Date(0),
});

describe("readResponseModelId", () => {
  it("prefers the model the AI Gateway reports it served", () => {
    expect(
      readResponseModelId({
        providerMetadata: {
          gateway: { routing: { canonicalSlug: "openai/gpt-6.2-sol", finalProvider: "openai" } },
        },
        response: response("gpt-6.2-sol-2026-11-13"),
      }),
    ).toBe("openai/gpt-6.2-sol");
  });

  it("falls back to the response model id when the gateway reports no served model", () => {
    expect(
      readResponseModelId({
        providerMetadata: { gateway: { generationId: "gen_1", routing: { canonicalSlug: "" } } },
        response: response("gpt-6.2-sol-2026-11-13"),
      }),
    ).toBe("gpt-6.2-sol-2026-11-13");
    expect(
      readResponseModelId({ providerMetadata: undefined, response: response("claude-opus-5.5") }),
    ).toBe("claude-opus-5.5");
  });

  it("returns undefined when neither names a model", () => {
    expect(readResponseModelId({ providerMetadata: undefined, response: response("") })).toBe(
      undefined,
    );
  });
});

describe("provider cost and BYOK marketCostUsd extraction", () => {
  it("extracts Gateway cost first and falls back to OpenRouter usage cost", () => {
    expect(extractProviderCostUsd({ gateway: { cost: "0.012" } })).toBe(0.012);
    expect(
      extractProviderCostUsd({
        gateway: { cost: "0", marketCost: "0.02" },
        openrouter: { usage: { cost: 0.05 } },
      }),
    ).toBe(0);
    expect(extractProviderCostUsd({ openrouter: { usage: { cost: 0.03 } } })).toBe(0.03);
    expect(extractProviderCostUsd({ openrouter: { usage: { cost: "0.04" } } })).toBe(0.04);
    expect(extractGatewayCostUsd({ openrouter: { usage: { cost: 0.03 } } })).toBeUndefined();
    expect(extractProviderCostUsd({ gateway: { cost: "-1" } })).toBeUndefined();
  });

  it("preserves Gateway marketCostUsd alongside charged costUsd through usage math", () => {
    const metadata = { gateway: { cost: "0", marketCost: "0.02" } };
    expect(extractGatewayMarketCostUsd(metadata)).toBe(0.02);

    const a = runUsageOf({
      costUsd: extractProviderCostUsd(metadata),
      marketCostUsd: extractGatewayMarketCostUsd(metadata),
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } as never,
    })!;
    expect(a.costUsd).toBe(0);
    expect(a.marketCostUsd).toBe(0.02);

    const b = runUsageOf({
      costUsd: 0.01,
      marketCostUsd: 0.03,
      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } as never,
    })!;
    const sum = addTokenUsage(a, b);
    expect(sum.costUsd).toBe(0.01);
    expect(sum.marketCostUsd).toBe(0.05);
    expect(sameTokenUsage(a, { ...a, marketCostUsd: 0.09 })).toBe(false);
    expect(usageSince(sum, a).marketCostUsd).toBeCloseTo(0.03);
  });
});
