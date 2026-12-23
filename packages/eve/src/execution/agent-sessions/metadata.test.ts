import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { ParentSessionKey } from "#context/keys.js";
import { DefinitionsStateKey } from "#definitions/cached-slot.js";
import { compiledDelegates } from "#execution/agent-sessions/metadata.js";

describe("an agent's delegates", () => {
  it("includes root self-delegation and hidden static subagents", () => {
    const ctx = new ContextContainer();
    const result = compiledDelegates(
      {
        description: "Coordinate specialist work.",
        nodeId: undefined,
        subagentRegistry: {
          subagentsByName: new Map([
            [
              "researcher",
              {
                definition: {
                  description: "Investigate difficult questions.",
                  kind: "subagent",
                  tool: false,
                },
              },
            ],
          ]),
        } as never,
      },
      ctx,
    );

    expect(result).toEqual({
      agent: { description: "Coordinate specialist work." },
      researcher: { description: "Investigate difficult questions." },
    });
  });

  it("includes root self-delegation with an empty description when the root has none", () => {
    const ctx = new ContextContainer();
    expect(
      compiledDelegates(
        { nodeId: undefined, subagentRegistry: { subagentsByName: new Map() } as never },
        ctx,
      ),
    ).toEqual({ agent: { description: "" } });
  });

  it("omits self-delegation from a delegated root copy", () => {
    const ctx = new ContextContainer();
    ctx.set(ParentSessionKey, {
      rootSessionId: "root",
      sessionId: "parent",
      turnId: "turn",
    } as never);

    expect(
      compiledDelegates(
        {
          description: "Coordinate specialist work.",
          nodeId: undefined,
          subagentRegistry: { subagentsByName: new Map() } as never,
        },
        ctx,
      ),
    ).toEqual({});
  });

  it("uses the descriptions dynamic subagent slots hold without adding self-delegation", () => {
    const ctx = new ContextContainer();
    ctx.set(DefinitionsStateKey, {
      latest: {},
      slots: {
        "subagent:subagents/reviewer": {
          digest: "d",
          since: 1,
          value: {
            kind: "remote",
            prepared: { name: "reviewer" },
            remoteAgent: { description: "Review this tenant." },
          },
        },
      },
    } as never);

    expect(
      compiledDelegates(
        {
          nodeId: "subagents/coordinator",
          subagentRegistry: { subagentsByName: new Map() } as never,
        },
        ctx,
      ),
    ).toEqual({
      reviewer: { description: "Review this tenant." },
    });
  });
});
