import { asSchema, jsonSchema } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { stepCatalogFromTable, type ToolEntry } from "#definitions/harness/stack.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { resolveBaseModelProfile } from "#execution/model-port/prompt-cache.js";
import { streamModelAttempt } from "./attempt-helpers.js";
import { prepareModelTools } from "./tools.js";

const profile: ModelProfile = {
  anthropicCache: undefined,
  filesOutsideToolResults: false,
  gateway: false,
  googleSearchDropsTools: false,
  nativeCompaction: undefined,
  provider: "test",
  rejectsAssistantFinalPrompt: false,
};

const ENDS_TURN_NOTE = "This tool ends the turn.";

function definition(name: string, description: string): HarnessToolDefinition {
  return {
    description,
    endsTurn: true,
    inputSchema: jsonSchema({ type: "object" }),
    name,
  };
}

function catalogOf(...tools: HarnessToolDefinition[]): StepCatalog {
  const entries = new Map<string, ToolEntry>(
    tools.map((tool) => [tool.name, { definition: tool }]),
  );
  return {
    ...stepCatalogFromTable({ connections: [], entries, skills: new Map() }, false),
    describe: (tool: HarnessToolDefinition) => `${tool.description} ${ENDS_TURN_NOTE}`,
  };
}

describe("tool input declarations", () => {
  async function declaration(
    inputSchema: HarnessToolDefinition["inputSchema"],
    provider: string,
    modelId: string,
  ) {
    const { calls, model } = createScriptedModel(["ok"], { provider, modelId });
    const catalog = catalogOf({ ...definition("invoke", "Invoke."), inputSchema });
    const tools = await prepareModelTools({ catalog, profile: resolveBaseModelProfile(model) });
    await streamModelAttempt({}, { model, prompt: "Hi", tools }).text;
    const tool = calls[0]!.tools![0]!;
    if (tool.type !== "function") throw new Error("Expected a function tool");
    return { schema: tool.inputSchema, validate: asSchema(tools.invoke!.inputSchema).validate! };
  }

  it("breaks the recursive JSON record loop for Gateway Gemini without changing validation or other models", async () => {
    const input = z.object({ params: z.record(z.string(), z.json()) });
    const { schema, validate } = await declaration(
      input,
      "gateway.language-model",
      "google/gemini-3.5",
    );
    const ref = { $ref: "#/definitions/__schema0" };
    expect(schema).toHaveProperty("properties.params.additionalProperties", ref);
    expect(schema).toHaveProperty("definitions.__schema0.anyOf.4.items", ref);
    expect(schema).toHaveProperty("definitions.__schema0.anyOf.5.type", "object");
    expect(schema).not.toHaveProperty("definitions.__schema0.anyOf.5.additionalProperties");
    expect(await validate({ params: { nested: { list: [1, null] } } })).toMatchObject({
      success: true,
    });
    expect(await validate({ params: { nested: { bad: undefined } } })).toMatchObject({
      success: false,
    });

    const other = await declaration(input, "gateway.language-model", "openai/gpt-5");
    expect(other.schema).toHaveProperty("definitions.__schema0.anyOf.5.additionalProperties", ref);
  });

  it("keeps shared references on optional properties and array items for direct Gemini", async () => {
    const ref = { $ref: "#", description: "Nested value" };
    const properties = {
      children: { type: "array", items: ref },
      optional: { type: "object", additionalProperties: ref },
    } as const;
    const input = jsonSchema({ type: "object", properties, additionalProperties: ref });
    const { schema } = await declaration(input, "google.generative-ai", "gemini-2.5-pro");
    expect(schema).toEqual({
      type: "object",
      properties,
      additionalProperties: { description: "Nested value" },
    });
  });
});

describe("prepareModelTools selected tools", () => {
  it("filters to the selected tools while keeping catalog notes for unchanged descriptions", async () => {
    const primary = definition("primary", "Primary tool.");
    const other = definition("other", "Other tool.");
    const catalog = catalogOf(primary, other);

    const tools = await prepareModelTools({
      catalog,
      profile,
      selectedTools: {
        primary: {
          ...primary,
          description: primary.description,
          visibility: "direct",
        },
      },
    });

    expect(Object.keys(tools).sort()).toEqual(["primary"]);
    expect(tools.primary?.description).toBe(`Primary tool. ${ENDS_TURN_NOTE}`);
  });

  it("keeps an authored call-layer description override instead of the catalog notes", async () => {
    const primary = definition("primary", "Primary tool.");
    const catalog = catalogOf(primary);

    const tools = await prepareModelTools({
      catalog,
      profile,
      selectedTools: {
        primary: {
          ...primary,
          description: "Call-layer description.",
          visibility: "direct",
        },
      },
    });

    expect(tools.primary?.description).toBe("Call-layer description.");
  });
});
