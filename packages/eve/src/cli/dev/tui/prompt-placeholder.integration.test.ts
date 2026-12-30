// @linux-only: TUI placeholder from agent info; virtual paths
import { expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { defaultDevelopmentExtensions } from "#compiler/development-extensions.js";
import { buildAgentInfoResponse } from "#internal/nitro/routes/agent-info/build-agent-info-response.js";
import { AGENT_INSTRUCTIONS_TEMPLATE } from "#setup/scaffold/create/instructions-template.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { initialPromptPlaceholder } from "./composer/prompt-placeholder.js";

const createAppRoot = useTemporaryAppRoots();

it("recognizes scaffold instructions and bundled capabilities through compiled agent info", async () => {
  const app = await createAppRoot("eve-prompt-placeholder-", {
    files: {
      "agent/instructions.md": AGENT_INSTRUCTIONS_TEMPLATE,
    },
  });
  const { agentConfig, hostMetadata } = await buildStaticManifest({
    developmentExtensions: defaultDevelopmentExtensions(),
    startPath: app.appRoot,
    writeToDisk: false,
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
