import { realpath } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import { hasKnownDevServerFailure, startEveDev } from "#internal/testing/dev-server-harness.js";
import { type ScenarioAppDescriptor, useScenarioApp } from "#internal/testing/scenario-app.js";
import { sendDevelopmentMessage } from "../dev-client-harness/send-message.js";
import { createDevelopmentSessionState } from "../dev-client-harness/session.js";
import { DEV_SERVER_SCENARIO_TIMEOUT_MS } from "./dev-server-descriptors.js";

const scenarioApp = useScenarioApp();

const HOST_SANDBOX_DEV_DESCRIPTOR: ScenarioAppDescriptor = {
  dependencies: {
    zod: "^4.3.6",
  },
  files: {
    "agent/agent.ts": [
      'import { defineAgent } from "eve";',
      'export default defineAgent({ model: "openai/gpt-5.4-mini" });',
      "",
    ].join("\n"),
    "agent/extensions/code.ts": [
      'import code from "eve/extensions/code";',
      "export default code({});",
      "",
    ].join("\n"),
    "agent/instructions.md": "You are a helpful local coding assistant.\n",
    "agent/sandbox.ts": [
      'import { defineSandbox } from "eve/sandbox";',
      'import { HostSandbox } from "eve/sandbox/host";',
      "export const environment = HostSandbox.environment();",
      "export default defineSandbox(() => environment.open());",
      "",
    ].join("\n"),
    "agent/skills/hello.md": [
      "---",
      "description: Say hello from a host sandbox skill.",
      "---",
      "hello-from-host-skill",
      "",
    ].join("\n"),
    "agent/tools/inspect_host_sandbox.ts": [
      'import { defineTool } from "eve/tools";',
      'import { z } from "zod";',
      "",
      "export default defineTool({",
      '  description: "Inspect HostSandbox cwd and materialized skill content.",',
      "  inputSchema: z.object({}),",
      "  async execute(_input, ctx) {",
      "    const sandbox = await ctx.getSandbox();",
      "    const result = await sandbox.run({",
      '      command: \'printf "%s|%s" "$(pwd -P)" "$(cat "$EVE_SKILLS_DIR/hello/SKILL.md")"\',',
      "    });",
      "    return {",
      '      cwd: sandbox.resolvePath("."),',
      "      exitCode: result.exitCode,",
      "      stdout: result.stdout,",
      "    };",
      "  },",
      "});",
      "",
    ].join("\n"),
  },
  installDependencies: true,
  name: "host-sandbox-skills-dev",
};

describe.skipIf(process.platform === "win32")("eve dev HostSandbox with skills", () => {
  it(
    "prepares skills into HostSandbox and runs tools in the host directory when skills and code({}) are mounted",
    async () => {
      const app = await scenarioApp(HOST_SANDBOX_DEV_DESCRIPTOR);
      const server = await startEveDev(app.appRoot);

      try {
        const turn = await sendDevelopmentMessage({
          message: "Use inspect_host_sandbox.",
          session: createDevelopmentSessionState(),
          serverUrl: server.url,
        });

        expect(turn.events.filter((event) => event.type === "turn.settled")).toMatchObject([
          { data: { outcome: "completed" } },
        ]);
        const text = readCompletedMessages(turn.events);
        const canonicalAppRoot = await realpath(app.appRoot);
        expect(text).toContain(canonicalAppRoot);
        expect(text).toContain("hello-from-host-skill");

        const output = `${server.stdout()}\n${server.stderr()}`;
        expect(output).toContain("eve: initialized");
        expect(output).not.toContain("does not seed");
        expect(hasKnownDevServerFailure(output)).toBe(false);
      } finally {
        await server.stop();
      }
    },
    DEV_SERVER_SCENARIO_TIMEOUT_MS,
  );
});

function readCompletedMessages(
  events: readonly { readonly data?: unknown; readonly type: string }[],
): string {
  return events
    .flatMap((event) => {
      if (event.type !== "content.completed" || !isRecord(event.data)) {
        return [];
      }
      return typeof event.data.value === "string" ? [event.data.value] : [];
    })
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
