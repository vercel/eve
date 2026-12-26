import { expect, it } from "vitest";

import { agentConfigRoster } from "#execution/agent-sessions/roster.js";

it("names the agents a call resolves to a remote agent, as its lookup finds them", () => {
  const source = {
    resolveChildRuntime: () => {
      throw new Error("unused");
    },
    subagentRegistry: {
      subagentsByName: new Map([
        ["reviewer", { definition: { kind: "subagent", name: "reviewer" } }],
        ["billing", { definition: { kind: "remote", name: "billing" } }],
        ["finance", { definition: { kind: "subagent", name: "finance" } }],
      ]),
    },
  };
  const selections = {
    "subagents/tenant": { kind: "remote", prepared: { kind: "remote", name: "tenant" } },
    "subagents/helper": { kind: "subagent", prepared: { kind: "subagent", name: "helper" } },
    "subagents/finance": { kind: "remote", prepared: { kind: "remote", name: "finance" } },
    "subagents/idle": null,
  };

  const roster = agentConfigRoster(source as never, selections as never);

  expect(roster.remoteAgentNames()).toEqual(["billing", "tenant"]);
});
