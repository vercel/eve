import { describe, expect, it } from "vitest";

import { webSearch } from "#tools/provided/web-search.js";

describe("webSearch", () => {
  it.each(["parallel", "exa"] as const)("configures the %s provider", (provider) => {
    expect(webSearch({ provider })).toMatchObject({
      kind: "eve:web-search-tool",
      provider,
    });
  });

  it("configures Exa providerOptions on provider: exa and fallback: exa", () => {
    const providerOptions = {
      exa: {
        contents: { highlights: { maxCharacters: 200 } },
        numResults: 5,
      },
    };
    expect(webSearch({ provider: "exa", providerOptions })).toMatchObject({
      kind: "eve:web-search-tool",
      provider: "exa",
      providerOptions,
    });
    expect(webSearch({ fallback: "exa", provider: "native", providerOptions })).toMatchObject({
      fallback: "exa",
      kind: "eve:web-search-tool",
      provider: "native",
      providerOptions,
    });
  });
});
