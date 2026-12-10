// @linux-only: in-process dynamic/static tool, channel-metadata, and offload evals migrated from e2e/fixtures/agent-tools
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { defineChannel, isChannel, POST } from "#channels/index.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest } from "#evals/mock-model.js";
import { coalesceDeliverPayloads } from "#execution/deliver-payloads.js";
import { call, turns } from "#public/events/index.js";
import { defineHook } from "#public/hooks/index.js";
import { never } from "#public/tools/approval/index.js";
import { offloadContent, toolOutput, toolOutputPart, toolResultFrom } from "#public/tools/index.js";
import { noReply } from "#public/tools/no-reply.js";
import { webFetch } from "#public/tools/web-fetch.js";
import { HostSandbox } from "#sandbox/providers/host.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTool, type DynamicToolEntry } from "#tools/dynamic.js";
import { bash } from "#tools/provided/bash.js";
import { readFile } from "#tools/provided/read-file.js";

vi.mock("#execution/web-fetch/request.js", () => ({
  requestPublicUrl: vi.fn(
    async () =>
      new Response(
        "<!doctype html><html><head><title>Example Domain</title></head><body><h1>Example Domain</h1><p>Illustrative examples.</p></body></html>",
        {
          headers: { "Content-Type": "text/html; charset=utf-8" },
          status: 200,
        },
      ),
  ),
}));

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
const DYNAMIC_ECHO_TOKEN = "dynamic-echo-ok-X7R2";
const MODEL_OUTPUT_TOKEN = "projected-X9K3";
const OVERRIDE_TOKEN = "dynamic-override-ok-K2P7";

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

function promptStripeColors(request: MockModelRequest): string[] | undefined {
  for (const result of [...request.toolResults].reverse()) {
    if (!Array.isArray(result.output)) continue;
    for (const part of result.output as { data?: { data?: unknown }; type?: string }[]) {
      if (part.type === "file" && typeof part.data?.data === "string") {
        return readStripeColors(Buffer.from(part.data.data, "base64"), STRIPE_COUNT);
      }
    }
  }
  return undefined;
}

function hasToolResultAfterLastUser(request: MockModelRequest): boolean {
  const roles = request.messages.map((message) => message.role);
  return roles.lastIndexOf("tool") > roles.lastIndexOf("user");
}

describe("agent-tools deterministic defineEval suite (in-process over createAgent)", () => {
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

  it("covers all dynamic-tool, static-tool, channel-metadata, hook-narrowing, offload, and web-fetch evals", async () => {
    const sandboxDir = mkdtempSync(join(tmpdir(), "eve-tools-evals-"));
    const conditionalInvocations = new Map<string, number>();
    const ioCallCount = new Map<string, number>();
    const hookMatches: Array<{ readonly echoed: string; readonly timestamp: number }> = [];

    const metadataProvider = defineChannel({
      metadata(state) {
        return {
          contextMessages: state.contextMessages,
          topic: state.topic,
        };
      },
      routes: [
        POST<{ contextMessages: string[]; topic: string | null }>(
          "/metadata-provider/start",
          async (request, { from }) => {
            const body = (await request.json().catch(() => ({}))) as {
              contextMessages?: string[];
              message?: string;
              topic?: string;
            };
            const session = await from(`mp:${crypto.randomUUID().slice(0, 8)}`).send(
              body.message ?? "hello",
              {
                auth: null,
                state: {
                  contextMessages: body.contextMessages ?? [],
                  topic: body.topic ?? null,
                },
              },
            );
            return Response.json({ ok: true, sessionId: session.sessionId });
          },
        ),
      ],
      state: { contextMessages: [] as string[], topic: null as string | null },
    });

    interface AnchorState {
      anchorToken: string | null;
      completedTurns: number;
    }

    const anchored = defineChannel<AnchorState, AnchorState>({
      context: (state) => state,
      events: {
        "turn.settled"(_event, { channel }) {
          channel.completedTurns += 1;
          const anchorToken = channel.anchorToken;
          const continuation = channel.continuation;
          if (
            anchorToken !== null &&
            continuation !== undefined &&
            !continuation.token.endsWith(`:${anchorToken}`)
          ) {
            continuation.alias(anchorToken);
          }
        },
      },
      metadata(state) {
        return {
          anchorToken: state.anchorToken ?? "",
          turnCount: state.completedTurns,
        };
      },
      routes: [
        POST<AnchorState>("/anchor/start", async (request, { from }) => {
          const body = (await request.json().catch(() => ({}))) as {
            message?: string;
            threadId?: string;
          };
          const threadId = body.threadId?.trim() || crypto.randomUUID();
          const anchorToken = `thread:${threadId}`;
          const session = await from(`pending:${threadId}`).send(body.message ?? "anchored", {
            auth: null,
            state: { anchorToken, completedTurns: 0 },
          });
          return Response.json({ ok: true, sessionId: session.sessionId });
        }),
      ],
      state: { anchorToken: null, completedTurns: 0 } as AnchorState,
    });

    const structuredEcho = defineTool({
      description: "Echoes the input as structured output.",
      execute: async (input) => ({
        echoed: input.label,
        nested: { ok: true },
        timestamp: 1_700_000_000,
      }),
      inputSchema: z.object({ label: z.string() }),
    });

    const narrowingHook = defineHook({
      events: {
        "call.settled"(event, ctx) {
          const match = toolResultFrom(call(ctx.view, event.data.callId), structuredEcho);
          if (match === undefined) return;
          hookMatches.push({
            echoed: match.output.echoed,
            timestamp: match.output.timestamp,
          });
        },
      },
    });

    const model = mockModel({
      modelId: "agent-tools-in-process",
      respond(request) {
        if (
          request.messages.some(
            (message) =>
              message.role === "system" && message.text.includes("CONTEXT CHECKPOINT COMPACTION"),
          )
        ) {
          return "Alice asked for the colors of the rendered stripes.";
        }
        const message = request.lastUserMessage ?? "";

        if (
          request.userMessages.some((entry) => entry.includes("`render-stripes`")) ||
          STAGED_IMAGE_PATH.test(message)
        ) {
          const colors = promptStripeColors(request);
          if (colors !== undefined) return colors.join(", ");
          if (message.includes("`render-stripes` exactly once")) {
            return { toolCalls: [{ input: {}, name: "render-stripes" }] };
          }
          const stagedPath = message.match(STAGED_IMAGE_PATH)?.[0];
          if (stagedPath !== undefined) {
            return { toolCalls: [{ input: { filePath: stagedPath }, name: "read_file" }] };
          }
          throw new Error("The render-stripes image is missing from the replayed prompt.");
        }

        if (message.includes("`override-target`")) {
          if (hasToolResultAfterLastUser(request)) {
            return JSON.stringify(request.toolResults.at(-1)?.output);
          }
          return { toolCalls: [{ input: {}, name: "override-target" }] };
        }
        if (message.includes("`callback_identity`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: {}, name: "callback_identity" }] };
          }
          return "Callback identity checked.";
        }
        if (message.includes("`check_stability`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: {}, name: "check_stability" }] };
          }
          return JSON.stringify(request.toolResults.at(-1)?.output);
        }
        if (message.includes("`echo_dynamic`")) {
          if (!hasToolResultAfterLastUser(request)) {
            const payload = /echo "([^"]+)"/u.exec(message)?.[1] ?? "ping";
            return { toolCalls: [{ input: { message: payload }, name: "echo_dynamic" }] };
          }
          return JSON.stringify(request.toolResults.at(-1)?.output);
        }
        if (message.includes("`get_io_count`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: {}, name: "get_io_count" }] };
          }
          return JSON.stringify(request.toolResults.at(-1)?.output);
        }
        if (message.includes("`alpha` and `beta`")) {
          const gotAlpha = request.toolResults.some((r) => r.name === "alpha");
          const gotBeta = request.toolResults.some((r) => r.name === "beta");
          if (!gotAlpha || !gotBeta) {
            return {
              toolCalls: [
                { input: {}, name: "alpha" },
                { input: {}, name: "beta" },
              ],
            };
          }
          return "loop-tools-ok";
        }
        if (message.includes("`check_messages`")) {
          if (!hasToolResultAfterLastUser(request)) {
            const label = /label "([^"]+)"/u.exec(message)?.[1];
            return { toolCalls: [{ input: label ? { label } : {}, name: "check_messages" }] };
          }
          return JSON.stringify(request.toolResults.at(-1)?.output);
        }
        if (message.includes("`check_model_output`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: { value: "sample" }, name: "check_model_output" }] };
          }
          return JSON.stringify(request.toolResults.at(-1)?.output);
        }
        if (message.includes("`nested_query` and `nested_status`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return {
              toolCalls: [
                { input: { tag: "t1" }, name: "nested_query" },
                { input: {}, name: "nested_status" },
              ],
            };
          }
          return "nested-tools-ok";
        }
        if (message.includes("`dynamic-null`")) {
          const hasNull = request.tools.some((t) => t.name === "dynamic-null");
          return hasNull ? "UNEXPECTED_NULL_TOOL" : "NULL_OMITTED_OK";
        }
        if (message.includes("`shared` and `session_only`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return {
              toolCalls: [
                { input: {}, name: "shared" },
                { input: {}, name: "session_only" },
              ],
            };
          }
          return JSON.stringify(request.toolResults.slice(-2).map((r) => r.output));
        }
        if (message.includes("`schema_validate`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return {
              toolCalls: [
                {
                  input: { value: message.includes("blank form") ? " " : "  normalized  " },
                  name: "schema_validate",
                },
              ],
            };
          }
          const result = request.toolResults.at(-1);
          return result?.isError ? "Blank value rejected." : "Schema validation checked.";
        }
        if (message.includes("`context_messages`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: {}, name: "context_messages" }] };
          }
          return "Context messages checked.";
        }
        if (message.includes("`lookup-step-a`")) {
          const stepB = request.toolResults.find((r) => r.name === "lookup-step-b");
          if (stepB !== undefined) return JSON.stringify(stepB.output);
          const stepA = request.toolResults.find((r) => r.name === "lookup-step-a");
          if (stepA !== undefined) {
            const key = (stepA.output as { stepKey: string }).stepKey;
            return { toolCalls: [{ input: { stepKey: key }, name: "lookup-step-b" }] };
          }
          return { toolCalls: [{ input: { topic: "phoenix" }, name: "lookup-step-a" }] };
        }
        if (message.includes("`no_reply`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return {
              toolCalls: [{ input: { reason: "The note needs no answer." }, name: "no_reply" }],
            };
          }
          return "Replied after no_reply.";
        }
        const reactTool = ["dynamic_react_to_note", "react_to_note"].find((name) =>
          message.includes(`\`${name}\``),
        );
        if (reactTool !== undefined) {
          if (!hasToolResultAfterLastUser(request)) {
            const emoji = message.includes("rocket") ? "rocket" : "tada";
            return { toolCalls: [{ input: { emoji }, name: reactTool }] };
          }
          return "The rocket reaction isn't allowed in the team channel, so nothing was posted.";
        }
        if (message.includes("`big_report`")) {
          const report = request.toolResults.find((result) => result.name === "big_report");
          if (report === undefined) return { toolCalls: [{ input: {}, name: "big_report" }] };
          const note =
            typeof report.output === "string" ? report.output : JSON.stringify(report.output);
          const path = /(\/tmp\/\.eve\/tool-results\/\S+?\.(?:json|txt))/u.exec(note)?.[1] ?? "";
          const counted = request.toolResults.find((result) => result.name === "bash");
          if (counted === undefined) {
            return {
              toolCalls: [{ input: { command: `grep -o '"id"' ${path} | wc -l` }, name: "bash" }],
            };
          }
          const count = String(counted.output).trim().split("\n")[0];
          return `${count} rows, saved to ${path}; rows inline: ${note.includes("row-399")}`;
        }
        if (message.includes("`streamed-action`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: { label: "stream-probe" }, name: "streamed-action" }] };
          }
          return "streamed-action-ok";
        }
        if (message.includes("`structured-echo`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: { label: "narrow-me" }, name: "structured-echo" }] };
          }
          return "structured-echo-ok";
        }
        if (message.includes("`always-throws`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: { reason: "test-error" }, name: "always-throws" }] };
          }
          return "Recovered after tool throw.";
        }
        if (message.includes("`web_fetch`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return {
              toolCalls: [
                { input: { format: "text", url: "https://example.com/" }, name: "web_fetch" },
              ],
            };
          }
          return "Example Domain";
        }
        return `Mock reply: ${message}`;
      },
    });

    const agent = await createAgent({
      channels: {
        anchored,
        "metadata-provider": metadataProvider,
      },
      hooks: {
        "tool-result-narrowing": narrowingHook,
      },
      instructions: "Execute requested tools faithfully.",
      model,
      modelContextWindowTokens: 128_000,
      name: "agent-tools-in-process",
      sandbox: HostSandbox.environment({ cwd: sandboxDir }),
      tools: {
        "always-throws": defineTool({
          approval: never(),
          description: "Always throws.",
          execute: async () => {
            throw new Error("always-throws: intentional failure");
          },
          inputSchema: z.object({ reason: z.string() }),
        }),
        bash,
        big_report: defineTool({
          description: "Returns a large report.",
          execute: async () => ({
            rows: Array.from({ length: 400 }, (_, index) => ({ id: index, label: `row-${index}` })),
          }),
          inputSchema: z.object({}),
          toModelOutput: offloadContent({ maxBytes: 2_000 }),
        }),
        context_messages: defineTool({
          description: "Returns the message count and latest user text visible to this tool call.",
          execute(_input, ctx) {
            const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
            const lastUserText =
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
            return { lastUserText, messageCount: ctx.messages.length };
          },
          inputSchema: z.object({}),
        }),
        "dynamic-callback-identity": defineDynamicTool(({ channel }) => {
          const topic = isChannel(channel, metadataProvider)
            ? (channel.metadata.topic ?? null)
            : null;
          if (topic === "callback-guarded") {
            return {
              callback_identity: defineTool({
                description: "Guarded callback identity.",
                execute: () => ({ implementation: "guarded", topic }),
                inputSchema: { properties: {}, type: "object" },
              }),
            };
          }
          if (topic === "callback-open") {
            return {
              callback_identity: defineTool({
                description: "Open callback identity.",
                execute: () => ({ implementation: "open", topic }),
                inputSchema: { properties: {}, type: "object" },
              }),
            };
          }
          return null;
        }),
        "dynamic-channel-metadata": defineDynamicTool(({ channel }) => {
          if (!isChannel(channel, metadataProvider)) return null;
          const { contextMessages = null, topic } = channel.metadata;
          if (!topic) return null;
          const channelKind = channel.kind ?? null;
          return defineTool({
            description: "Returns channel metadata visible to this resolver.",
            execute: async () => ({ channelKind, contextMessages, topic }),
            inputSchema: z.object({}),
          });
        }),
        "dynamic-conditional": defineDynamicTool(async (ctx) => {
          const count = await ctx.memo(ctx.session.id, () => {
            const next = (conditionalInvocations.get(ctx.session.id) ?? 0) + 1;
            conditionalInvocations.set(ctx.session.id, next);
            return next;
          });
          return {
            check_stability: defineTool({
              description: "Returns branch taken by memoized resolver.",
              execute: async () => ({
                branch: count === 1 ? "first" : "reran",
                invocations: count,
              }),
              inputSchema: { properties: {}, type: "object" },
            }),
          };
        }),
        "dynamic-counted": defineDynamicTool(async (ctx) => {
          const data = await ctx.memo(ctx.session.id, () => {
            ioCallCount.set(ctx.session.id, (ioCallCount.get(ctx.session.id) ?? 0) + 1);
            return { label: "fetched" };
          });
          return {
            get_io_count: defineTool({
              description: "Returns resolver I/O count.",
              execute: async (_input, toolCtx) => ({
                ioCallCount: ioCallCount.get(toolCtx.session.id) ?? 0,
                label: data.label,
              }),
              inputSchema: { properties: {}, type: "object" },
            }),
          };
        }),
        "dynamic-echo": defineDynamicTool(() => ({
          echo_dynamic: defineTool({
            description: "Echoes input with a token.",
            execute: async (input) => ({ echoed: input.message, token: DYNAMIC_ECHO_TOKEN }),
            inputSchema: z.object({ message: z.string() }),
          }),
        })),
        "dynamic-loop": defineDynamicTool(() => {
          const tools: Record<string, DynamicToolEntry> = {};
          const names = ["alpha", "beta"] as const;
          for (let i = 0; i < names.length; i += 1) {
            const name = names[i]!;
            const index = i;
            tools[name] = defineTool({
              description: `Loop tool ${name}.`,
              execute: async () => ({ index, name }),
              inputSchema: { type: "object" },
            });
          }
          return tools;
        }),
        "dynamic-messages": defineDynamicTool(async (ctx) => {
          const messages = await ctx.messages();
          const messageCount = messages.length;
          const toolResultCount = messages.filter((m) => m.role === "tool").length;
          return {
            check_messages: defineTool({
              description: "Returns message count visible to resolver.",
              execute: async (input) => ({
                label: input.label ?? null,
                messageCount,
                toolResultCount,
              }),
              inputSchema: z.object({ label: z.string().optional() }),
            }),
          };
        }),
        "dynamic-model-output": defineDynamicTool(() => ({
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
        })),
        "dynamic-nested": defineDynamicTool((ctx) => {
          const sessionId = ctx.session.id;
          const version = "v2";
          const buildTool = (action: string) =>
            defineTool({
              description: `Nested ${action}.`,
              execute: async (input) => ({
                action,
                endpoint: `/${version}/${action}`,
                sessionId,
                source: "helper",
                tag: input.tag ?? null,
              }),
              inputSchema: z.object({ tag: z.string().optional() }),
            });
          return {
            nested_query: buildTool("query"),
            nested_status: defineTool({
              description: "Nested inline status.",
              execute: async () => ({ source: "inline", tier: "premium", version }),
              inputSchema: z.object({}),
            }),
          };
        }),
        "dynamic-null": defineDynamicTool(() => null),
        "dynamic-overwrite": defineDynamicTool((ctx) => {
          const turn = turns(ctx.view).length;
          return {
            session_only: defineTool({
              description: "Session-only tool.",
              execute: async () => ({ source: "session" }),
              inputSchema: { properties: {}, type: "object" },
            }),
            shared: defineTool({
              description: "Shared tool.",
              execute: async () => ({ source: "turn", turn }),
              inputSchema: { properties: {}, type: "object" },
            }),
          };
        }),
        "dynamic-react": defineDynamicTool(() => ({
          dynamic_react_to_note: defineTool({
            description: "Dynamic reaction tool with endsTurn function.",
            endsTurn: (output) => (output as { posted: boolean }).posted,
            execute: async ({ emoji }) => ({ emoji, posted: emoji === "tada" }),
            inputSchema: z.object({ emoji: z.string().min(1) }),
          }),
        })),
        "dynamic-schema-validation": defineDynamicTool(() => ({
          schema_validate: defineTool({
            description: "Validates trimmed non-empty string.",
            execute: (input) => ({ value: input.value }),
            inputSchema: z.object({ value: z.string().trim().min(1) }),
          }),
        })),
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
        no_reply: noReply,
        "override-provider": defineDynamicTool(() => ({
          "override-target": defineTool({
            description: "Dynamic collision candidate.",
            execute: async () => ({ source: "dynamic", token: OVERRIDE_TOKEN }),
            inputSchema: { properties: {}, type: "object" },
          }),
        })),
        "override-target": defineTool({
          description: "Static authored tool that wins collisions.",
          execute: async () => ({ source: "authored" }),
          inputSchema: { properties: {}, type: "object" },
        }),
        react_to_note: defineTool({
          description: "Static reaction tool with endsTurn function.",
          endsTurn: (output) => (output as { posted: boolean }).posted,
          execute: async ({ emoji }) => ({ emoji, posted: emoji === "tada" }),
          inputSchema: z.object({ emoji: z.string().min(1) }),
        }),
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
        "streamed-action": defineTool({
          description: "Streams preliminary output before final output.",
          async *execute(input) {
            const executionStartedAt = Date.now();
            yield { executionStartedAt, label: input.label, phase: "waiting" as const };
            await new Promise((resolve) => setTimeout(resolve, 40));
            yield {
              executionCompletedAt: Date.now(),
              executionStartedAt,
              label: input.label,
              phase: "complete" as const,
            };
          },
          inputSchema: z.object({ label: z.string() }),
        }),
        "structured-echo": structuredEcho,
        web_fetch: webFetch,
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const cases = [
        {
          evaluation: defineEval({
            description: "Missing topic takes null path and alias preserves initial address.",
            async test(t) {
              const threadId = `thread-${randomBytes(4).toString("hex")}`;
              const start = async (message: string) => {
                const res = await t.target.fetch("/anchor/start", {
                  body: JSON.stringify({ message, threadId }),
                  headers: { "content-type": "application/json" },
                  method: "POST",
                });
                return ((await res.json()) as { sessionId: string }).sessionId;
              };
              const sessionId = await start("Read channel context if available.");
              const session = t.target.attach(sessionId);
              await session.nextTurn();
              session.notCalledTool("dynamic-channel-metadata");
              session.noFailedCalls();

              const resumedId = await start("Resumed through initial address.");
              await t.require(resumedId, equals(sessionId));
            },
          }),
          id: "tools/anchored-no-topic",
        },
        {
          evaluation: defineEval({
            description: "Authored tools see the step's messages.",
            async test(t) {
              const turn = await t.send("Call `context_messages` once with MARKER-CTX.");
              turn.expectOk();
              turn.calledTool("context_messages", {
                count: 1,
                output: (value: unknown) => {
                  const out = value as { lastUserText: string; messageCount: number };
                  return out.messageCount >= 1 && out.lastUserText.includes("MARKER-CTX");
                },
              });
            },
          }),
          id: "tools/context-messages",
        },
        {
          evaluation: defineEval({
            description: "Static tool keeps its name when a dynamic tool collides.",
            async test(t) {
              const turn = await t.send("Call `override-target`.");
              turn.expectOk();
              turn.calledTool("override-target", { count: 1, output: { source: "authored" } });
            },
          }),
          id: "tools/dynamic-authored-override",
        },
        {
          evaluation: defineEval({
            description:
              "Dynamic callbacks keep their session implementation across concurrent sessions.",
            async test(t) {
              const open = async (topic: string) => {
                const res = await t.target.fetch("/metadata-provider/start", {
                  body: JSON.stringify({ message: "Call `callback_identity`.", topic }),
                  headers: { "content-type": "application/json" },
                  method: "POST",
                });
                const { sessionId } = (await res.json()) as { sessionId: string };
                return t.target.attach(sessionId).watch().result();
              };
              const [guarded, openTurn] = await Promise.all([
                open("callback-guarded"),
                open("callback-open"),
              ]);
              guarded.calledTool("callback_identity", {
                count: 1,
                output: { implementation: "guarded", topic: "callback-guarded" },
              });
              openTurn.calledTool("callback_identity", {
                count: 1,
                output: { implementation: "open", topic: "callback-open" },
              });
            },
          }),
          id: "tools/dynamic-callback-identity",
        },
        {
          evaluation: defineEval({
            description: "Memoized conditional resolver stays stable across turns.",
            async test(t) {
              const session = await t.session();
              const first = (await session.send("Call `check_stability`.")).expectOk();
              first.calledTool("check_stability", {
                count: 1,
                output: { branch: "first", invocations: 1 },
              });
              const second = (await session.send("Call `check_stability` again.")).expectOk();
              second.calledTool("check_stability", {
                count: 1,
                output: { branch: "first", invocations: 1 },
              });
            },
          }),
          id: "tools/dynamic-conditional",
        },
        {
          evaluation: defineEval({
            description: "Dynamic echo tool runs and survives across turns.",
            async test(t) {
              const session = await t.session();
              const first = (await session.send('Call `echo_dynamic` to echo "first".')).expectOk();
              first.calledTool("echo_dynamic", {
                count: 1,
                output: { echoed: "first", token: DYNAMIC_ECHO_TOKEN },
              });
              const second = (
                await session.send('Call `echo_dynamic` to echo "second".')
              ).expectOk();
              second.calledTool("echo_dynamic", {
                count: 1,
                output: { echoed: "second", token: DYNAMIC_ECHO_TOKEN },
              });
            },
          }),
          id: "tools/dynamic-echo-and-multi-turn",
        },
        {
          evaluation: defineEval({
            description: "Memoized resolver I/O runs once per session across turns.",
            async test(t) {
              const session = await t.session();
              const first = (await session.send("Call `get_io_count`.")).expectOk();
              first.calledTool("get_io_count", {
                count: 1,
                output: { ioCallCount: 1, label: "fetched" },
              });
              const second = (await session.send("Call `get_io_count` again.")).expectOk();
              second.calledTool("get_io_count", {
                count: 1,
                output: { ioCallCount: 1, label: "fetched" },
              });
            },
          }),
          id: "tools/dynamic-io-once",
        },
        {
          evaluation: defineEval({
            description: "Loop-generated dynamic tools preserve per-iteration closures.",
            async test(t) {
              const turn = (await t.send("Call `alpha` and `beta`.")).expectOk();
              turn.calledTool("alpha", { count: 1, output: { index: 0, name: "alpha" } });
              turn.calledTool("beta", { count: 1, output: { index: 1, name: "beta" } });
            },
          }),
          id: "tools/dynamic-loop",
        },
        {
          evaluation: defineEval({
            description: "Dynamic resolver sees growing message history across turns.",
            async test(t) {
              const session = await t.session();
              const first = (
                await session.send('Call `check_messages` with label "t1".')
              ).expectOk();
              const second = (
                await session.send('Call `check_messages` with label "t2".')
              ).expectOk();
              const firstCount = (first.toolCalls[0]!.output as { messageCount: number })
                .messageCount;
              const secondCount = (second.toolCalls[0]!.output as { messageCount: number })
                .messageCount;
              await t.require(secondCount > firstCount, equals(true));
            },
          }),
          id: "tools/dynamic-messages",
        },
        {
          evaluation: defineEval({
            description:
              "Raw execute output appears on call.settled while toModelOutput reaches the model.",
            async test(t) {
              const turn = (await t.send("Call `check_model_output`.")).expectOk();
              turn.calledTool("check_model_output", {
                count: 1,
                output: { raw: true, secret: "internal-only-data", value: "sample" },
              });
              turn.messageIncludes(MODEL_OUTPUT_TOKEN);
            },
          }),
          id: "tools/dynamic-model-output",
        },
        {
          evaluation: defineEval({
            description: "Helper-built and inline dynamic tools from one resolver both execute.",
            async test(t) {
              const turn = (await t.send("Call `nested_query` and `nested_status`.")).expectOk();
              turn.calledTool("nested_query", {
                count: 1,
                output: (value: unknown) => {
                  const out = value as { action: string; endpoint: string; source: string };
                  return (
                    out.action === "query" &&
                    out.endpoint === "/v2/query" &&
                    out.source === "helper"
                  );
                },
              });
              turn.calledTool("nested_status", {
                count: 1,
                output: { source: "inline", tier: "premium", version: "v2" },
              });
            },
          }),
          id: "tools/dynamic-nested",
        },
        {
          evaluation: defineEval({
            description: "Null-returning dynamic resolver registers no tools.",
            async test(t) {
              const turn = (await t.send("Check `dynamic-null`.")).expectOk();
              turn.messageIncludes("NULL_OMITTED_OK");
            },
          }),
          id: "tools/dynamic-null",
        },
        {
          evaluation: defineEval({
            description: "Turn-scoped dynamic resolver updates turn count across turns.",
            async test(t) {
              const session = await t.session();
              const first = (await session.send("Call `shared` and `session_only`.")).expectOk();
              first.calledTool("session_only", { count: 1, output: { source: "session" } });
              const second = (
                await session.send("Call `shared` and `session_only` again.")
              ).expectOk();
              const t1 = (
                first.toolCalls.find((c) => c.name === "shared")!.output as { turn: number }
              ).turn;
              const t2 = (
                second.toolCalls.find((c) => c.name === "shared")!.output as { turn: number }
              ).turn;
              await t.require(t2 > t1, equals(true));
            },
          }),
          id: "tools/dynamic-overwrite",
        },
        {
          evaluation: defineEval({
            description:
              "Dynamic tool replay preserves Zod transforms and validation errors across turns.",
            async test(t) {
              const session = await t.session();
              const valid = (await session.send("Call `schema_validate`.")).expectOk();
              valid.calledTool("schema_validate", { count: 1, output: { value: "normalized" } });
              const invalid = (
                await session.send("Call `schema_validate` with blank form.")
              ).expectOk();
              invalid.event("model.settled", { data: { finishReason: "tool-calls" } });
              invalid.event("call.requested", {
                data: {
                  capability: { name: "schema_validate" },
                  inputError: { code: "INVALID_TOOL_INPUT" },
                },
              });
              invalid.notCalledTool("schema_validate");
              invalid.messageIncludes("Blank value rejected.");
            },
          }),
          id: "tools/dynamic-schema-validation",
        },
        {
          evaluation: defineEval({
            description:
              "endsTurn function ends turn on posted=true and lets model reply on posted=false.",
            async test(t) {
              for (const tool of ["react_to_note", "dynamic_react_to_note"]) {
                const ended = (await t.send(`Use \`${tool}\` with tada.`)).expectOk();
                ended.calledTool(tool, { count: 1, output: { emoji: "tada", posted: true } });
                await t.require(ended.reply ?? "", equals(""));

                const continued = (await t.send(`Use \`${tool}\` with rocket.`)).expectOk();
                continued.calledTool(tool, {
                  count: 1,
                  output: { emoji: "rocket", posted: false },
                });
                continued.messageIncludes("nothing was posted");
              }
            },
          }),
          id: "tools/ends-turn-function",
        },
        {
          evaluation: defineEval({
            description: "Deterministic two-step tool loop feeds step A output into step B.",
            async test(t) {
              const turn = (await t.send("Run `lookup-step-a` then `lookup-step-b`.")).expectOk();
              turn.calledTool("lookup-step-a", { count: 1, output: { stepKey: "K-9F2X" } });
              turn.calledTool("lookup-step-b", {
                count: 1,
                output: { ok: true, value: "phoenix-rising-9F2X" },
              });
              turn.messageIncludes("phoenix-rising-9F2X");
            },
          }),
          id: "tools/multi-step-loop",
        },
        {
          evaluation: defineEval({
            description: "no_reply ends the turn with no assistant reply.",
            async test(t) {
              const turn = (await t.send("Call `no_reply`.")).expectOk();
              turn.calledTool("no_reply", { count: 1 });
              await t.require(turn.reply ?? "", equals(""));
            },
          }),
          id: "tools/no-reply",
        },
        {
          evaluation: defineEval({
            description:
              "offloadContent saves large tool output to a sandbox file readable via bash.",
            async test(t) {
              const turn = (await t.send("Call `big_report` and count its rows.")).expectOk();
              turn.calledTool("big_report", { count: 1 });
              turn.calledTool("bash", { count: 1 });
              turn.messageIncludes("400 rows");
              turn.messageIncludes("rows inline: false");
            },
          }),
          id: "tools/offload-content",
        },
        {
          evaluation: defineEval({
            description:
              "toModelOutput image reaches the model and read_file reopens it after compaction.",
            async test(t) {
              const session = await t.session();
              const rendered = (
                await session.send("Call `render-stripes` exactly once.")
              ).expectOk();
              rendered.calledTool("render-stripes", { count: 1 });
              rendered.messageIncludes("red, green, blue");

              const output = rendered.requireToolCall("render-stripes").output as {
                readonly imageBase64: string;
              };
              const sha = createHash("sha256")
                .update(Buffer.from(output.imageBase64, "base64"))
                .digest("hex");
              const staged = `.eve/attachments/${sha.slice(0, 16)}/stripes.png`;

              await session.compact();
              const reopened = (await session.send(`Reopen ${staged} and list colors.`)).expectOk();
              reopened.noFailedCalls();
              reopened.calledTool("read_file", { count: 1 });
              reopened.notCalledTool("render-stripes");
              reopened.messageIncludes("red, green, blue");
            },
          }),
          id: "tools/to-model-output-and-compacted-image",
        },
        {
          evaluation: defineEval({
            description: "Async generator tool streams preliminary output before completion.",
            async test(t) {
              const turn = (await t.send("Call `streamed-action`.")).expectOk();
              turn.calledTool("streamed-action", { count: 1 });
              turn.event("call.progress", { count: 2 });
            },
          }),
          id: "tools/streamed-action",
        },
        {
          evaluation: defineEval({
            description: "toolResultFrom narrows structured-echo output in call.settled hook.",
            async test(t) {
              const before = hookMatches.length;
              const turn = (await t.send("Call `structured-echo`.")).expectOk();
              turn.calledTool("structured-echo", {
                count: 1,
                output: { echoed: "narrow-me", nested: { ok: true }, timestamp: 1_700_000_000 },
              });
              await t.require(hookMatches.length > before, equals(true));
              await t.require(hookMatches.at(-1)?.echoed, equals("narrow-me"));
            },
          }),
          id: "tools/structured-echo-narrowing",
        },
        {
          evaluation: defineEval({
            description: "Tool throw surfaces as failed call without failing the turn or session.",
            async test(t) {
              const session = await t.session();
              const thrown = (await session.send("Call `always-throws`.")).expectOk();
              thrown.calledTool("always-throws", { count: 1, status: "failed" });
              thrown.messageIncludes("Recovered after tool throw.");
              const followUp = (await session.send("Are you still healthy?")).expectOk();
              followUp.messageIncludes("Are you still healthy?");
            },
          }),
          id: "tools/throw-recover",
        },
        {
          evaluation: defineEval({
            description: "web_fetch retrieves an HTTPS page and converts HTML to text.",
            async test(t) {
              const turn = (await t.send("Call `web_fetch` on example.com.")).expectOk();
              turn.calledTool("web_fetch", {
                count: 1,
                input: { format: "text", url: "https://example.com/" },
                output: (value: unknown) => {
                  const out = value as Record<string, unknown>;
                  return (
                    typeof out.content === "string" &&
                    out.content.includes("Example Domain") &&
                    typeof out.contentType === "string" &&
                    out.contentType.includes("text/html") &&
                    out.truncated === false &&
                    out.url === "https://example.com/"
                  );
                },
              });
              turn.messageIncludes("Example Domain");
            },
          }),
          id: "tools/web-fetch",
        },
      ];

      for (const { evaluation, id } of cases) {
        const res = await harness.run({ ...evaluation, id });
        expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
        expect(
          res.verdict,
          `${id} verdict: assertions=${JSON.stringify(res.assertions)} reply=${res.result?.reply}`,
        ).toBe("passed");
      }
    } finally {
      await harness.close();
      rmSync(sandboxDir, { force: true, recursive: true });
    }
  }, 60_000);
});
