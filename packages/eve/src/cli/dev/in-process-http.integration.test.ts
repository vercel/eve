import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { Client } from "#client/index.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { readDevelopmentModelCredential } from "#internal/model-auth/development-broker-client.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { defineAgent } from "#public/definitions/agent.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";

describe("in-process HTTP dev server", () => {
  it("serves eve/client over a plain Node HTTP server with zero Nitro", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Hello over plain Node HTTP."),
        modelId: "in-process-http-scripted",
        provider: "eve-test",
      }),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "http-dev-agent",
      },
    });

    await test.run(async () => {
      const bundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const agent = fromCompiledBundle(bundle);
      const server = await startInProcessHttpServer({ agent, appRoot: process.cwd() });
      try {
        const client = new Client({ baseUrl: server.url });
        const health = await client.health();
        expect(health.ok).toBe(true);

        vi.stubEnv("EVE_DEV", "1");
        vi.stubEnv("EVE_DEV_CONTROL_URL", server.url);
        vi.stubEnv("AI_GATEWAY_API_KEY", "test-gateway-key");
        try {
          await expect(readDevelopmentModelCredential("gateway")).resolves.toMatchObject({
            kind: "api-key",
            token: "test-gateway-key",
          });
        } finally {
          vi.unstubAllEnvs();
        }

        const created = await client.sessions.create({ message: "Say hello." });
        const reply = await created.delivery.result();
        expect(reply.reply).toBe("Hello over plain Node HTTP.");
        await created.session.end();
      } finally {
        await server.close();
      }
    });
  });
});
