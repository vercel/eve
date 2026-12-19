import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

import { stepCatalogFromTable, type ToolEntry } from "#definitions/harness/stack.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { StepCatalog } from "#shared/step-catalog.js";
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
