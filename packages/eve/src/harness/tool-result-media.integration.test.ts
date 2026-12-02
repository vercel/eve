// @linux-only: tool result media; mock sandbox
import { jsonSchema } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { createTestKernel } from "#internal/testing/kernel.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { foldingHandler, withOpenTurn } from "#internal/testing/session-machine.js";

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
  outputTokens: { reasoning: 0, text: 1, total: 1 },
};

describe("tool-result media staging", () => {
  it("keeps the step when the sandbox rejects the write of a returned file", async () => {
    const execute = vi.fn(async () => ({ chart: "iVBORw0KGgo=" }));
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () => ({
      stream: convertArrayToReadableStream([
        { type: "tool-call", toolCallId: "inspect-1", toolName: "inspect", input: "{}" },
        { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage },
      ]),
    }));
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

  const samplePdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
  const samplePng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s0AAAAASUVORK5CYII=",
    "base64",
  );

  it.each([
    ["ollama.chat", "gpt-oss:20b", false],
    ["openai-compatible", "llama3", false],
    ["anthropic.messages", "claude-sonnet-5", true],
    ["openai.chat", "gpt-5", true],
  ] as const)(
    "hydrates PDF attachments for %s (%s) with inline=%s while keeping images inline",
    async (provider, modelId, expectsInlinePdf) => {
      const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () => ({
        stream: convertArrayToReadableStream([
          { id: "t1", type: "text-start" },
          { delta: "Done.", id: "t1", type: "text-delta" },
          { id: "t1", type: "text-end" },
          { finishReason: { unified: "stop", raw: undefined }, type: "finish", usage },
        ]),
      }));
      const step = createTestKernel({
        agent: { model: { id: `${provider}/${modelId}` } },
        handleEvent: foldingHandler(),
        resolveModel: async () => new MockLanguageModelV4({ doStream, modelId, provider }),
        tools: new Map(),
      });
      const sandbox = mockSandbox();
      const ctx = new ContextContainer();
      ctx.set(SandboxKey, sandbox.access);
      const session = withOpenTurn(
        {
          compaction: {},
          continuationToken: `http:pdf-${provider}`,
          history: [],
          sessionId: `pdf-${provider}`,
        },
        { sequence: 1, turnId: `turn-${provider}` },
      );
      enterSessionProjection(ctx, session.state);

      await contextStorage.run(ctx, () =>
        step(session, {
          message: [
            { text: "Summarize these files.", type: "text" },
            { data: samplePdf, filename: "survey.pdf", mediaType: "application/pdf", type: "file" },
            { data: samplePng, filename: "chart.png", mediaType: "image/png", type: "file" },
            {
              data: Buffer.from("id,name\n1,alpha\n"),
              filename: "data.csv",
              mediaType: "text/csv",
              type: "file",
            },
          ],
        }),
      );

      expect(doStream).toHaveBeenCalledOnce();
      const prompt = doStream.mock.calls[0]![0].prompt;
      const userParts = prompt
        .filter((message) => message.role === "user")
        .flatMap((message) => message.content);
      const textParts = userParts.filter((part) => part.type === "text").map((part) => part.text);
      const fileMediaTypes = userParts
        .filter((part) => part.type === "file")
        .map((part) => part.mediaType);

      expect(textParts.some((text) => text.includes("survey.pdf (application/pdf)"))).toBe(true);
      expect(textParts.some((text) => text.includes("data.csv (text/csv)"))).toBe(true);
      expect(fileMediaTypes).toContain("image/png");
      if (expectsInlinePdf) {
        expect(fileMediaTypes).toContain("application/pdf");
      } else {
        expect(fileMediaTypes).not.toContain("application/pdf");
      }
    },
  );
});
