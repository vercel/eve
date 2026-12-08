import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createModelMetadata } from "#internal/model-catalog.js";
import type { GatewayCatalogModel } from "#shared/gateway-model-catalog.js";
import {
  formatGatewayModelResolutionError,
  resolveGatewayModelQuery,
  supportedReasoningLevels,
} from "#runtime/agent/gateway-model-resolution.js";

function model(
  overrides: Partial<GatewayCatalogModel> & { readonly id: string; readonly name: string },
): GatewayCatalogModel {
  return {
    owned_by: overrides.id.split("/")[0] ?? "",
    reasoningEfforts: [],
    tags: ["tool-use"],
    toggleReasoning: false,
    type: "language",
    ...overrides,
  };
}

const CATALOG: readonly GatewayCatalogModel[] = [
  model({
    contextWindow: 1_000_000,
    id: "anthropic/claude-opus-5.5",
    name: "Claude Opus 5.5",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    released: 500,
    toggleReasoning: false,
  }),
  model({
    contextWindow: 1_000_000,
    id: "anthropic/claude-opus-5.5-fast",
    name: "Claude Opus 5.5 Fast",
    reasoningEfforts: ["low", "medium", "high"],
    released: 490,
  }),
  model({
    contextWindow: 1_000_000,
    id: "anthropic/claude-opus-5.5-thinking",
    name: "Claude Opus 5.5 Thinking",
    reasoningEfforts: ["medium", "high"],
    released: 485,
  }),
  model({
    contextWindow: 200_000,
    id: "anthropic/claude-opus-5",
    name: "Claude Opus 5",
    reasoningEfforts: ["low", "high"],
    released: 400,
    toggleReasoning: true,
  }),
  model({
    contextWindow: 200_000,
    id: "anthropic/claude-opus-4.8",
    name: "Claude Opus 4.8",
    reasoningEfforts: ["low", "high"],
    released: 300,
  }),
  model({
    contextWindow: 200_000,
    id: "anthropic/claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    reasoningEfforts: ["low", "medium", "high"],
    released: 450,
  }),
  model({
    contextWindow: 400_000,
    id: "openai/gpt-5.5",
    name: "GPT-5.5",
    reasoningEfforts: ["minimal", "low", "medium", "high"],
    released: 470,
  }),
  model({
    contextWindow: 128_000,
    id: "openai/gpt-4o",
    name: "GPT-4o",
    reasoningEfforts: [],
    released: 200,
  }),
  model({
    id: "meta/llama-no-tools",
    name: "Llama No Tools",
    tags: ["chat"],
    type: "language",
  }),
  model({
    id: "openai/dall-e-3",
    name: "DALL-E 3",
    tags: [],
    type: "image",
  }),
];

describe("resolveGatewayModelQuery", () => {
  it("resolves exact IDs case-insensitively and preserves canonical casing", () => {
    const result = resolveGatewayModelQuery(
      { model: "  ANTHROPIC/CLAUDE-OPUS-5.5  ", reasoning: "high" },
      CATALOG,
    );
    expect(result).toEqual({
      kind: "resolved",
      model: CATALOG[0],
      supportedReasoning: ["low", "medium", "high", "xhigh"],
    });
  });

  it("never auto-selects another model for a slash-qualified ID without an exact match", () => {
    const result = resolveGatewayModelQuery({ model: "anthropic/claude-opus-5.9" }, CATALOG);
    expect(result.kind).toBe("unknown");
    if (result.kind === "unknown") {
      expect(result.candidates[0]?.id).toBe("anthropic/claude-opus-5.5");
      expect(result.candidates.every((c) => c.id !== "anthropic/claude-opus-5.9")).toBe(true);
    }
  });

  it("resolves exact normalized slug or display name in Tier 2", () => {
    expect(resolveGatewayModelQuery({ model: "claude-sonnet-4.6" }, CATALOG)).toMatchObject({
      kind: "resolved",
      model: { id: "anthropic/claude-sonnet-4.6" },
    });
    expect(resolveGatewayModelQuery({ model: "GPT-4o" }, CATALOG)).toMatchObject({
      kind: "resolved",
      model: { id: "openai/gpt-4o" },
    });
  });

  it("suppresses variant siblings when base exists unless query names the variant", () => {
    expect(resolveGatewayModelQuery({ model: "opus 5.5" }, CATALOG)).toMatchObject({
      kind: "resolved",
      model: { id: "anthropic/claude-opus-5.5" },
    });
    expect(resolveGatewayModelQuery({ model: "opus 5.5 fast" }, CATALOG)).toMatchObject({
      kind: "resolved",
      model: { id: "anthropic/claude-opus-5.5-fast" },
    });
    expect(resolveGatewayModelQuery({ model: "opus 5.5 thinking" }, CATALOG)).toMatchObject({
      kind: "resolved",
      model: { id: "anthropic/claude-opus-5.5-thinking" },
    });
  });

  it("falls back to dot-split token matching so 'opus 5 5' resolves to 5.5 without colliding with 5", () => {
    expect(resolveGatewayModelQuery({ model: "opus 5 5" }, CATALOG)).toMatchObject({
      kind: "resolved",
      model: { id: "anthropic/claude-opus-5.5" },
    });
    expect(resolveGatewayModelQuery({ model: "opus 5" }, CATALOG)).toMatchObject({
      kind: "resolved",
      model: { id: "anthropic/claude-opus-5" },
    });
  });

  it("returns ambiguous matches sorted newest released first, then alphabetical, capped at 8", () => {
    const result = resolveGatewayModelQuery({ model: "opus" }, CATALOG);
    expect(result.kind).toBe("ambiguous");
    if (result.kind === "ambiguous") {
      expect(result.candidates.map((c) => c.id)).toEqual([
        "anthropic/claude-opus-5.5",
        "anthropic/claude-opus-5",
        "anthropic/claude-opus-4.8",
      ]);
    }

    const many = Array.from({ length: 12 }, (_, index) =>
      model({
        id: `vendor/nova-${String(index).padStart(2, "0")}`,
        name: `Nova ${String(index)}`,
        released: index < 4 ? 100 : index,
      }),
    );
    const capped = resolveGatewayModelQuery({ model: "nova" }, many);
    expect(capped.kind).toBe("ambiguous");
    if (capped.kind === "ambiguous") {
      expect(capped.candidates).toHaveLength(8);
      expect(capped.candidates.slice(0, 4).map((c) => c.id)).toEqual([
        "vendor/nova-00",
        "vendor/nova-01",
        "vendor/nova-02",
        "vendor/nova-03",
      ]);
    }
  });

  it("returns closest matches for near-miss names and an empty list for unrelated queries", () => {
    const close = resolveGatewayModelQuery({ model: "opus 5.9" }, CATALOG);
    expect(close.kind).toBe("unknown");
    if (close.kind === "unknown") {
      expect(close.candidates.map((c) => c.id)).toContain("anthropic/claude-opus-5.5");
      expect(close.candidates.map((c) => c.id)).toContain("anthropic/claude-opus-4.8");
      expect(close.candidates.map((c) => c.id)).not.toContain("openai/gpt-5.5");
    }

    const unrelated = resolveGatewayModelQuery({ model: "skldjf" }, CATALOG);
    expect(unrelated).toEqual({ candidates: [], kind: "unknown", query: "skldjf" });
  });

  it("rejects exact IDs for non-tool-use language models and non-language models", () => {
    expect(resolveGatewayModelQuery({ model: "meta/llama-no-tools" }, CATALOG)).toEqual({
      kind: "not-tool-capable",
      model: CATALOG[8],
    });
    expect(resolveGatewayModelQuery({ model: "openai/dall-e-3" }, CATALOG)).toEqual({
      kind: "not-tool-capable",
      model: CATALOG[9],
    });
  });

  it("validates reasoning capabilities including toggleReasoning and skips capability check when degraded", () => {
    expect(supportedReasoningLevels(CATALOG[3]!)).toEqual(["none", "low", "high"]);
    expect(
      resolveGatewayModelQuery({ model: "anthropic/claude-opus-5", reasoning: "none" }, CATALOG),
    ).toMatchObject({ kind: "resolved", model: { id: "anthropic/claude-opus-5" } });

    expect(
      resolveGatewayModelQuery({ model: "anthropic/claude-opus-5.5", reasoning: "none" }, CATALOG),
    ).toEqual({
      kind: "unsupported-reasoning",
      model: CATALOG[0],
      requested: "none",
      supported: ["low", "medium", "high", "xhigh"],
    });

    expect(
      resolveGatewayModelQuery({ model: "openai/gpt-4o", reasoning: "high" }, CATALOG),
    ).toEqual({
      kind: "unsupported-reasoning",
      model: CATALOG[7],
      requested: "high",
      supported: [],
    });

    expect(
      resolveGatewayModelQuery({ model: "openai/gpt-4o", reasoning: "provider-default" }, CATALOG),
    ).toMatchObject({ kind: "resolved", model: { id: "openai/gpt-4o" } });

    expect(
      resolveGatewayModelQuery(
        { hasCapabilities: false, model: "openai/gpt-4o", reasoning: "high" },
        CATALOG,
      ),
    ).toMatchObject({ kind: "resolved", model: { id: "openai/gpt-4o" } });
  });

  it("rejects empty, overlong, and malformed reasoning queries", () => {
    expect(resolveGatewayModelQuery({ model: "   " }, CATALOG).kind).toBe("invalid-query");
    expect(resolveGatewayModelQuery({ model: "a".repeat(161) }, CATALOG).kind).toBe(
      "invalid-query",
    );
    expect(
      resolveGatewayModelQuery({ model: "opus 5.5", reasoning: "max" as never }, CATALOG),
    ).toEqual({ kind: "invalid-reasoning", requested: "max" });
  });

  it("formats actionable errors with candidate reasoning levels and retry guidance", () => {
    const ambiguous = resolveGatewayModelQuery({ model: "opus" }, CATALOG);
    expect(ambiguous.kind).toBe("ambiguous");
    if (ambiguous.kind === "ambiguous") {
      const formatted = formatGatewayModelResolutionError(ambiguous, "agent", true);
      expect(formatted).toContain(
        "- anthropic/claude-opus-5.5 (Claude Opus 5.5) — reasoning: low, medium, high, xhigh",
      );
      expect(formatted).toContain(
        "- anthropic/claude-opus-5 (Claude Opus 5) — reasoning: none, low, high",
      );
      expect(formatted).toContain("Retry agent without taskId");
    }

    const unsupported = resolveGatewayModelQuery(
      { model: "openai/gpt-4o", reasoning: "high" },
      CATALOG,
    );
    expect(unsupported.kind).toBe("unsupported-reasoning");
    if (unsupported.kind === "unsupported-reasoning") {
      const formatted = formatGatewayModelResolutionError(unsupported, "agent", true);
      expect(formatted).toContain("does not support configurable reasoning");
      expect(formatted).toContain("Retry agent without taskId");
    }
  });
});

describe("loadGatewayModelCatalog caching and fallback", () => {
  const metadata = createModelMetadata({
    catalog: {
      models: [
        {
          providers: [
            {
              contextWindowTokens: 200_000,
              provider: "anthropic",
              providerModelId: "claude-opus-5",
            },
          ],
          slug: "anthropic/claude-opus-5",
        },
      ],
      providerAliases: {},
    },
    fetchedAt: "2026-12-08T00:00:00.000Z",
  });

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("caches within TTL, deduplicates in-flight fetches, and serves stale during failure cooldown", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      )
      .mockRejectedValueOnce(new Error("gateway down"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                context_window: 1_000_000,
                id: "anthropic/claude-opus-5.5",
                name: "Claude Opus 5.5",
                owned_by: "anthropic",
                tags: ["tool-use"],
                type: "language",
              },
            ],
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { loadGatewayModelCatalog } = await import("#runtime/agent/gateway-model-resolution.js");
    const modelMetadata = vi.fn(async () => metadata);

    const first = loadGatewayModelCatalog(modelMetadata);
    const second = loadGatewayModelCatalog(modelMetadata);
    resolveFetch!(
      new Response(
        JSON.stringify({
          data: [
            {
              context_window: 200_000,
              id: "anthropic/claude-opus-5",
              name: "Claude Opus 5",
              owned_by: "anthropic",
              tags: ["tool-use"],
              type: "language",
            },
          ],
        }),
        { status: 200 },
      ),
    );
    const [a, b] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-5"]);
    expect(b.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-5"]);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await loadGatewayModelCatalog(modelMetadata);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    const stale = await loadGatewayModelCatalog(modelMetadata);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(stale.hasCapabilities).toBe(true);
    expect(stale.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-5"]);

    await vi.advanceTimersByTimeAsync(30 * 1000);
    await loadGatewayModelCatalog(modelMetadata);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(31 * 1000);
    const refreshed = await loadGatewayModelCatalog(modelMetadata);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(refreshed.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-5.5"]);
  });

  it("falls back to build-time modelMetadata without capability validation on cold-start failure", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("error", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const { loadGatewayModelCatalog } = await import("#runtime/agent/gateway-model-resolution.js");
    const degraded = await loadGatewayModelCatalog(async () => metadata);

    expect(degraded.hasCapabilities).toBe(false);
    expect(degraded.models).toEqual([
      expect.objectContaining({
        contextWindow: 200_000,
        id: "anthropic/claude-opus-5",
        tags: ["tool-use"],
        type: "language",
      }),
    ]);
  });

  it("does not cache an empty catalog response and retries after cooldown", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [
              {
                context_window: 1_000_000,
                id: "anthropic/claude-opus-5.5",
                name: "Claude Opus 5.5",
                owned_by: "anthropic",
                tags: ["tool-use"],
                type: "language",
              },
            ],
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { loadGatewayModelCatalog } = await import("#runtime/agent/gateway-model-resolution.js");
    const degraded = await loadGatewayModelCatalog(async () => metadata);
    expect(degraded.hasCapabilities).toBe(false);
    expect(degraded.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-5"]);

    await vi.advanceTimersByTimeAsync(30 * 1000);
    await loadGatewayModelCatalog(async () => metadata);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(31 * 1000);
    const recovered = await loadGatewayModelCatalog(async () => metadata);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(recovered.hasCapabilities).toBe(true);
    expect(recovered.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-5.5"]);
  });

  it("rejects oversized catalog responses over 8 MB and falls back safely", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("{}", {
        headers: { "content-length": String(9 * 1024 * 1024) },
        status: 200,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { loadGatewayModelCatalog } = await import("#runtime/agent/gateway-model-resolution.js");
    const degraded = await loadGatewayModelCatalog(async () => metadata);

    expect(degraded.hasCapabilities).toBe(false);
    expect(degraded.models.map((m) => m.id)).toEqual(["anthropic/claude-opus-5"]);
  });
});
