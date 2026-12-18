import { describe, expect, it } from "vitest";

import { readResponseModelId } from "./usage.js";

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
