import { describe, expect, it } from "vitest";

import { buildAgentStack, settingsOf, type AgentLayers } from "./compiled-stack.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";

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
    expect(await settings.limits?.sessionUsage?.({} as never)).toBe(false);
    expect(settings.limits?.sessionUsage).toBe(settings.limits?.sessionUsage);
    expect(reads).toBe(1);
  });
});
