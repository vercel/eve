import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { createTestKernel } from "#testing/kernel.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { toolCallStreamResult } from "#testing/scripted-model.js";
import { foldingHandler, withOpenTurn } from "#testing/session-machine.js";

describe("tool-result media staging", () => {
  it("keeps the step when the sandbox rejects the write of a returned file", async () => {
    const execute = vi.fn(async () => ({ chart: "iVBORw0KGgo=" }));
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () =>
      toolCallStreamResult({ input: "{}", toolCallId: "inspect-1", toolName: "inspect" }),
    );
    const step = createTestKernel({
      agent: { model: { id: "media-test" } },
      handleEvent: foldingHandler(),
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map([
        [
          "inspect",
          {
            description: "Render a chart",
            execute,
            inputSchema: jsonSchema({ type: "object" }),
            name: "inspect",
            toModelOutput: (output) => ({
              type: "content",
              value: [
                {
                  data: { data: (output as { chart: string }).chart, type: "data" },
                  filename: "chart.png",
                  mediaType: "image/png",
                  type: "file",
                },
              ],
            }),
          },
        ],
      ]),
    });
    const sandbox = mockSandbox();
    const ctx = new ContextContainer();
    ctx.set(SandboxKey, {
      ...sandbox.access,
      open: async () => ({
        ...sandbox.session,
        writeBinaryFile: async () => {
          throw new Error("sandbox is past its timeout");
        },
      }),
    });
    const session = withOpenTurn(
      {
        compaction: {},
        continuationToken: "http:media-test",
        sessionId: "media-test",
        history: [],
      },
      { sequence: 1, turnId: "media-turn" },
    );
    enterSessionProjection(ctx, session.state);

    const result = await contextStorage.run(ctx, () =>
      step(session, { message: "Render the chart." }),
    );

    expect(execute).toHaveBeenCalledOnce();
    expect(doStream).toHaveBeenCalledOnce();
    const history = JSON.stringify(result.session.history);
    expect(history).toContain("Returned file chart.png (image/png) could not be stored.");
    expect(history).not.toContain("iVBORw0KGgo=");
  });
});
