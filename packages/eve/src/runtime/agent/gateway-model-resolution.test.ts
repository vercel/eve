import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createModelMetadata } from "#internal/model-catalog.js";

function catalogEntry(overrides: {
  readonly context_window?: number;
  readonly id: string;
  readonly name: string;
  readonly owned_by?: string;
  readonly reasoning_options?: readonly unknown[];
  readonly released?: number;
  readonly tags?: readonly string[];
  readonly type?: string;
}) {
  return {
    owned_by: overrides.id.split("/")[0] ?? "",
    tags: ["tool-use"],
    type: "language",
    ...overrides,
  };
}

const RAW_CATALOG = [
  catalogEntry({
    context_window: 1_000_000,
    id: "anthropic/claude-opus-5.5",
    name: "Claude Opus 5.5",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
    released: 500,
  }),
  catalogEntry({
    context_window: 1_000_000,
    id: "anthropic/claude-opus-5.5-fast",
    name: "Claude Opus 5.5 Fast",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
    released: 490,
  }),
  catalogEntry({
    context_window: 1_000_000,
    id: "anthropic/claude-opus-5.5-thinking",
    name: "Claude Opus 5.5 Thinking",
    reasoning_options: [{ type: "effort", values: ["medium", "high"] }],
    released: 485,
  }),
  catalogEntry({
    context_window: 200_000,
    id: "anthropic/claude-opus-5",
    name: "Claude Opus 5",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }, { type: "toggle" }],
    released: 400,
  }),
  catalogEntry({
    context_window: 200_000,
    id: "anthropic/claude-opus-4.8",
    name: "Claude Opus 4.8",
    reasoning_options: [{ type: "effort", values: ["low", "high"] }],
    released: 300,
  }),
  catalogEntry({
    context_window: 200_000,
    id: "anthropic/claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
    released: 450,
  }),
  catalogEntry({
    context_window: 400_000,
    id: "openai/gpt-5.4",
    name: "GPT-5.4",
    reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high"] }],
    released: 465,
  }),
  catalogEntry({
    context_window: 400_000,
    id: "openai/gpt-5.5",
    name: "GPT-5.5",
    reasoning_options: [{ type: "effort", values: ["minimal", "low", "medium", "high"] }],
    released: 470,
  }),
  catalogEntry({
    context_window: 128_000,
    id: "openai/gpt-4o",
    name: "GPT-4o",
    released: 200,
  }),
  catalogEntry({
    id: "meta/llama-no-tools",
    name: "Llama No Tools",
    tags: ["chat"],
    type: "language",
  }),
  catalogEntry({
    id: "openai/dall-e-3",
    name: "DALL-E 3",
    tags: [],
    type: "image",
  }),
];

const emptyMetadata = createModelMetadata(null);
const fallbackMetadata = createModelMetadata({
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
      {
        providers: [
          {
            contextWindowTokens: 256_000,
            provider: "openai",
            providerModelId: "gpt-4o",
          },
        ],
        slug: "openai/gpt-4o",
      },
    ],
    providerAliases: {},
  },
  fetchedAt: "2026-12-08T00:00:00.000Z",
});

function jsonResponse(data: readonly unknown[]): Response {
  return new Response(JSON.stringify({ data }), { status: 200 });
}

describe("resolveOpenAgentModel", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function loadWithCatalog(data: readonly unknown[] = RAW_CATALOG) {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(data));
    vi.stubGlobal("fetch", fetchMock);
    const [{ resolveOpenAgentModel }, { NonRetryableError }] = await Promise.all([
      import("#runtime/agent/gateway-model-resolution.js"),
      import("#shared/run-errors.js"),
    ]);
    return { NonRetryableError, fetchMock, resolveOpenAgentModel };
  }

  it("resolves exact IDs case-insensitively and never auto-selects another model for unknown slash IDs", async () => {
    const { NonRetryableError, resolveOpenAgentModel } = await loadWithCatalog();

    await expect(
      resolveOpenAgentModel({
        model: "  ANTHROPIC/CLAUDE-OPUS-5.5  ",
        modelMetadata: async () => emptyMetadata,
        reasoning: "high",
        toolName: "agent",
      }),
    ).resolves.toEqual({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5.5",
      reasoning: "high",
    });

    await expect(
      resolveOpenAgentModel({
        model: "anthropic/claude-opus-5.9",
        modelMetadata: async () => emptyMetadata,
        toolName: "agent",
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(NonRetryableError);
      expect((error as Error).message).toContain(
        'Unknown AI Gateway model "anthropic/claude-opus-5.9"',
      );
      expect((error as Error).message).toContain("- anthropic/claude-opus-5.5 (Claude Opus 5.5)");
      return true;
    });
  });

  it("resolves normalized slugs, names, variant suppression, and dot-split tokens without matching transposed digits", async () => {
    const { NonRetryableError, resolveOpenAgentModel } = await loadWithCatalog();
    const resolve = (model: string) =>
      resolveOpenAgentModel({
        model,
        modelMetadata: async () => emptyMetadata,
        toolName: "agent",
      });

    await expect(resolve("claude-sonnet-4.6")).resolves.toMatchObject({
      id: "anthropic/claude-sonnet-4.6",
      reasoning: "provider-default",
    });
    await expect(resolve("GPT-4o")).resolves.toMatchObject({ id: "openai/gpt-4o" });
    await expect(resolve("opus 5.5")).resolves.toMatchObject({ id: "anthropic/claude-opus-5.5" });
    await expect(resolve("opus 5.5 fast")).resolves.toMatchObject({
      id: "anthropic/claude-opus-5.5-fast",
    });
    await expect(resolve("opus 5.5 thinking")).resolves.toMatchObject({
      id: "anthropic/claude-opus-5.5-thinking",
    });
    await expect(resolve("opus 5 5")).resolves.toMatchObject({ id: "anthropic/claude-opus-5.5" });
    await expect(resolve("opus 5")).resolves.toMatchObject({ id: "anthropic/claude-opus-5" });

    for (const transposed of ["gpt-4.5", "gpt 4 5"]) {
      await expect(resolve(transposed)).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(NonRetryableError);
        expect((error as Error).message).toContain(`Unknown AI Gateway model "${transposed}"`);
        return true;
      });
    }
  });

  it("formats ambiguous matches newest-first, alphabetical on ties, capped at 8", async () => {
    const { NonRetryableError, resolveOpenAgentModel } = await loadWithCatalog();

    await expect(
      resolveOpenAgentModel({
        model: "opus",
        modelMetadata: async () => emptyMetadata,
        toolName: "agent",
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(NonRetryableError);
      const message = (error as Error).message;
      const opus55 = message.indexOf(
        "- anthropic/claude-opus-5.5 (Claude Opus 5.5) — reasoning: low, medium, high, xhigh",
      );
      const opus5 = message.indexOf(
        "- anthropic/claude-opus-5 (Claude Opus 5) — reasoning: none, low, high",
      );
      const opus48 = message.indexOf(
        "- anthropic/claude-opus-4.8 (Claude Opus 4.8) — reasoning: low, high",
      );
      expect(opus55).toBeGreaterThan(-1);
      expect(opus5).toBeGreaterThan(opus55);
      expect(opus48).toBeGreaterThan(opus5);
      expect(message).toContain("Retry agent without taskId");
      return true;
    });

    vi.resetModules();
    const many = Array.from({ length: 12 }, (_, index) =>
      catalogEntry({
        id: `vendor/nova-${String(index).padStart(2, "0")}`,
        name: `Nova ${String(index)}`,
        released: index < 4 ? 100 : index,
      }),
    );
    const { resolveOpenAgentModel: resolveMany } = await loadWithCatalog(many);

    await expect(
      resolveMany({
        model: "nova",
        modelMetadata: async () => emptyMetadata,
        toolName: "agent",
      }),
    ).rejects.toSatisfy((error: unknown) => {
      const candidateLines = (error as Error).message
        .split("\n")
        .filter((line) => line.startsWith("- "));
      expect(candidateLines).toHaveLength(8);
      expect(candidateLines.slice(0, 4)).toEqual([
        "- vendor/nova-00 (Nova 0)",
        "- vendor/nova-01 (Nova 1)",
        "- vendor/nova-02 (Nova 2)",
        "- vendor/nova-03 (Nova 3)",
      ]);
      return true;
    });
  });

  it("suggests closest matches for near misses, none for unrelated queries, and rejects empty/overlong/non-tool queries", async () => {
    const { resolveOpenAgentModel } = await loadWithCatalog();
    const resolve = (model: string) =>
      resolveOpenAgentModel({
        model,
        modelMetadata: async () => emptyMetadata,
        toolName: "agent",
      });

    await expect(resolve("opus 5.9")).rejects.toSatisfy((error: unknown) => {
      const message = (error as Error).message;
      expect(message).toContain("anthropic/claude-opus-5.5");
      expect(message).toContain("anthropic/claude-opus-4.8");
      expect(message).not.toContain("openai/gpt-5.5");
      return true;
    });

    await expect(resolve("skldjf")).rejects.toThrow("No similar tool-capable language models");
    await expect(resolve("   ")).rejects.toThrow("Model must be a non-empty string.");
    await expect(resolve("a".repeat(161))).rejects.toThrow("Model query is too long");
    await expect(resolve("meta/llama-no-tools")).rejects.toThrow(
      "not a tool-capable language model",
    );
    await expect(resolve("openai/dall-e-3")).rejects.toThrow("not a tool-capable language model");
  });

  it("validates reasoning efforts including toggleReasoning and non-reasoning models", async () => {
    const { resolveOpenAgentModel } = await loadWithCatalog();

    await expect(
      resolveOpenAgentModel({
        model: "anthropic/claude-opus-5",
        modelMetadata: async () => emptyMetadata,
        reasoning: "none",
        toolName: "agent",
      }),
    ).resolves.toMatchObject({ id: "anthropic/claude-opus-5", reasoning: "none" });

    await expect(
      resolveOpenAgentModel({
        model: "anthropic/claude-opus-5.5",
        modelMetadata: async () => emptyMetadata,
        reasoning: "none",
        toolName: "agent",
      }),
    ).rejects.toThrow("Supported reasoning levels: low, medium, high, xhigh");

    await expect(
      resolveOpenAgentModel({
        model: "openai/gpt-4o",
        modelMetadata: async () => emptyMetadata,
        reasoning: "high",
        toolName: "agent",
      }),
    ).rejects.toThrow("does not support configurable reasoning effort");

    await expect(
      resolveOpenAgentModel({
        model: "openai/gpt-4o",
        modelMetadata: async () => emptyMetadata,
        reasoning: "provider-default",
        toolName: "agent",
      }),
    ).resolves.toMatchObject({ id: "openai/gpt-4o", reasoning: "provider-default" });
  });

  it("falls back to build metadata for missing context_window and degrades cleanly when modelMetadata rejects", async () => {
    const { resolveOpenAgentModel } = await loadWithCatalog([
      catalogEntry({
        id: "openai/gpt-4o",
        name: "GPT-4o",
        released: 200,
      }),
    ]);

    await expect(
      resolveOpenAgentModel({
        model: "openai/gpt-4o",
        modelMetadata: async () => fallbackMetadata,
        toolName: "agent",
      }),
    ).resolves.toEqual({
      contextWindowTokens: 256_000,
      id: "openai/gpt-4o",
      reasoning: "provider-default",
    });

    await expect(
      resolveOpenAgentModel({
        model: "openai/gpt-4o",
        modelMetadata: async () => {
          throw new Error("corrupt metadata");
        },
        toolName: "agent",
      }),
    ).resolves.toEqual({
      id: "openai/gpt-4o",
      reasoning: "provider-default",
    });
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
        jsonResponse([
          catalogEntry({
            context_window: 1_000_000,
            id: "anthropic/claude-opus-5.5",
            name: "Claude Opus 5.5",
          }),
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { resolveOpenAgentModel } = await import("#runtime/agent/gateway-model-resolution.js");
    const resolve = (model: string) =>
      resolveOpenAgentModel({
        model,
        modelMetadata: async () => fallbackMetadata,
        toolName: "agent",
      });

    const first = resolve("opus 5");
    const second = resolve("opus 5");
    resolveFetch!(
      jsonResponse([
        catalogEntry({
          context_window: 200_000,
          id: "anthropic/claude-opus-5",
          name: "Claude Opus 5",
        }),
      ]),
    );
    const [a, b] = await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a.id).toBe("anthropic/claude-opus-5");
    expect(b.id).toBe("anthropic/claude-opus-5");

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await expect(resolve("opus 5")).resolves.toMatchObject({ id: "anthropic/claude-opus-5" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    await expect(resolve("opus 5")).resolves.toMatchObject({ id: "anthropic/claude-opus-5" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(30 * 1000);
    await expect(resolve("opus 5")).resolves.toMatchObject({ id: "anthropic/claude-opus-5" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(31 * 1000);
    await expect(resolve("opus 5.5")).resolves.toMatchObject({ id: "anthropic/claude-opus-5.5" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("falls back to build-time modelMetadata without capability checks on cold-start failure, and fails clearly when both are empty", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("error", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const { resolveOpenAgentModel } = await import("#runtime/agent/gateway-model-resolution.js");

    await expect(
      resolveOpenAgentModel({
        model: "anthropic/claude-opus-5",
        modelMetadata: async () => fallbackMetadata,
        reasoning: "high",
        toolName: "agent",
      }),
    ).resolves.toEqual({
      contextWindowTokens: 200_000,
      id: "anthropic/claude-opus-5",
      reasoning: "high",
    });

    await expect(
      resolveOpenAgentModel({
        model: "opus 5.5",
        modelMetadata: async () => emptyMetadata,
        toolName: "agent",
      }),
    ).rejects.toThrow("because the AI Gateway model catalog is unavailable");
  });

  it("does not cache an empty catalog response and retries after cooldown", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(
        jsonResponse([
          catalogEntry({
            context_window: 1_000_000,
            id: "anthropic/claude-opus-5.5",
            name: "Claude Opus 5.5",
          }),
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const { resolveOpenAgentModel } = await import("#runtime/agent/gateway-model-resolution.js");
    const resolve = (model: string) =>
      resolveOpenAgentModel({
        model,
        modelMetadata: async () => fallbackMetadata,
        toolName: "agent",
      });

    await expect(resolve("anthropic/claude-opus-5")).resolves.toMatchObject({
      contextWindowTokens: 200_000,
      id: "anthropic/claude-opus-5",
    });

    await vi.advanceTimersByTimeAsync(30 * 1000);
    await expect(resolve("anthropic/claude-opus-5")).resolves.toMatchObject({
      id: "anthropic/claude-opus-5",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(31 * 1000);
    await expect(resolve("opus 5.5")).resolves.toMatchObject({
      contextWindowTokens: 1_000_000,
      id: "anthropic/claude-opus-5.5",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects oversized catalog responses (header and streamed body without content-length) and falls back safely", async () => {
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(3 * 1024 * 1024);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("{}", {
          headers: { "content-length": String(9 * 1024 * 1024) },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response(oversizedStream, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const { resolveOpenAgentModel } = await import("#runtime/agent/gateway-model-resolution.js");

    await expect(
      resolveOpenAgentModel({
        model: "anthropic/claude-opus-5",
        modelMetadata: async () => fallbackMetadata,
        toolName: "agent",
      }),
    ).resolves.toMatchObject({ id: "anthropic/claude-opus-5" });

    await vi.advanceTimersByTimeAsync(61 * 1000);
    await expect(
      resolveOpenAgentModel({
        model: "anthropic/claude-opus-5",
        modelMetadata: async () => fallbackMetadata,
        toolName: "agent",
      }),
    ).resolves.toMatchObject({ id: "anthropic/claude-opus-5" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
