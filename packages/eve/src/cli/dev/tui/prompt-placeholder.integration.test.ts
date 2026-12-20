// @linux-only: TUI placeholder from agent info; virtual paths
import { expect, it } from "vitest";

import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { AGENT_INSTRUCTIONS_TEMPLATE } from "#setup/scaffold/create/instructions-template.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { initialPromptPlaceholder } from "./composer/prompt-placeholder.js";

it("recognizes scaffold instructions and bundled capabilities through compiled agent info", async () => {
  const { agentConfig, hostMetadata } = await compileFromMemory({
    instructions: AGENT_INSTRUCTIONS_TEMPLATE,
    model: "openai/gpt-5.4",
    name: "local-cues",
    tools: [{ name: "write_file" }],
  });
  const info = buildAgentInfoResponse(
    { agentConfig, hostMetadata, schedules: [] },
    { mode: "development", gatewayCredentials: { apiKey: false, oidc: false } },
  );

  expect(initialPromptPlaceholder(info, true)).toBe(
    process.platform === "win32"
      ? "Send a message…"
      : "Ask me to connect a channel, edit instructions, add a tool…",
  );
});
