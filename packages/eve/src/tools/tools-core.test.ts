import { createHash } from "node:crypto";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { NOOP_ATTACHMENTS } from "#context/core-host.js";
import { sandboxAttachmentsHarness } from "#execution/attachments/harness.js";
import { hydrateSandboxAttachments, stageToolResultMedia } from "#execution/attachments/staging.js";
import { coalesceDeliverPayloads } from "#execution/deliver-payloads.js";
import { registerDefinitionSource } from "#internal/authored-definition/source-identity.js";
import { call } from "#public/events/index.js";
import { never } from "#public/tools/approval/index.js";
import { offloadContent, toolOutput, toolOutputPart, toolResultFrom } from "#public/tools/index.js";
import { noReply } from "#public/tools/no-reply.js";
import { defineHarness } from "#shared/harness-definition.js";
import { coreTestSession, ofType, withMockSandbox } from "#testing/core-session.js";
import { defineTool } from "#tools/definition.js";
import { readFile } from "#tools/provided/read-file.js";

const PALETTE = {
  black: [0, 0, 0],
  blue: [0, 0, 255],
  green: [0, 160, 0],
  orange: [255, 140, 0],
  red: [255, 0, 0],
  yellow: [255, 220, 0],
} as const;
type ColorName = keyof typeof PALETTE;
const STRIPE_COUNT = 3;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const STAGED_IMAGE_PATH = /\.eve\/attachments\/\S+\.png/u;
const MODEL_OUTPUT_TOKEN = "projected-X9K3";
const NOTE_PATH = /\/tmp\/\.eve\/tool-results\/[^\s"\\]+\.json/u;

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBuffer = Buffer.from(type, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])) >>> 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function renderStripesPng(stripes: readonly ColorName[]): Buffer {
  const width = 60;
  const height = 20;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stripeWidth = width / stripes.length;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x += 1) {
    const stripe = Math.min(Math.floor(x / stripeWidth), stripes.length - 1);
    row.set(PALETTE[stripes[stripe]!], 1 + x * 3);
  }
  const idat = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)), { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function readStripeColors(png: Buffer, stripeCount: number): ColorName[] | undefined {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  const width = png.readUInt32BE(16);
  const idat: Buffer[] = [];
  for (let offset = 8; offset + 8 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString("latin1", offset + 4, offset + 8) === "IDAT") {
      idat.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  const firstRow = inflateSync(Buffer.concat(idat)).subarray(1, 1 + width * 3);
  const colors: ColorName[] = [];
  for (let stripe = 0; stripe < stripeCount; stripe += 1) {
    const x = Math.floor((width / stripeCount) * (stripe + 0.5));
    const pixel = [...firstRow.subarray(x * 3, x * 3 + 3)];
    const name = (Object.keys(PALETTE) as ColorName[]).find((candidate) =>
      PALETTE[candidate].every((channel, index) => channel === pixel[index]),
    );
    if (name === undefined) return undefined;
    colors.push(name);
  }
  return colors;
}

function promptStripeColors(options: LanguageModelV4CallOptions): string[] | undefined {
  for (const message of [...options.prompt].reverse()) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.output.type !== "content") continue;
      for (const item of part.output.value) {
        if (item.type === "file" && item.data.type === "data") {
          const bytes =
            typeof item.data.data === "string"
              ? Buffer.from(item.data.data, "base64")
              : Buffer.from(item.data.data);
          return readStripeColors(bytes, STRIPE_COUNT);
        }
      }
    }
  }
  return undefined;
}

function lastUserText(options: LanguageModelV4CallOptions): string {
  const last = options.prompt.filter((m) => m.role === "user").at(-1);
  if (last === undefined) return "";
  return last.content
    .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function hasToolResultAfterLastUser(options: LanguageModelV4CallOptions): boolean {
  const roles = options.prompt.map((m) => m.role);
  return roles.lastIndexOf("tool") > roles.lastIndexOf("user");
}

function latestToolResult(
  options: LanguageModelV4CallOptions,
  name?: string,
): { readonly isError: boolean; readonly output: unknown } | undefined {
  for (const message of [...options.prompt].reverse()) {
    if (message.role !== "tool") continue;
    for (const part of [...message.content].reverse()) {
      if (part.type !== "tool-result") continue;
      if (name !== undefined && part.toolName !== name) continue;
      const isError =
        part.output.type === "error-text" ||
        part.output.type === "error-json" ||
        part.output.type === "execution-denied";
      return {
        isError,
        output: "value" in part.output ? part.output.value : part.output,
      };
    }
  }
  return undefined;
}

function approxTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

describe("core tool contracts over coreTestSession", () => {
  it("coalesces batched delivery payloads in order", () => {
    expect(
      coalesceDeliverPayloads([
        { context: ["Synthetic context: first delivery."], message: "Remember BATCH-FIRST." },
        { context: ["Synthetic context: second delivery."], message: "Remember BATCH-SECOND." },
      ]),
    ).toEqual({
      context: ["Synthetic context: first delivery.", "Synthetic context: second delivery."],
      message: "Remember BATCH-FIRST.\n\nRemember BATCH-SECOND.",
    });
  });

  it("exposes messages, multi-step chaining, toModelOutput projection, schema transforms, streaming, narrowing, and throw recovery", async () => {
    const hookMatches: Array<{ readonly echoed: string; readonly timestamp: number }> = [];
    const streamedProgress: unknown[] = [];

    const structuredEcho = defineTool({
      description: "Echoes the input as structured output.",
      execute: async (input) => ({
        echoed: input.label,
        nested: { ok: true },
        timestamp: 1_700_000_000,
      }),
      inputSchema: z.object({ label: z.string() }),
    });
    registerDefinitionSource(structuredEcho, { kind: "tool", name: "structured-echo" });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          on: {
            "call.settled"(event, ctx) {
              const match = toolResultFrom(call(ctx.view, event.data.callId), structuredEcho);
              if (match === undefined) return;
              hookMatches.push({
                echoed: match.output.echoed,
                timestamp: match.output.timestamp,
              });
            },
          },
        }),
        tools: {
          "always-throws": defineTool({
            approval: never(),
            description: "Always throws.",
            execute: async (): Promise<{ readonly ok: boolean }> => {
              throw new Error("always-throws: intentional failure");
            },
            inputSchema: z.object({ reason: z.string() }),
          }),
          check_model_output: defineTool({
            description: "Returns raw result with projected model output.",
            execute: async (input) => ({
              raw: true,
              secret: "internal-only-data",
              value: input.value,
            }),
            inputSchema: z.object({ value: z.string() }),
            toModelOutput: (output) => ({
              type: "json" as const,
              value: { projected: true, token: MODEL_OUTPUT_TOKEN, value: output.value },
            }),
          }),
          context_messages: defineTool({
            description:
              "Returns the message count and latest user text visible to this tool call.",
            execute(_input, ctx) {
              const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
              const lastUserTextValue =
                typeof lastUser?.content === "string"
                  ? lastUser.content
                  : Array.isArray(lastUser?.content)
                    ? lastUser.content
                        .filter(
                          (p): p is { text: string; type: "text" } =>
                            p.type === "text" && typeof p.text === "string",
                        )
                        .map((p) => p.text)
                        .join("\n")
                    : "";
              return { lastUserText: lastUserTextValue, messageCount: ctx.messages.length };
            },
            inputSchema: z.object({}),
          }),
          "lookup-step-a": defineTool({
            description: "Returns deterministic stepKey.",
            execute: async () => ({ stepKey: "K-9F2X" }),
            inputSchema: z.object({ topic: z.string().min(1) }),
          }),
          "lookup-step-b": defineTool({
            description: "Resolves stepKey from step A.",
            execute: async (input) =>
              input.stepKey === "K-9F2X"
                ? { ok: true, value: "phoenix-rising-9F2X" }
                : { error: "Unknown stepKey", ok: false },
            inputSchema: z.object({ stepKey: z.string().min(1) }),
          }),
          schema_validate: defineTool({
            description: "Validates trimmed non-empty string.",
            execute: (input) => ({ value: input.value }),
            inputSchema: z.object({ value: z.string().trim().min(1) }),
          }),
          "streamed-action": defineTool({
            description: "Streams preliminary output before final output.",
            async *execute(input) {
              yield { label: input.label, phase: "waiting" as const };
              yield { label: input.label, phase: "complete" as const };
            },
            inputSchema: z.object({ label: z.string() }),
          }),
          "structured-echo": structuredEcho,
        },
      },
      onEvent(publication) {
        if (
          !Array.isArray(publication) &&
          "type" in publication &&
          publication.type === "call.progress" &&
          publication.data.callId === "stream-1"
        ) {
          streamedProgress.push(publication.data.output);
        }
      },
      sessionId: "tools-core-suite",
      steps: (options) => {
        const message = lastUserText(options);
        if (message.includes("context_messages")) {
          if (!hasToolResultAfterLastUser(options)) {
            return { toolCall: { id: "ctx-1", input: {}, name: "context_messages" } };
          }
          return JSON.stringify(latestToolResult(options)?.output);
        }
        if (message.includes("lookup-step-a")) {
          const stepB = latestToolResult(options, "lookup-step-b");
          if (stepB !== undefined) return JSON.stringify(stepB.output);
          const stepA = latestToolResult(options, "lookup-step-a");
          if (stepA !== undefined) {
            const key = (stepA.output as { stepKey: string }).stepKey;
            return { toolCall: { id: "step-b", input: { stepKey: key }, name: "lookup-step-b" } };
          }
          return { toolCall: { id: "step-a", input: { topic: "phoenix" }, name: "lookup-step-a" } };
        }
        if (message.includes("check_model_output")) {
          if (!hasToolResultAfterLastUser(options)) {
            return {
              toolCall: { id: "proj-1", input: { value: "sample" }, name: "check_model_output" },
            };
          }
          return JSON.stringify(latestToolResult(options)?.output);
        }
        if (message.includes("schema_validate")) {
          if (!hasToolResultAfterLastUser(options)) {
            return {
              toolCall: {
                id: message.includes("blank") ? "sv-bad" : "sv-ok",
                input: { value: message.includes("blank") ? " " : "  normalized  " },
                name: "schema_validate",
              },
            };
          }
          return latestToolResult(options)?.isError
            ? "Blank value rejected."
            : "Schema validation checked.";
        }
        if (message.includes("streamed-action")) {
          if (!hasToolResultAfterLastUser(options)) {
            return {
              toolCall: {
                id: "stream-1",
                input: { label: "stream-probe" },
                name: "streamed-action",
              },
            };
          }
          return "streamed-action-ok";
        }
        if (message.includes("structured-echo")) {
          if (!hasToolResultAfterLastUser(options)) {
            return {
              toolCall: {
                id: "narrow-1",
                input: { label: "narrow-me" },
                name: "structured-echo",
              },
            };
          }
          return "structured-echo-ok";
        }
        if (message.includes("always-throws")) {
          if (!hasToolResultAfterLastUser(options)) {
            return {
              toolCall: {
                id: "throw-1",
                input: { reason: "test-error" },
                name: "always-throws",
              },
            };
          }
          return "Recovered after tool throw.";
        }
        return `Healthy: ${message}`;
      },
    });

    const ctxTurn = await session.send("Call context_messages with MARKER-CTX.");
    const ctxOutput = JSON.parse(String(ctxTurn.settledTurn?.output)) as {
      lastUserText: string;
      messageCount: number;
    };
    expect(ctxOutput.messageCount).toBeGreaterThanOrEqual(1);
    expect(ctxOutput.lastUserText).toContain("MARKER-CTX");

    const chainTurn = await session.send("Run lookup-step-a then lookup-step-b.");
    expect(String(chainTurn.settledTurn?.output)).toContain("phoenix-rising-9F2X");

    const projectedTurn = await session.send("Call check_model_output.");
    expect(String(projectedTurn.settledTurn?.output)).toContain(MODEL_OUTPUT_TOKEN);
    expect(String(projectedTurn.settledTurn?.output)).not.toContain("internal-only-data");

    const validSchema = await session.send("Call schema_validate.");
    expect(validSchema.settledTurn?.output).toBe("Schema validation checked.");
    const invalidSchema = await session.send("Call schema_validate with blank.");
    expect(invalidSchema.settledTurn?.output).toBe("Blank value rejected.");

    const streamedTurn = await session.send("Call streamed-action.");
    expect(streamedTurn.settledTurn?.output).toBe("streamed-action-ok");

    const narrowTurn = await session.send("Call structured-echo.");
    expect(narrowTurn.settledTurn?.output).toBe("structured-echo-ok");
    expect(hookMatches).toEqual([{ echoed: "narrow-me", timestamp: 1_700_000_000 }]);

    const throwTurn = await session.send("Call always-throws.");
    expect(throwTurn.settledTurn?.output).toBe("Recovered after tool throw.");
    const followUp = await session.send("Still healthy?");
    expect(followUp.settledTurn?.output).toBe("Healthy: Still healthy?");

    const events = await session.readEvents();
    const projectedSettled = ofType(events, "call.settled").find((e) => e.data.callId === "proj-1");
    expect(projectedSettled?.data.output).toEqual({
      raw: true,
      secret: "internal-only-data",
      value: "sample",
    });
    expect(
      ofType(events, "call.settled").find((e) => e.data.callId === "sv-ok")?.data.output,
    ).toEqual({ value: "normalized" });
    expect(ofType(events, "call.requested")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          capability: expect.objectContaining({ name: "schema_validate" }),
          inputError: expect.objectContaining({ code: "INVALID_TOOL_INPUT" }),
        }),
      }),
    );
    expect(streamedProgress).toEqual([
      { label: "stream-probe", phase: "waiting" },
      { label: "stream-probe", phase: "complete" },
    ]);
    expect(
      ofType(events, "call.settled").find((e) => e.data.callId === "throw-1")?.data.outcome,
    ).toBe("failed");
  });

  it("supports endsTurn predicates and no_reply with no assistant reply", async () => {
    const reactToNote = defineTool({
      description: "Reaction tool with endsTurn function.",
      endsTurn: (output) => (output as { posted: boolean }).posted,
      execute: async ({ emoji }) => ({ emoji, posted: emoji === "tada" }),
      inputSchema: z.object({ emoji: z.string().min(1) }),
    });

    const openTurnToolSession = (sessionId: string) =>
      coreTestSession({
        agent: {
          defaultTools: false,
          tools: {
            no_reply: noReply,
            react_to_note: reactToNote,
          },
        },
        sessionId,
        steps: (options) => {
          const message = lastUserText(options);
          if (message.includes("no_reply")) {
            if (!hasToolResultAfterLastUser(options)) {
              return {
                toolCall: {
                  id: "nr-1",
                  input: { reason: "The note needs no answer." },
                  name: "no_reply",
                },
              };
            }
            return "Replied after no_reply.";
          }
          if (!hasToolResultAfterLastUser(options)) {
            return {
              toolCall: {
                id: "react-1",
                input: { emoji: message.includes("rocket") ? "rocket" : "tada" },
                name: "react_to_note",
              },
            };
          }
          return "The rocket reaction isn't allowed, so nothing was posted.";
        },
      });

    const ended = await openTurnToolSession("ends-turn-true").send("Use react_to_note with tada.");
    expect(ended.status).toBe("idle");
    expect(ended.settledTurn?.output ?? "").toBe("");

    const continued = await openTurnToolSession("ends-turn-false").send(
      "Use react_to_note with rocket.",
    );
    expect(continued.status).toBe("idle");
    expect(String(continued.settledTurn?.output)).toContain("nothing was posted");

    const silent = await openTurnToolSession("no-reply-turn").send("Call no_reply.");
    expect(silent.status).toBe("idle");
    expect(silent.settledTurn?.output ?? "").toBe("");
  });

  it("offloads large tool results to sandbox files and keeps them out of the next model prompt", async () => {
    const issues = Array.from({ length: 100 }, (_, index) => ({
      body: `Body of issue ${index}. `.repeat(250),
      labels: [{ name: "bug" }, { name: "regression" }],
      number: index + 1,
      state: index % 4 === 0 ? "closed" : "open",
      title: `Issue ${index + 1}`,
      user: { login: `user${index}` },
    }));
    const issuesJson = JSON.stringify(issues);
    const openCount = issues.filter((issue) => issue.state === "open").length;
    const read: { text?: string } = {};

    const { hostPorts, sandbox } = withMockSandbox();
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        instructions: "You are a triage assistant.",
        tools: {
          list_issues: defineTool({
            description: "List the repository's issues.",
            execute: async () => issues,
            inputSchema: z.object({}),
            toModelOutput: offloadContent({ maxBytes: 80_000 }),
          }),
          read_result: defineTool({
            description: "Read a saved tool result and count its open issues.",
            execute: async (input, ctx) => {
              const sbx = await ctx.getSandbox();
              read.text = (await sbx.readTextFile({ path: input.path })) ?? undefined;
              const items = JSON.parse(read.text ?? "[]") as { state: string }[];
              return { open: items.filter((item) => item.state === "open").length };
            },
            inputSchema: z.object({ path: z.string() }),
          }),
        },
      },
      hostPorts,
      sessionId: "tools-core-offload",
      steps: [
        { toolCall: { id: "call-list", input: {}, name: "list_issues" } },
        (options) => {
          const promptJson = JSON.stringify(options.prompt.filter((m) => m.role !== "system"));
          const path = NOTE_PATH.exec(promptJson)?.[0];
          if (path === undefined) {
            throw new Error("The next model request has no saved-result note.");
          }
          return { toolCall: { id: "call-read", input: { path }, name: "read_result" } };
        },
        () => `${openCount} issues are open.`,
      ],
    });

    const result = await session.send("How many of these issues are open?");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toBe(`${openCount} issues are open.`);
    expect(session.calls).toHaveLength(3);

    const secondPrompt = JSON.stringify(
      session.calls[1]!.prompt.filter((m) => m.role !== "system"),
    );
    expect(secondPrompt).not.toContain("Body of issue 50.");
    const note = /Output of list_issues[\s\S]*?entire file\./.exec(secondPrompt)?.[0] ?? "";
    expect(approxTokens(note)).toBeLessThan(300);
    expect(approxTokens(secondPrompt) + 1).toBeLessThan(approxTokens(issuesJson) / 20);
    expect(read.text).toBe(JSON.stringify(issues, null, 2));
    expect([...sandbox.files.keys()].some((p) => p.startsWith("/tmp/.eve/tool-results/"))).toBe(
      true,
    );
  });

  it("delivers toModelOutput PNG media to the model and reopens the staged file via read_file after compaction", async () => {
    const { hostPorts } = withMockSandbox(undefined, {
      host: {
        attachments: {
          ...NOOP_ATTACHMENTS,
          hydrateSandboxAttachments,
          stageToolResultMedia,
        },
      },
    });

    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: sandboxAttachmentsHarness,
        tools: {
          read_file: readFile,
          "render-stripes": defineTool({
            description: "Renders colored vertical stripes as a PNG.",
            execute: async () => {
              const colors: ColorName[] = ["red", "green", "blue"];
              return { colors, imageBase64: renderStripesPng(colors).toString("base64") };
            },
            inputSchema: z.object({}),
            toModelOutput: (output) =>
              toolOutput.content([
                toolOutputPart.text("Rendered stripes:"),
                toolOutputPart.file(output.imageBase64, {
                  filename: "stripes.png",
                  mediaType: "image/png",
                }),
              ]),
          }),
        },
      },
      hostPorts,
      sessionId: "tools-core-media-compaction",
      steps: (options) => {
        if (
          options.prompt.some(
            (m) => m.role === "system" && m.content.includes("CONTEXT CHECKPOINT COMPACTION"),
          )
        ) {
          return "Alice asked for the colors of the rendered stripes.";
        }
        const colors = promptStripeColors(options);
        if (colors !== undefined) return colors.join(", ");
        const message = lastUserText(options);
        if (message.includes("render-stripes")) {
          return { toolCall: { id: "stripes-1", input: {}, name: "render-stripes" } };
        }
        const stagedPath = message.match(STAGED_IMAGE_PATH)?.[0];
        if (stagedPath !== undefined) {
          return {
            toolCall: { id: "reopen-1", input: { filePath: stagedPath }, name: "read_file" },
          };
        }
        throw new Error("The render-stripes image is missing from the replayed prompt.");
      },
    });

    const rendered = await session.send("Call render-stripes exactly once.");
    expect(rendered.status).toBe("idle");
    expect(rendered.settledTurn?.output).toBe("red, green, blue");

    const renderedCall = ofType(await session.readEvents(), "call.settled").find(
      (e) => e.data.callId === "stripes-1",
    );
    const { imageBase64 } = renderedCall!.data.output as { readonly imageBase64: string };
    const sha = createHash("sha256").update(Buffer.from(imageBase64, "base64")).digest("hex");
    const staged = `.eve/attachments/${sha.slice(0, 16)}/stripes.png`;

    await session.compact();
    const reopened = await session.send(`Reopen ${staged} and list colors.`);
    expect(reopened.status).toBe("idle");
    expect(reopened.settledTurn?.output).toBe("red, green, blue");

    const events = await session.readEvents();
    expect(ofType(events, "call.settled").filter((e) => e.data.outcome === "failed")).toEqual([]);
    expect(ofType(events, "call.requested").map((e) => e.data.capability.name)).toEqual([
      "render-stripes",
      "read_file",
    ]);
  });
});
