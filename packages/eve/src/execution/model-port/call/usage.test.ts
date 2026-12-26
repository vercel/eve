import { describe, expect, it } from "vitest";

import { extractGatewayCostUsd, readResponseModelId, runUsageOf } from "./usage.js";
import { toJsonUsage } from "#harness/hitl/budget-request.js";
import { structuralProviderMetadata } from "#instrumentation/content-policy.js";
import {
  gatewayCostAttributes,
  readGatewayCostData,
} from "#instrumentation/tracing/eve/gateway.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { extractProviderCosts } from "#shared/provider-cost.js";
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
    expect(extractProviderCosts({ gateway: { cost: "0.012" } })).toEqual({ costUsd: 0.012 });
    expect(
      extractProviderCosts({
        gateway: { cost: "0", marketCost: "0.02" },
        openrouter: { usage: { cost: 0.05 } },
      }),
    ).toEqual({ costUsd: 0, marketCostUsd: 0.02 });
    expect(extractProviderCosts({ openrouter: { usage: { cost: 0.03 } } })).toEqual({
      costUsd: 0.03,
    });
    expect(extractProviderCosts({ openrouter: { usage: { cost: "0.04" } } })).toEqual({
      costUsd: 0.04,
    });
    expect(extractGatewayCostUsd({ openrouter: { usage: { cost: 0.03 } } })).toBeUndefined();
    expect(extractProviderCosts({ gateway: { cost: "-1" } })).toEqual({});
    expect(extractProviderCosts({ gateway: { cost: "0x10" } })).toEqual({});
  });

  it("preserves Gateway marketCostUsd alongside charged costUsd through usage math", () => {
    const metadata = { gateway: { cost: "0", marketCost: "0.02" } };
    expect(extractProviderCosts(metadata)).toEqual({ costUsd: 0, marketCostUsd: 0.02 });

    const a = runUsageOf({
      ...extractProviderCosts(metadata),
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

  it("accumulates marketCostUsd across multiple usage.recorded facts in session fold", () => {
    const view = emptySessionView();
    const record = (index: number, usage: { costUsd?: number; marketCostUsd?: number }) =>
      foldReceivedEvent(view, {
        at: 1000 + index,
        data: {
          kind: "model",
          owner: { runId: "run_1" },
          usage: {
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            inputTokens: 10,
            outputTokens: 5,
            ...usage,
          },
        },
        index,
        type: "usage.recorded",
      } as never);

    record(0, { costUsd: 0, marketCostUsd: 0.02 });
    expect(view.usage.total.marketCostUsd).toBeCloseTo(0.02);
    expect(view.usage.byKind.model?.marketCostUsd).toBeCloseTo(0.02);

    record(1, { marketCostUsd: 0.03 });
    expect(view.usage.total.costUsd).toBe(0);
    expect(view.usage.total.marketCostUsd).toBeCloseTo(0.05);
    expect(view.usage.byKind.model?.marketCostUsd).toBeCloseTo(0.05);
    expect(toJsonUsage(view.usage.total)).toMatchObject({ costUsd: 0, marketCostUsd: 0.05 });
    expect(
      "marketCostUsd" in
        toJsonUsage({ cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1, outputTokens: 1 }),
    ).toBe(false);
  });

  it("keeps telemetry cost parsing and structuralProviderMetadata consistent for Gateway and OpenRouter", () => {
    const openrouterMeta = { openrouter: { usage: { cost: 0.07, secret: "drop-me" } } };
    expect(structuralProviderMetadata(openrouterMeta)).toEqual({
      openrouter: { usage: { cost: 0.07 } },
    });
    const orData = readGatewayCostData(structuralProviderMetadata(openrouterMeta));
    expect(orData?.cost).toBe(0.07);
    expect(gatewayCostAttributes(orData!)).toMatchObject({ "gen_ai.usage.cost": 0.07 });

    const byokMeta = { gateway: { cost: "0", marketCost: "0.025", negative: "-5" } };
    const byokData = readGatewayCostData(structuralProviderMetadata(byokMeta));
    expect(byokData?.cost).toBe(0);
    expect(byokData?.marketCost).toBe(0.025);
    expect(gatewayCostAttributes(byokData!)).toMatchObject({
      "gen_ai.usage.cost": 0,
      "gen_ai.usage.market_cost": 0.025,
    });
    expect(readGatewayCostData({ gateway: { cost: -1, marketCost: -2 } })).toMatchObject({
      cost: undefined,
      marketCost: undefined,
    });
  });
});
