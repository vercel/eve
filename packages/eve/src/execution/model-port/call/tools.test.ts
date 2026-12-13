import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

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
  const advertised = new Map(tools.map((tool) => [tool.name, tool]));
  const empty = new Map<string, HarnessToolDefinition>();
  const describe = (tool: HarnessToolDefinition) => `${tool.description} ${ENDS_TURN_NOTE}`;
  const get = (name: string) => advertised.get(name);
  const catalog: StepCatalog = {
    advertised,
    callable: {
      agentApproval: undefined,
      channels: [],
      connections: [],
      deferred: empty,
      describe,
      entries: advertised,
      get,
      registry: undefined,
      skills: new Map(),
      subagent: false,
    },
    channels: [],
    connections: [],
    deferred: empty,
    describe,
    entries: advertised,
    get,
    narrow: () => catalog,
    resolve: () => undefined,
    skills: new Map(),
    subagent: false,
  };
  return catalog;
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
