import { InvalidToolInputError, jsonSchema, NoSuchToolError } from "ai";
import { describe, expect, it } from "vitest";

import { stepCatalogFromTable, type ToolEntry } from "#definitions/harness/stack.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { StepCatalog } from "#shared/step-catalog.js";
import { prepareModelTools, repairDeferredToolCall } from "./tools.js";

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

describe("prepareModelTools selected tools", () => {
  it("filters to the selected tools while keeping catalog notes for unchanged descriptions", async () => {
    const primary = definition("primary", "Primary tool.");
    const other = definition("other", "Other tool.");
    const catalog = catalogOf(primary, other);

    const tools = await prepareModelTools({
      catalog,
      profile,
      selectedTools: {
        primary: { ...primary, deferred: false, description: primary.description },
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
        primary: { ...primary, deferred: false, description: "Call-layer description." },
      },
    });

    expect(tools.primary?.description).toBe("Call-layer description.");
  });
});

describe("repairDeferredToolCall", () => {
  it("routes a NoSuchToolError for a deferred tool through the call tool", async () => {
    const deferredTool: HarnessToolDefinition = {
      deferred: true,
      description: "Deferred lookup.",
      inputSchema: jsonSchema({ type: "object" }),
      name: "lookup",
    };
    const callTool = definition(CALL_TOOL_NAME, "Call a deferred tool.");
    const entries = new Map<string, ToolEntry>([
      [deferredTool.name, { definition: deferredTool }],
      [callTool.name, { definition: callTool }],
    ]);
    const catalog: StepCatalog = {
      ...stepCatalogFromTable({ connections: [], entries, skills: new Map() }, false),
      deferred: new Map([[deferredTool.name, deferredTool]]),
      describe: (tool: HarnessToolDefinition) => tool.description,
    };
    const repair = repairDeferredToolCall(catalog);
    const tools = {
      [CALL_TOOL_NAME]: { description: callTool.description, inputSchema: callTool.inputSchema },
    };
    const toolCall = {
      input: JSON.stringify({ id: "42" }),
      toolCallId: "call-1",
      toolName: "lookup",
      type: "tool-call" as const,
    };

    const repaired = await repair({
      error: new NoSuchToolError({ toolName: "lookup" }),
      inputSchema: async () => ({ type: "object" }),
      instructions: undefined,
      messages: [],
      system: undefined,
      toolCall,
      tools,
    });

    expect(repaired).toEqual({
      ...toolCall,
      input: JSON.stringify({ name: "lookup", input: { id: "42" } }),
      toolName: CALL_TOOL_NAME,
    });

    const ignored = await repair({
      error: new InvalidToolInputError({
        cause: new Error("bad input"),
        toolInput: "{}",
        toolName: "lookup",
      }),
      inputSchema: async () => ({ type: "object" }),
      instructions: undefined,
      messages: [],
      system: undefined,
      toolCall,
      tools,
    });

    expect(ignored).toBeNull();
  });
});
