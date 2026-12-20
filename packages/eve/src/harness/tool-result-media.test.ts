import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { SandboxKey } from "#context/keys.js";
import { defineTool } from "#embed/bare-core-agent.js";
import { sandboxAttachmentsHarness } from "#execution/attachments/harness.js";
import { stageToolResultMedia } from "#execution/attachments/staging.js";
import { createBareCoreTestSession } from "#testing/bare-core-session.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineJsonSchema } from "#tools/schema.js";

describe("tool-result media staging", () => {
  it("keeps the step when the sandbox rejects the write of a returned file", async () => {
    const execute = vi.fn(async () => ({ chart: "iVBORw0KGgo=" }));
    let calls = 0;
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () =>
      calls++ === 0
        ? toolCallStreamResult({ input: "{}", toolCallId: "inspect-1", toolName: "inspect" })
        : textStreamResult("Chart could not be stored."),
    );
    const sandbox = mockSandbox();
    const session = createBareCoreTestSession({
      hostPorts: {
        host: {
          attachments: { ...NOOP_ATTACHMENTS, stageToolResultMedia },
          stepLifecycle: {
            seedContext(ctx) {
              ctx.setVirtualContext(SandboxKey, {
                ...sandbox.access,
                open: async () => ({
                  ...sandbox.session,
                  writeBinaryFile: async () => {
                    throw new Error("sandbox is past its timeout");
                  },
                }),
              });
            },
          },
        },
      },
      model: new MockLanguageModelV4({ doStream }),
      tools: {
        inspect: defineTool({
          description: "Render a chart",
          execute,
          inputSchema: defineJsonSchema({ type: "object" }),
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
        }),
      },
      use: [sandboxAttachmentsHarness],
    });

    await session.send("Render the chart.");

    expect(execute).toHaveBeenCalledOnce();
    expect(doStream).toHaveBeenCalledTimes(2);
    const history = JSON.stringify(await session.history());
    expect(history).toContain("Returned file chart.png (image/png) could not be stored.");
    expect(history).not.toContain("iVBORw0KGgo=");
  });
});
