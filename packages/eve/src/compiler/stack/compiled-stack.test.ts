import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { buildAgentStack, settingsOf, type AgentLayers } from "./compiled-stack.js";
import {
  harnessStepDraft,
  stackOf,
  stepCatalogFromTable,
  type HarnessLayer,
} from "#definitions/harness/stack.js";
import { defaultEveHarness } from "#execution/core/default-harness.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { defineHarness } from "#shared/harness-definition.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";

const layer = (id: string, label = id): HarnessLayer => ({ id, label });

const ids = (contents: AgentLayers) => buildAgentStack(contents).layers.map(({ id }) => id);

describe("buildAgentStack", () => {
  it("places each kind of file among eve's runtime layers in outermost-first order", () => {
    expect(
      ids({
        connections: [layer("connection::github")],
        files: {
          dynamicSubagents: [layer("subagent:subagents/research")],
          hooks: [layer("hook:audit")],
          memory: [layer("memory:notes:recall")],
          scheduleTools: [layer("tool::schedule__digest")],
        },
        instructions: [layer("instructions:agent")],
        model: [layer("eve.model"), layer("model:agent")],
        skills: [layer("skill::triage")],
        tools: [layer("tool::deploy")],
      }),
    ).toEqual([
      "eve.model.parent",
      "eve.catalog",
      "eve.builtins",
      "eve.approvals",
      "eve.workspace",
      "eve.skills",
      "skill::triage",
      "eve.connections",
      "tool::schedule__digest",
      "tool::deploy",
      "memory:notes:recall",
      "subagent:subagents/research",
      "eve.tools",
      "connection::github",
      "instructions:agent",
      "eve.instructions",
      "model:agent",
      "eve.model",
      "hook:audit",
    ]);
  });

  it("drops default catalog discovery and advertises deferred tools directly under extends: false, while default composition defers them", async () => {
    const deferredTool: HarnessLayer = {
      id: "tool::deploy",
      label: "tool::deploy",
      resolveTools: async (_run, below) => {
        const table = await below();
        const entries = new Map(table.entries);
        entries.set("alpha", {
          definition: {
            description: "First ordinary tool.",
            execute: async () => "alpha",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "alpha",
          },
          source: "tool:alpha",
        });
        entries.set("deploy", {
          definition: {
            deferred: true,
            description: "Deploy service.",
            execute: async () => "deployed",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "deploy",
          },
          source: "tool:deploy",
        });
        entries.set("zeta", {
          definition: {
            description: "Last ordinary tool.",
            execute: async () => "zeta",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "zeta",
          },
          source: "tool:zeta",
        });
        entries.set("root_admin", {
          definition: {
            deferred: true,
            description: "Root-only admin.",
            execute: async () => "admin",
            inputSchema: UNSPECIFIED_INPUT_SCHEMA,
            name: "root_admin",
            rootOnly: true,
          },
          source: "tool:root_admin",
        });
        return { ...table, entries };
      },
    };
    const buildFor = (harness: ReturnType<typeof stackOf>) =>
      buildAgentStack({
        connections: [],
        files: { dynamicSubagents: [], hooks: [], memory: [], scheduleTools: [] },
        harness,
        instructions: [],
        model: [],
        skills: [],
        tools: [deferredTool],
      });
    const evaluate = async (
      stack: ReturnType<typeof buildAgentStack>,
      session: { readonly rootSessionId?: string } = {},
    ) => {
      const draft = harnessStepDraft(stack, {
        container: new ContextContainer(),
        mode: "evaluate",
        where: {
          history: [],
          step: {
            endsTurn: false,
            finalReplyOnly: false,
            session,
          },
        },
      });
      return {
        announcements: await draft.announcements(),
        catalog: stepCatalogFromTable(await draft.tools(), session.rootSessionId !== undefined),
      };
    };

    const defaultStack = buildFor(stackOf([{ harness: defaultEveHarness, label: "eve" }]));
    const defaultEval = await evaluate(defaultStack);
    expect(defaultEval.catalog.advertised.has("deploy")).toBe(false);
    expect(defaultEval.catalog.deferred.has("deploy")).toBe(true);
    expect(defaultEval.catalog.advertised.has(SEARCH_TOOL_NAME)).toBe(true);
    expect(defaultEval.catalog.advertised.has(CALL_TOOL_NAME)).toBe(true);

    const standaloneStack = buildFor(
      stackOf([
        { harness: defineHarness({ extends: false }), label: "user" },
        { harness: defaultEveHarness, implicit: true, label: "eve" },
      ]),
    );
    const layerIds = standaloneStack.layers.map(({ id }) => id);
    expect(layerIds).not.toContain("eve.catalog");
    expect(layerIds).toContain("eve.tools.runtime");
    expect(layerIds).toContain("eve.approvals");

    const standaloneEval = await evaluate(standaloneStack, { rootSessionId: "root-1" });
    expect([...standaloneEval.catalog.advertised.keys()]).toEqual(["alpha", "deploy", "zeta"]);
    expect(standaloneEval.catalog.advertised.get("deploy")?.deferred).toBe(true);
    expect(standaloneEval.catalog.advertised.has("root_admin")).toBe(false);
    expect(standaloneEval.catalog.deferred.size).toBe(0);
    expect(standaloneEval.catalog.advertised.has(SEARCH_TOOL_NAME)).toBe(false);
    expect(standaloneEval.catalog.advertised.has(CALL_TOOL_NAME)).toBe(false);
    expect(
      standaloneEval.catalog.resolve({
        input: { input: {}, name: "deploy" },
        toolName: CALL_TOOL_NAME,
      }),
    ).toBeUndefined();
    expect(standaloneEval.announcements).toEqual({});
  });
});

describe("settingsOf", () => {
  it("reads the usage limit once, when a turn first asks, and turns `false` off", async () => {
    let reads = 0;
    const settings = settingsOf({
      sessionUsage: () => {
        reads += 1;
        return false;
      },
    });
    expect(reads).toBe(0);
    const resolved = settings.limits?.sessionUsage;
    expect(typeof resolved).toBe("function");
    expect((resolved as (u: never) => boolean)({} as never)).toBe(false);
    expect(settings.limits?.sessionUsage).toBe(resolved);
    expect(reads).toBe(1);
  });
});
