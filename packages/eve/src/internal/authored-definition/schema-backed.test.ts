import { describe, expect, it } from "vitest";
import { z as z3 } from "zod/v3";
import { z } from "zod";

import { defineDynamic } from "#dynamic/definition.js";
import { defineTool, disableTool } from "#tools/definition.js";
import { once } from "#tools/approval/policies.js";
import { webSearch } from "#tools/provided/web-search.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";
import { normalizeToolDefinition } from "#internal/authored-definition/schema-backed.js";

const FAILURE_MESSAGE = "Expected the tool export to match the public eve shape.";

describe("normalizeToolDefinition", () => {
  it("returns a tool entry for a real defineTool default export", () => {
    const tool = defineTool({
      description: "Echoes the input back to the caller.",
      inputSchema: z.object({}),
      execute(input) {
        return input;
      },
    });

    const entry = normalizeToolDefinition(tool, FAILURE_MESSAGE);

    expect(entry.kind).toBe("tool");
    if (entry.kind !== "tool") {
      throw new Error("expected tool kind");
    }
    expect(entry.definition.description).toBe("Echoes the input back to the caller.");
    expect(typeof entry.definition.execute).toBe("function");
  });

  it.each([
    [{ title: 42 }, '"title" must be a non-empty string'],
    [{ title: "" }, '"title" must be a non-empty string'],
    [{ title: " \t" }, '"title" must be a non-empty string'],
    [{ annotations: null }, '"annotations" must be a plain object'],
    [{ annotations: [] }, '"annotations" must be a plain object'],
    [{ annotations: new Date(0) }, '"annotations" must be a plain object'],
    [{ annotations: { title: "Nested title" } }, 'Unknown key "annotations.title"'],
    [{ annotations: { readOnlyHint: "true" } }, '"annotations.readOnlyHint" must be a boolean'],
    [{ annotations: { idempotentHint: null } }, '"annotations.idempotentHint" must be a boolean'],
  ])("rejects invalid MCP metadata %j at definition and compile time", (metadata, detail) => {
    const definition = {
      description: "Lists recipes.",
      inputSchema: z.object({}),
      execute: () => null,
      ...(metadata as Record<string, unknown>),
    };
    expect(() => defineTool(definition)).toThrow(`defineTool: ${detail}`);
    expect(() =>
      defineWorkflowTool({
        description: "Lists recipes.",
        inputSchema: z.object({}),
        execute: async () => null,
        ...(metadata as Record<string, unknown>),
      } as never),
    ).toThrow(`defineWorkflowTool: ${detail}`);
    expect(() => normalizeToolDefinition(definition, FAILURE_MESSAGE)).toThrow(
      `${FAILURE_MESSAGE} ${detail}`,
    );
  });

  it("omits empty or all-undefined annotations, rejects Symbol keys, and accepts null-prototype objects", () => {
    for (const annotations of [{}, { readOnlyHint: undefined }]) {
      const entry = normalizeToolDefinition(
        defineTool({
          annotations,
          description: "Lists recipes.",
          inputSchema: z.object({}),
          execute: () => null,
        }),
        FAILURE_MESSAGE,
      );
      expect(entry.kind).toBe("tool");
      if (entry.kind !== "tool") throw new Error("expected tool kind");
      expect(entry.definition).not.toHaveProperty("annotations");
    }

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      readOnlyHint: true,
    });
    const entry = normalizeToolDefinition(
      defineTool({
        annotations: nullProto,
        description: "Lists recipes.",
        inputSchema: z.object({}),
        execute: () => null,
      }),
      FAILURE_MESSAGE,
    );
    expect(entry.kind === "tool" && entry.definition.annotations).toEqual({ readOnlyHint: true });
    expect(entry.kind === "tool" && Object.isFrozen(entry.definition.annotations)).toBe(true);

    const withSymbol = { [Symbol("extra")]: true };
    expect(() =>
      defineTool({
        annotations: withSymbol as never,
        description: "Lists recipes.",
        inputSchema: z.object({}),
        execute: () => null,
      }),
    ).toThrow('defineTool: Unknown key "annotations.Symbol(extra)"');
  });

  it("preserves subagent visibility and turn ending", () => {
    const tool = defineTool({
      availableInSubagents: false,
      description: "Runs only in a root session.",
      endsTurn: true,
      inputSchema: z.object({}),
      execute: () => null,
    });

    const entry = normalizeToolDefinition(tool, FAILURE_MESSAGE);

    expect(entry.kind).toBe("tool");
    if (entry.kind !== "tool") throw new Error("expected tool kind");
    expect(entry.definition.availableInSubagents).toBe(false);
    expect(entry.definition.endsTurn).toBe(true);
  });

  it("accepts an endsTurn function and rejects other endsTurn values", () => {
    const endsTurn = (output: unknown) => output === null;
    const tool = defineTool({
      description: "Decides from its result.",
      endsTurn,
      inputSchema: z.object({}),
      execute: () => null,
    });

    const entry = normalizeToolDefinition(tool, FAILURE_MESSAGE);

    expect(entry.kind === "tool" && entry.definition.endsTurn).toBe(endsTurn);
    expect(() => normalizeToolDefinition({ ...tool, endsTurn: "yes" }, FAILURE_MESSAGE)).toThrow(
      FAILURE_MESSAGE,
    );
  });

  it("normalizes a tool with a Zod 3 input schema", () => {
    const tool = defineTool({
      description: "Gets weather for a city.",
      inputSchema: z3.object({ city: z3.string() }),
      execute(input) {
        return input.city;
      },
    });

    const entry = normalizeToolDefinition(tool, FAILURE_MESSAGE);

    expect(entry.kind).toBe("tool");
    if (entry.kind !== "tool") throw new Error("expected tool kind");
    expect(entry.definition.inputSchema).toEqual({
      additionalProperties: false,
      properties: { city: { type: "string" } },
      required: ["city"],
      type: "object",
    });
  });

  it("captures a serve tool's model input schema with the taskId eve adds", () => {
    async function serve() {}
    Reflect.set(serve, "workflowId", "workflow//test//review");
    const tool = defineWorkflowTool({
      title: "Review pull request",
      annotations: { readOnlyHint: true },
      description: "Reviews a pull request.",
      inputSchema: z.object({ pr: z.number() }),
      serve,
    });

    const entry = normalizeToolDefinition(tool, FAILURE_MESSAGE);

    if (entry.kind !== "tool") throw new Error("expected tool kind");
    expect(entry.definition).toMatchObject({
      title: "Review pull request",
      annotations: { readOnlyHint: true },
    });
    expect(entry.definition.inputSchema).not.toHaveProperty("properties.taskId");
    expect(entry.definition.modelInputSchema).toMatchObject({
      additionalProperties: false,
      properties: { pr: { type: "number" }, taskId: { type: "string" } },
      required: ["pr"],
      type: "object",
    });
  });

  it("returns a disabled entry for a disableTool sentinel", () => {
    const sentinel = disableTool();

    const entry = normalizeToolDefinition(sentinel, FAILURE_MESSAGE);

    expect(entry).toEqual({ kind: "disabled" });
  });

  it.each(["exa", "parallel", "browserbase", "tako", "native"] as const)(
    "normalizes the %s web search provider",
    (provider) => {
      expect(normalizeToolDefinition(webSearch({ provider }), FAILURE_MESSAGE)).toEqual({
        kind: "web-search-tool",
        selection: { provider },
      });
    },
  );

  it("normalizes a web search fallback provider", () => {
    expect(
      normalizeToolDefinition(webSearch({ fallback: "exa", provider: "native" }), FAILURE_MESSAGE),
    ).toEqual({ kind: "web-search-tool", selection: { fallback: "exa", provider: "native" } });
  });

  it("normalizes Exa providerOptions on provider and fallback, omitting empty providerOptions", () => {
    const exa = {
      category: "news" as const,
      contents: {
        extras: { imageLinks: 2, links: 3 },
        highlights: { maxCharacters: 200, query: "earnings" },
        livecrawlTimeout: 5_000,
        maxAgeHours: 24,
        subpages: 2,
        subpageTarget: ["about", "pricing"],
        text: {
          excludeSections: ["footer"] as const,
          includeHtmlTags: false,
          includeSections: ["body"] as const,
          maxCharacters: 4_000,
          verbosity: "compact" as const,
        },
      },
      endPublishedDate: "2026-12-31",
      excludeDomains: ["reddit.com"],
      includeDomains: ["reuters.com"],
      numResults: 5,
      startPublishedDate: "2026-01-01",
      type: "fast" as const,
      userLocation: "US",
    };

    expect(
      normalizeToolDefinition(
        webSearch({ provider: "exa", providerOptions: { exa } }),
        FAILURE_MESSAGE,
      ),
    ).toEqual({
      kind: "web-search-tool",
      selection: { provider: "exa", providerOptions: { exa } },
    });

    expect(
      normalizeToolDefinition(
        webSearch({
          fallback: "exa",
          provider: "native",
          providerOptions: { exa: { numResults: 3 } },
        }),
        FAILURE_MESSAGE,
      ),
    ).toEqual({
      kind: "web-search-tool",
      selection: {
        fallback: "exa",
        provider: "native",
        providerOptions: { exa: { numResults: 3 } },
      },
    });

    expect(
      normalizeToolDefinition(webSearch({ provider: "exa", providerOptions: {} }), FAILURE_MESSAGE),
    ).toEqual({ kind: "web-search-tool", selection: { provider: "exa" } });

    expect(
      normalizeToolDefinition(
        webSearch({ provider: "exa", providerOptions: { exa: {} } }),
        FAILURE_MESSAGE,
      ),
    ).toEqual({ kind: "web-search-tool", selection: { provider: "exa" } });
  });

  it.each([
    [
      "exa options with a non-Exa provider",
      {
        kind: "eve:web-search-tool",
        provider: "parallel",
        providerOptions: { exa: { numResults: 5 } },
      },
      '"providerOptions.exa" applies only when "provider" or "fallback" is "exa"',
    ],
    [
      "exa options with native and non-Exa fallback",
      {
        fallback: "parallel",
        kind: "eve:web-search-tool",
        provider: "native",
        providerOptions: { exa: { numResults: 5 } },
      },
      '"providerOptions.exa" applies only when "provider" or "fallback" is "exa"',
    ],
    [
      "unknown providerOptions key",
      {
        kind: "eve:web-search-tool",
        provider: "exa",
        providerOptions: { parallel: {} },
      },
      'Unknown key "providerOptions.parallel"',
    ],
    [
      "unknown key in exa options",
      {
        kind: "eve:web-search-tool",
        provider: "exa",
        providerOptions: { exa: { extra: true } },
      },
      'Unknown key "providerOptions.exa.extra"',
    ],
    [
      "out-of-range numResults",
      {
        kind: "eve:web-search-tool",
        provider: "exa",
        providerOptions: { exa: { numResults: 0 } },
      },
      'Expected "providerOptions.exa.numResults" to be between 1 and 100',
    ],
    [
      "non-ISO userLocation",
      {
        kind: "eve:web-search-tool",
        provider: "exa",
        providerOptions: { exa: { userLocation: "USA" } },
      },
      'Expected "providerOptions.exa.userLocation" to be a 2-letter ISO country code',
    ],
    [
      "invalid highlights maxCharacters",
      {
        kind: "eve:web-search-tool",
        provider: "exa",
        providerOptions: { exa: { contents: { highlights: { maxCharacters: 0 } } } },
      },
      'Expected "providerOptions.exa.contents.highlights.maxCharacters" to be at least 1',
    ],
    [
      "invalid text section",
      {
        kind: "eve:web-search-tool",
        provider: "exa",
        providerOptions: { exa: { contents: { text: { includeSections: ["unknown"] } } } },
      },
      'Expected "providerOptions.exa.contents.text.includeSections" to be one of:',
    ],
    [
      "unknown nested contents key",
      {
        kind: "eve:web-search-tool",
        provider: "exa",
        providerOptions: { exa: { contents: { summary: true } } },
      },
      'Unknown key "providerOptions.exa.contents.summary"',
    ],
  ])("rejects %s", (_label, value, expectedError) => {
    expect(() => normalizeToolDefinition(value, FAILURE_MESSAGE)).toThrow(expectedError);
  });

  it("rejects a fallback that can't serve every Gateway model", () => {
    expect(() =>
      normalizeToolDefinition(
        { fallback: "native", kind: "eve:web-search-tool", provider: "native" },
        FAILURE_MESSAGE,
      ),
    ).toThrow('Expected "fallback" to be one of: exa, parallel, browserbase, tako');
  });

  it("rejects a fallback for a provider that serves every Gateway model", () => {
    expect(() =>
      normalizeToolDefinition(
        { fallback: "parallel", kind: "eve:web-search-tool", provider: "exa" },
        FAILURE_MESSAGE,
      ),
    ).toThrow('"fallback" applies only to provider "native"');
  });

  it("rejects an unsupported web search provider", () => {
    expect(() =>
      normalizeToolDefinition({ kind: "eve:web-search-tool", provider: "other" }, FAILURE_MESSAGE),
    ).toThrow('Expected "provider" to be one of: exa, parallel');
  });

  it("rejects authored tool exports that carry an authored `name` field", () => {
    expect(() =>
      normalizeToolDefinition(
        {
          description: "Echo.",
          execute(input: unknown) {
            return input;
          },
          name: "echo",
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('Unknown key "name"');
  });

  it("throws on a value that is neither a tool definition nor a disable sentinel", () => {
    expect(() => normalizeToolDefinition({ description: 42 }, FAILURE_MESSAGE)).toThrow(
      FAILURE_MESSAGE,
    );
    expect(() => normalizeToolDefinition("not an object", FAILURE_MESSAGE)).toThrow(
      FAILURE_MESSAGE,
    );
    expect(() => normalizeToolDefinition(null, FAILURE_MESSAGE)).toThrow(FAILURE_MESSAGE);
  });

  it("accepts and types authored tool labels", () => {
    const tool = defineTool({
      label: {
        start(input) {
          const city: string = input.city;
          // @ts-expect-error label start callback input is schema-typed.
          const missing = input.missing;
          void missing;
          return `Fetch ${city}`;
        },
      },
      description: "Fetch weather.",
      inputSchema: z.object({ city: z.string() }),
      execute: ({ city }) => city,
    });

    expect(normalizeToolDefinition(tool, FAILURE_MESSAGE).kind).toBe("tool");
  });

  it("accepts label: false, which hides a tool's calls from activity", () => {
    const tool = defineTool({
      label: false,
      description: "React.",
      inputSchema: z.object({}),
      execute: () => null,
    });

    expect(normalizeToolDefinition(tool, FAILURE_MESSAGE).kind).toBe("tool");
    expect(() =>
      normalizeToolDefinition(
        {
          label: true,
          description: "React.",
          execute: () => null,
          inputSchema: { type: "object" },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("rejects malformed label definitions", () => {
    expect(() =>
      normalizeToolDefinition(
        {
          label: { start: "Fetch weather" },
          description: "Fetch weather.",
          execute: () => null,
          inputSchema: { type: "object" },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
    expect(() =>
      normalizeToolDefinition(
        {
          label: { label: () => "Fetch weather", result: "Done" },
          description: "Fetch weather.",
          execute: () => null,
          inputSchema: { type: "object" },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("accepts authored tools that declare a `toModelOutput` function", () => {
    const tool = defineTool({
      description: "Echo.",
      inputSchema: z.object({}),
      execute(input) {
        return input;
      },
      toModelOutput() {
        return { type: "text" as const, value: "ok" };
      },
    });

    expect(normalizeToolDefinition(tool, FAILURE_MESSAGE).kind).toBe("tool");
  });

  it("normalizes authored tool output schemas", () => {
    const tool = defineTool({
      description: "Summarize.",
      inputSchema: z.object({}),
      outputSchema: z.object({ summary: z.string() }),
      execute() {
        return { summary: "ok" };
      },
    });

    const entry = normalizeToolDefinition(tool, FAILURE_MESSAGE);

    expect(entry.kind).toBe("tool");
    if (entry.kind !== "tool") {
      throw new Error("expected tool kind");
    }
    expect(entry.definition.outputSchema).toMatchObject({
      properties: { summary: { type: "string" } },
      required: ["summary"],
      type: "object",
    });
  });

  it("types approval context input from the tool input schema", () => {
    const tool = defineTool({
      description: "Requires city-scoped approval.",
      inputSchema: z.object({ city: z.string() }),
      execute(input) {
        return input.city;
      },
      approval(ctx) {
        const city: string | undefined = ctx.toolInput?.city;
        const callerId: string | undefined = ctx.session.auth.current?.principalId;
        const turnId: string = ctx.session.turn.id;
        // @ts-expect-error approval input is schema-typed, not an open record.
        const missing = ctx.toolInput?.missing;
        void callerId;
        void turnId;
        void missing;
        return city !== undefined ? "user-approval" : "not-applicable";
      },
    });

    expect(normalizeToolDefinition(tool, FAILURE_MESSAGE).kind).toBe("tool");
  });

  it("types custom approval prompts from the tool input schema", () => {
    const tool = defineTool({
      description: "Requests city-scoped approval.",
      inputSchema: z.object({ city: z.string() }),
      approval: {
        request: once(),
        prompt({ callId, input, toolName }) {
          const city: string = input.city;
          // @ts-expect-error approval prompt input is schema-typed, not an open record.
          const missing = input.missing;
          void callId;
          void missing;
          return `Run ${toolName} for ${city}?`;
        },
      },
      execute(input) {
        return input.city;
      },
    });

    expect(normalizeToolDefinition(tool, FAILURE_MESSAGE).kind).toBe("tool");
  });

  it("accepts explicit request and response approval policies", () => {
    const tool = defineTool({
      approval: {
        request: () => "user-approval",
        response: () => ({ status: "allowed" }),
      },
      description: "Uses response authorization.",
      execute: () => null,
      inputSchema: z.object({ city: z.string() }),
    });

    expect(normalizeToolDefinition(tool, FAILURE_MESSAGE).kind).toBe("tool");
  });

  it("accepts generic approval helpers on schema-typed tools", () => {
    const tool = defineTool({
      description: "Uses a reusable approval helper.",
      inputSchema: z.object({ city: z.string() }),
      execute(input) {
        return input.city;
      },
      approval: once(),
    });

    expect(normalizeToolDefinition(tool, FAILURE_MESSAGE).kind).toBe("tool");
  });

  it("rejects the removed needsApproval field", () => {
    expect(() =>
      normalizeToolDefinition(
        {
          description: "Uses the removed approval key.",
          execute() {
            return null;
          },
          inputSchema: { type: "object" },
          needsApproval: () => true,
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow('Unknown key "needsApproval"');
  });

  it("rejects authored tools whose approval prompt is not a function", () => {
    expect(() =>
      normalizeToolDefinition(
        {
          approval: { request: once(), prompt: "not a function" },
          description: "Echo.",
          execute(input: unknown) {
            return input;
          },
          inputSchema: { type: "object" },
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("accepts a positive integer approval expiry and rejects any other value", () => {
    const tool = (expiresAfterMs: unknown) => ({
      approval: { expiresAfterMs, request: once() },
      description: "Echo.",
      execute(input: unknown) {
        return input;
      },
      inputSchema: { type: "object" },
    });

    expect(normalizeToolDefinition(tool(60_000), FAILURE_MESSAGE).kind).toBe("tool");
    for (const invalid of [0, -1, 1.5, "60000", Number.POSITIVE_INFINITY]) {
      expect(() => normalizeToolDefinition(tool(invalid), FAILURE_MESSAGE)).toThrow(
        'Expected "expiresAfterMs" to be a positive integer number of milliseconds.',
      );
    }
  });

  it("rejects authored tools whose `toModelOutput` is not a function", () => {
    expect(() =>
      normalizeToolDefinition(
        {
          description: "Echo.",
          execute(input: unknown) {
            return input;
          },
          toModelOutput: "not a function",
        },
        FAILURE_MESSAGE,
      ),
    ).toThrow(FAILURE_MESSAGE);
  });

  it("returns a dynamic-tool entry for a defineDynamic(fn) export with a map", () => {
    const dynamicTools = defineDynamic(async () => ({
      echo: defineTool({
        description: "Echo tool",
        inputSchema: { type: "object" as const },
        execute: (input: Record<string, unknown>) => input,
      }),
    }));

    const entry = normalizeToolDefinition(dynamicTools, FAILURE_MESSAGE);
    expect(entry.kind).toBe("dynamic-tool");
  });

  it("returns a dynamic-tool entry for a defineDynamic(fn) export with a single entry", () => {
    const dynamicTool = defineDynamic(async () =>
      defineTool({
        description: "Dynamic echo",
        inputSchema: { type: "object" as const },
        execute: (input: Record<string, unknown>) => input,
      }),
    );

    const entry = normalizeToolDefinition(dynamicTool, FAILURE_MESSAGE);
    expect(entry.kind).toBe("dynamic-tool");
  });

  it("rejects a defineDynamic tool export carrying a fallback", () => {
    const dynamicTools = {
      ...defineDynamic(async () => ({})),
      fallback: "not-supported-here",
    } as never;

    expect(() => normalizeToolDefinition(dynamicTools, FAILURE_MESSAGE)).toThrow(
      "unknown key(s): fallback",
    );
  });
});
