import "#hosts/register-eve-host.js";
import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { SandboxKey } from "#context/keys.js";
import { sandboxAttachmentsHarness } from "#execution/attachments/harness.js";
import {
  hydrateSandboxAttachments,
  stageAttachmentsToSandbox,
  stageHistoryAttachments,
  stageToolResultMedia,
} from "#execution/attachments/staging.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { HarnessSession } from "#harness/types.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";

const runTurn = async (
  kernel: ReturnType<typeof createBareStepRunner>,
  session: HarnessSession,
  input: Parameters<ReturnType<typeof createBareStepRunner>>[1],
) => {
  let step = await kernel(session, input);
  while (step.outcome.kind === "continue") step = await kernel(step.session);
  return step;
};

const smallUsage = { inputTokens: 10, outputTokens: 2 };

const sessionOf = (sessionId: string): HarnessSession => ({
  compaction: {},
  continuationToken: `http:${sessionId}`,
  history: [],
  sessionId,
});

const lookupTool = () =>
  new Map([
    [
      "lookup",
      {
        description: "Look up a fact.",
        execute: async () => "found",
        inputSchema: jsonSchema({ properties: {}, type: "object" }),
        name: "lookup",
      },
    ],
  ]);

const attachmentPorts = {
  host: {
    attachments: {
      ...NOOP_ATTACHMENTS,
      hydrateSandboxAttachments,
      stageAttachmentsToSandbox,
      stageHistoryAttachments,
      stageToolResultMedia,
    },
  },
};

const textOfPromptMessage = (message: { readonly content: unknown }): string =>
  typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content
          .filter(
            (part): part is { readonly text: string; readonly type: "text" } =>
              typeof part === "object" &&
              part !== null &&
              (part as { readonly type?: unknown }).type === "text" &&
              typeof (part as { readonly text?: unknown }).text === "string",
          )
          .map((part) => part.text)
          .join("\n")
      : "";

describe("announcement splicing in shapeAttemptRequest", () => {
  it("places before-announcements ahead of a hydrated attachment turn message after mid-turn compaction without splitting assistant->tool", async () => {
    const sandbox = mockSandbox();
    const prompts: Array<readonly { readonly content: unknown; readonly role: string }[]> = [];
    let callCount = 0;

    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      prompts.push(
        options.prompt
          .filter((message) => message.role !== "system")
          .map((message) => ({ content: message.content, role: message.role })),
      );
      callCount += 1;
      if (callCount === 1) return textStreamResult("Earlier reply.", smallUsage);
      if (callCount === 2) {
        return toolCallStreamResult(
          { input: "{}", toolCallId: "call_last", toolName: "lookup" },
          smallUsage,
        );
      }
      return textStreamResult("Done.", smallUsage);
    });

    const compactionAndAnnounce = defineHarness({
      call: async (ctx, below) => {
        if (ctx.purpose === "turn" && ctx.step === 1) await ctx.compact();
        return below();
      },
      compact: async (ctx) => {
        const history = await ctx.getHistory();
        if (!history.some((message) => message.role === "tool")) return undefined;
        const turnStart = history.findLastIndex(
          (message) => message.role === "user" && textOfPromptMessage(message).includes("Inspect"),
        );
        if (turnStart <= 0) return undefined;
        return [
          {
            content: "Summary of earlier turns.",
            kind: "context.compaction",
            role: "user",
            summary: true,
          },
          ...history.slice(turnStart),
        ];
      },
      request: (ctx, below) => {
        ctx.announce({
          key: "skills",
          render: () => "Available skills: alpha",
          value: "v1",
        });
        return below();
      },
    });

    const ctx = new ContextContainer();
    ctx.set(SandboxKey, sandbox.access);
    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      ctx,
      handleEvent: async (publication) => {
        foldPublication(ctx, publication);
      },
      harness: [sandboxAttachmentsHarness, compactionAndAnnounce],
      hostPorts: attachmentPorts,
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: lookupTool(),
    });

    const first = await contextStorage.run(ctx, () =>
      runTurn(kernel, sessionOf("compaction-attachment-splice"), {
        message: "Earlier turn.",
      }),
    );
    expect(first.outcome).toEqual({ kind: "settled", turn: { output: "Earlier reply." } });

    const second = await contextStorage.run(ctx, () =>
      runTurn(kernel, first.session, {
        message: [
          { text: "Inspect this screenshot.", type: "text" },
          {
            data: pngBytes(800, 600),
            filename: "shot.png",
            mediaType: "image/png",
            type: "file",
          },
        ],
      }),
    );

    expect(second.outcome).toEqual({ kind: "settled", turn: { output: "Done." } });
    expect(prompts).toHaveLength(3);

    const postCompactionPrompt = prompts[2]!;
    expect(postCompactionPrompt.map((message) => message.role)).toEqual([
      "user",
      "user",
      "user",
      "assistant",
      "tool",
    ]);
    expect(textOfPromptMessage(postCompactionPrompt[0]!)).toContain("Summary of earlier turns.");
    expect(textOfPromptMessage(postCompactionPrompt[1]!)).toBe("Available skills: alpha");
    expect(textOfPromptMessage(postCompactionPrompt[2]!)).toContain("Inspect this screenshot.");

    const historyRoles = second.session.history.map((message) => message.role);
    expect(historyRoles.slice(0, 5)).toEqual(["user", "user", "user", "assistant", "tool"]);
    expect(textOfPromptMessage(second.session.history[1]!)).toBe("Available skills: alpha");
    expect(JSON.stringify(second.session.history)).toContain("eve-sandbox:");
  });

  it("never splits trailing assistant->tool when turnMessages cannot be located in a request-rewritten prompt", async () => {
    const prompts: Array<readonly { readonly content: unknown; readonly role: string }[]> = [];
    let callCount = 0;

    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      prompts.push(
        options.prompt
          .filter((message) => message.role !== "system")
          .map((message) => ({ content: message.content, role: message.role })),
      );
      callCount += 1;
      if (callCount === 1) return textStreamResult("Earlier reply.", smallUsage);
      if (callCount === 2) {
        return toolCallStreamResult(
          { input: "{}", toolCallId: "call_rewritten", toolName: "lookup" },
          smallUsage,
        );
      }
      return textStreamResult("Done.", smallUsage);
    });

    const rewriteAndAnnounce = defineHarness({
      call: async (ctx, below) => {
        if (ctx.purpose === "turn" && ctx.step === 1) await ctx.compact();
        return below();
      },
      compact: async (ctx) => {
        const history = await ctx.getHistory();
        if (!history.some((message) => message.role === "tool")) return undefined;
        const turnStart = history.findLastIndex(
          (message) => message.role === "user" && textOfPromptMessage(message).includes("Analyze"),
        );
        if (turnStart <= 0) return undefined;
        return [
          {
            content: "Summary of earlier turns.",
            kind: "context.compaction",
            role: "user",
            summary: true,
          },
          ...history.slice(turnStart),
        ];
      },
      request: async (ctx, below) => {
        ctx.announce({
          key: "skills",
          render: () => "Available skills: beta",
          value: "v1",
        });
        const req = await below();
        if (ctx.step !== 1) return req;
        return {
          ...req,
          messages: req.messages.map((message) =>
            message.role === "user" && textOfPromptMessage(message).includes("Analyze")
              ? { ...message, content: "Rewritten waking turn message." }
              : message,
          ),
        };
      },
    });

    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      handleEvent: async () => {},
      harness: [rewriteAndAnnounce],
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: lookupTool(),
    });

    const first = await runTurn(kernel, sessionOf("compaction-rewritten-fallback"), {
      message: "Earlier turn.",
    });
    expect(first.outcome).toEqual({ kind: "settled", turn: { output: "Earlier reply." } });

    const second = await runTurn(kernel, first.session, { message: "Analyze the failure." });
    expect(second.outcome).toEqual({ kind: "settled", turn: { output: "Done." } });
    expect(prompts).toHaveLength(3);

    const postCompactionPrompt = prompts[2]!;
    expect(postCompactionPrompt.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(textOfPromptMessage(postCompactionPrompt[0]!)).toContain("Summary of earlier turns.");
    expect(textOfPromptMessage(postCompactionPrompt[0]!)).toContain(
      "Rewritten waking turn message.",
    );
    expect(textOfPromptMessage(postCompactionPrompt[3]!)).toBe("Available skills: beta");
  });

  it("preserves before and after_input announcement placement around trailing user turn messages", async () => {
    const prompts: Array<readonly { readonly content: unknown; readonly role: string }[]> = [];
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      prompts.push(
        options.prompt
          .filter((message) => message.role !== "system")
          .map((message) => ({ content: message.content, role: message.role })),
      );
      return textStreamResult("Ack.", smallUsage);
    });

    const announceBoth = defineHarness({
      request: (ctx, below) => {
        ctx.announce({
          key: "before-note",
          render: () => "Before note",
          value: "1",
        });
        ctx.announce({
          key: "after-note",
          placement: "after_input",
          render: () => "After note",
          value: "1",
        });
        return below();
      },
    });

    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      handleEvent: async () => {},
      harness: [announceBoth],
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map(),
    });

    const result = await kernel(sessionOf("before-and-after-placement"), {
      context: ["Context A.", "Context B."],
      message: "Hello world.",
    });
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Ack." } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.map((message) => textOfPromptMessage(message))).toEqual([
      "Before note",
      "Context A.",
      "Context B.",
      "Hello world.",
      "After note",
    ]);
  });

  it("steps back across contiguous trailing user messages when turnMessages cannot be matched", async () => {
    const prompts: Array<readonly { readonly content: unknown; readonly role: string }[]> = [];
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      prompts.push(
        options.prompt
          .filter((message) => message.role !== "system")
          .map((message) => ({ content: message.content, role: message.role })),
      );
      return textStreamResult("Ack.", smallUsage);
    });

    const rewriteUserAndAnnounce = defineHarness({
      request: async (ctx, below) => {
        ctx.announce({
          key: "before-note",
          render: () => "Before rewritten user",
          value: "1",
        });
        ctx.announce({
          key: "after-note",
          placement: "after_input",
          render: () => "After rewritten user",
          value: "1",
        });
        const req = await below();
        const rewrites: Record<string, string> = {
          "Context A.": "Rewritten context A.",
          "Context B.": "Rewritten context B.",
          "Original input.": "Rewritten input.",
        };
        return {
          ...req,
          messages: req.messages.map((message) => {
            if (message.role !== "user") return message;
            const replacement = rewrites[textOfPromptMessage(message)];
            return replacement !== undefined ? { ...message, content: replacement } : message;
          }),
        };
      },
    });

    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      handleEvent: async () => {},
      harness: [rewriteUserAndAnnounce],
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map(),
    });

    const result = await kernel(sessionOf("rewritten-trailing-user"), {
      context: ["Context A.", "Context B."],
      message: "Original input.",
    });
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Ack." } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.map((message) => textOfPromptMessage(message))).toEqual([
      "Before rewritten user",
      "Rewritten context A.",
      "Rewritten context B.",
      "Rewritten input.",
      "After rewritten user",
    ]);
  });

  it("does not split imported assistant->tool when before-announcement partially matches at the tool result", async () => {
    const prompts: Array<readonly { readonly content: unknown; readonly role: string }[]> = [];
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      prompts.push(
        options.prompt
          .filter((message) => message.role !== "system")
          .map((message) => ({ content: message.content, role: message.role })),
      );
      return textStreamResult("Imported before ok.", smallUsage);
    });

    const stripNarrationAndAnnounce = defineHarness({
      request: async (ctx, below) => {
        ctx.announce({
          key: "before-note",
          render: () => "Before imported turn",
          value: "1",
        });
        const req = await below();
        return {
          ...req,
          messages: req.messages.map((message) =>
            message.role === "assistant" && Array.isArray(message.content)
              ? {
                  ...message,
                  content: message.content.filter((part) => part.type !== "text"),
                }
              : message,
          ),
        };
      },
    });

    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      handleEvent: async () => {},
      harness: [stripNarrationAndAnnounce],
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: lookupTool(),
    });

    const result = await runTurn(kernel, sessionOf("imported-partial-before"), {
      history: [
        {
          parts: [
            { text: "Checking now.", type: "text" },
            { input: {}, name: "lookup", output: "found", type: "tool" },
          ],
          role: "assistant",
        },
      ],
      message: "Follow up.",
    });

    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Imported before ok." } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "user",
      "user",
    ]);
    expect(textOfPromptMessage(prompts[0]![2]!)).toBe("Before imported turn");
    expect(textOfPromptMessage(prompts[0]![3]!)).toBe("Follow up.");
  });

  it("does not split imported assistant->tool when after_input partially matches at the assistant call", async () => {
    const prompts: Array<readonly { readonly content: unknown; readonly role: string }[]> = [];
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async (options) => {
      prompts.push(
        options.prompt
          .filter((message) => message.role !== "system")
          .map((message) => ({ content: message.content, role: message.role })),
      );
      return textStreamResult("Imported after ok.", smallUsage);
    });

    const rewriteResultAndAnnounce = defineHarness({
      request: async (ctx, below) => {
        ctx.announce({
          key: "after-note",
          placement: "after_input",
          render: () => "After imported turn",
          value: "1",
        });
        const req = await below();
        return {
          ...req,
          messages: req.messages.map((message) => {
            if (message.role === "tool" && Array.isArray(message.content)) {
              return {
                ...message,
                content: message.content.map((part) =>
                  part.type === "tool-result"
                    ? { ...part, output: { type: "text" as const, value: "rewritten" } }
                    : part,
                ),
              };
            }
            if (message.role === "user" && textOfPromptMessage(message) === "Follow up.") {
              return { ...message, content: "Rewritten follow up." };
            }
            return message;
          }),
        };
      },
    });

    const kernel = createBareStepRunner({
      agent: { model: { id: "anthropic/claude-sonnet-4" } },
      handleEvent: async () => {},
      harness: [rewriteResultAndAnnounce],
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: lookupTool(),
    });

    const result = await runTurn(kernel, sessionOf("imported-partial-after"), {
      history: [
        {
          parts: [
            { text: "Checking now.", type: "text" },
            { input: {}, name: "lookup", output: "found", type: "tool" },
          ],
          role: "assistant",
        },
      ],
      message: "Follow up.",
    });

    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Imported after ok." } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "user",
      "user",
    ]);
    expect(textOfPromptMessage(prompts[0]![2]!)).toBe("Rewritten follow up.");
    expect(textOfPromptMessage(prompts[0]![3]!)).toBe("After imported turn");
  });
});
