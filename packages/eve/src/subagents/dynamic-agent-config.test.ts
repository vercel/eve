import { describe, expect, it } from "vitest";

import { defineAgent } from "#definitions/authoring/agent.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { normalizeDynamicSubagentAgentConfig } from "#subagents/dynamic-agent-config.js";
import { normalizeDynamicRemoteAgent } from "#subagents/dynamic-remote-agent-config.js";

describe("normalizeDynamicSubagentAgentConfig", () => {
  it("rejects a plain object that did not come from defineAgent()", async () => {
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: undefined as never,
        name: "researcher",
        state: {} as never,
        value: { description: "Perform deep research.", model: "openai/gpt-5.5" },
      }),
    ).rejects.toThrow(
      'Dynamic subagent "researcher" must return defineAgent(...), defineRemoteAgent(...), or null. Wrap a returned agent object in defineAgent({...}) from "eve".',
    );
  });

  it("rejects a selected limits.sessionUsage", async () => {
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: undefined as never,
        name: "researcher",
        state: {} as never,
        value: defineAgent({
          description: "Perform deep research.",
          limits: { sessionUsage: () => true },
          model: "openai/gpt-5.5",
        }),
      }),
    ).rejects.toThrow(
      'The "limits.sessionUsage" field cannot be selected at runtime; the root agent\'s `sessionUsage` applies.',
    );
  });
});

describe("normalizeDynamicRemoteAgent", () => {
  it.each([
    ["metadata IPv4", "https://169.254.169.254/latest/meta-data", /blocked host/],
    ["RFC1918 IPv4", "https://10.0.0.1/agent", /blocked host/],
    ["non-HTTP scheme", "file:///etc/passwd", /must use http or https/],
    ["URL credentials", "https://user:pass@remote.example.com", /must not include credentials/],
  ])(
    "rejects uncredentialed dynamic remote agent URLs targeting %s",
    async (_label, url, pattern) => {
      await expect(
        normalizeDynamicRemoteAgent({
          name: "partner",
          value: defineRemoteAgent({ description: "Partner.", url }),
        }),
      ).rejects.toThrow(pattern);
    },
  );
});
