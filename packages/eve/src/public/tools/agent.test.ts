import { describe, expect, it } from "vitest";

import agentDefault, { agent, type AgentToolModels } from "#public/tools/agent.js";
import { agentModelsServeWorkflow } from "#runtime/subagents/workflow.js";
import { readAgentToolModels } from "#tools/agent-models.js";
import { serializeInputSchema } from "#tools/schema.js";

const haiku = {
  doGenerate: async () => ({}),
  doStream: async () => ({}),
  modelId: "claude-haiku-5",
  provider: "anthropic.messages",
  specificationVersion: "v3",
} as const;

describe("agent", () => {
  it("is the default agent tool without models, so the model sees no model option", () => {
    expect(agent()).toBe(agentDefault);
    expect(agent({})).toBe(agentDefault);
    expect(serializeInputSchema(agentDefault.inputSchema)).toMatchObject({
      properties: { message: { type: "string" } },
      required: ["message"],
    });
    expect(serializeInputSchema(agentDefault.inputSchema)).not.toHaveProperty("properties.model");
  });

  it("offers the listed model keys, with their descriptions, as an optional model input", () => {
    const tool = agent({
      models: {
        "openai/gpt-6-sol": "Difficult reasoning",
        haiku: { model: haiku, description: "Cheap lookups", reasoning: "low" },
      },
    });

    expect(tool.serve).toBe(agentModelsServeWorkflow);
    const schema = serializeInputSchema(tool.inputSchema);
    expect(schema).toMatchObject({
      properties: {
        message: { type: "string" },
        model: { type: "string", enum: ["openai/gpt-6-sol", "haiku"] },
      },
      required: ["message"],
    });
    const description = (schema as { properties: { model: { description: string } } }).properties
      .model.description;
    expect(description).toContain('"openai/gpt-6-sol": Difficult reasoning');
    expect(description).toContain('"haiku": Cheap lookups');
  });

  it("never offers a configured tool to subagents", () => {
    const tool = agent({ models: { "openai/gpt-6-sol": "Difficult reasoning" } });

    expect(tool.availableInSubagents).toBe(false);
  });

  it("keeps each option's selection by key, live models included", () => {
    const tool = agent({
      models: {
        "openai/gpt-6-sol": "Difficult reasoning",
        haiku: { model: haiku, description: "Cheap lookups", reasoning: "low" },
        luna: { model: "openai/gpt-6-luna", description: "Routine tasks" },
      },
    });

    const models = readAgentToolModels(tool);
    expect(models?.kind).toBe("static");
    expect([...(models?.kind === "static" ? models.options.entries() : [])]).toEqual([
      [
        "openai/gpt-6-sol",
        {
          description: "Difficult reasoning",
          key: "openai/gpt-6-sol",
          selection: "openai/gpt-6-sol",
        },
      ],
      [
        "haiku",
        {
          description: "Cheap lookups",
          key: "haiku",
          selection: { model: haiku, reasoning: "low" },
        },
      ],
      ["luna", { description: "Routine tasks", key: "luna", selection: "openai/gpt-6-luna" }],
    ]);
  });

  it("keeps static models schema free of reasoning", () => {
    const tool = agent({ models: { "openai/gpt-6-sol": "Difficult reasoning" } });
    expect(serializeInputSchema(tool.inputSchema)).not.toHaveProperty("properties.reasoning");
  });

  it.each([
    ["wildcard", "*" as const, "any" as const],
    [
      "resolver callback",
      (selection: { readonly model: string }) => selection.model,
      "resolver" as const,
    ],
  ])(
    "exposes open-ended model and reasoning inputs for %s",
    (_label, modelsOption, expectedKind) => {
      const tool = agent({ models: modelsOption });

      expect(tool.serve).toBe(agentModelsServeWorkflow);
      expect(tool.availableInSubagents).toBe(false);
      const carrier = readAgentToolModels(tool);
      expect(carrier?.kind).toBe(expectedKind);
      if (carrier?.kind === "resolver") {
        expect(carrier.resolve).toBe(modelsOption);
      }

      const schema = serializeInputSchema(tool.inputSchema);
      expect(schema).toMatchObject({
        additionalProperties: false,
        properties: {
          message: { type: "string" },
          model: { type: "string" },
          reasoning: {
            enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
            type: "string",
          },
        },
        required: ["message"],
      });
      expect(schema).not.toHaveProperty("properties.model.enum");
    },
  );

  it("accepts a typed AgentToolModels variable and contextually types resolver callbacks with required reasoning", () => {
    const models: AgentToolModels = "*";
    expect(readAgentToolModels(agent({ models }))?.kind).toBe("any");

    const tool = agent({
      models: (selection, ctx) => ({
        model: selection.model,
        modelOptions: {
          providerOptions: { gateway: { user: ctx.session.id } },
        },
        reasoning: selection.reasoning,
      }),
    });
    expect(readAgentToolModels(tool)?.kind).toBe("resolver");
  });

  it("rejects empty and malformed models and unknown options", () => {
    expect(() => agent({ models: {} })).toThrow("at least one model");
    expect(() => agent({ models: "anthropic/claude-opus-5.5" as never })).toThrow(
      "agent({ models })",
    );
    expect(() => agent({ models: null as never })).toThrow("agent({ models })");
    expect(() => agent({ models: [] as never })).toThrow("agent({ models })");
    expect(() => agent({ models: { "openai/gpt-6-sol": "" } })).toThrow("agent({ models })");
    expect(() => agent({ models: { haiku: { model: haiku } as never } })).toThrow(
      "agent({ models })",
    );
    expect(() => agent({ models: { "openai/gpt-6-sol": "x" }, extra: true } as never)).toThrow(
      "agent options do not support extra.",
    );
  });
});
