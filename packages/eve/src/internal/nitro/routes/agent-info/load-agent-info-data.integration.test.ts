import { describe, expect, it } from "vitest";

import { loadAgentInfoManifestData } from "#internal/nitro/routes/agent-info/load-agent-info-data.js";
import { resolveNitroCompiledArtifactsSource } from "#internal/nitro/routes/runtime-artifacts.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";

describe("loadAgentInfoData", () => {
  it("prefers bundled compiled artifacts over the app-root disk path", async () => {
    const runtime = await createTestRuntime({
      agent: {
        model: "openai/gpt-5.4",
        name: "agent-info-data-test-agent",
      },
    });

    await runtime.run(async () => {
      const agentInfoCompiledArtifactsSource = resolveNitroCompiledArtifactsSource({
        kind: "production",
        sandboxScope: "test-sandbox-scope",
      });
      expect(agentInfoCompiledArtifactsSource.kind).toBe("bundled");

      const data = await loadAgentInfoManifestData({
        compiledArtifactsSource: agentInfoCompiledArtifactsSource,
      });

      expect(data.manifest.config.name).toBe(runtime.manifest.config.name);
      expect(data.manifest.sandbox.sourceKind).toBe("module");
      expect(data.schedules).toEqual([]);
    });
  });
});
