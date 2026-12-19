// @linux-only: in-process channel-metadata, dynamic-tool compiler resolver, and web_fetch evals
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { defineChannel, isChannel, POST } from "#channels/index.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest } from "#evals/mock-model.js";
import { turns } from "#public/events/index.js";
import { webFetch } from "#public/tools/web-fetch.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTool, type DynamicToolEntry } from "#tools/dynamic.js";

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

const DYNAMIC_ECHO_TOKEN = "dynamic-echo-ok-X7R2";
const OVERRIDE_TOKEN = "dynamic-override-ok-K2P7";

function hasToolResultAfterLastUser(request: MockModelRequest): boolean {
  const roles = request.messages.map((message) => message.role);
  return roles.lastIndexOf("tool") > roles.lastIndexOf("user");
}

describe("channel-metadata, dynamic-tool resolver, and web_fetch evals (in-process over createAgent)", () => {
  it("covers channel routing, dynamic resolver memoization/collision/loop/messages, and web_fetch", async () => {
    const conditionalInvocations = new Map<string, number>();
    const ioCallCount = new Map<string, number>();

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

    const model = mockModel({
      modelId: "agent-tools-in-process",
      respond(request) {
        const message = request.lastUserMessage ?? "";
        if (message.includes("`override-target`")) {
          if (!hasToolResultAfterLastUser(request)) {
            return { toolCalls: [{ input: {}, name: "override-target" }] };
          }
          return JSON.stringify(request.toolResults.at(-1)?.output);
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
          return request.tools.some((t) => t.name === "dynamic-null")
            ? "UNEXPECTED_NULL_TOOL"
            : "NULL_OMITTED_OK";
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
      instructions: "Execute requested tools faithfully.",
      model,
      modelContextWindowTokens: 128_000,
      name: "agent-tools-in-process",
      sandbox: JustBashSandbox.environment(),
      tools: {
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
          return {
            check_messages: defineTool({
              description: "Returns message count visible to resolver.",
              execute: async (input) => ({
                label: input.label ?? null,
                messageCount,
              }),
              inputSchema: z.object({ label: z.string().optional() }),
            }),
          };
        }),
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
              await t.require(await start("Resumed through initial address."), equals(sessionId));
            },
          }),
          id: "tools/anchored-no-topic",
        },
        {
          evaluation: defineEval({
            description: "Static tool keeps its name when a dynamic tool collides.",
            async test(t) {
              const turn = (await t.send("Call `override-target`.")).expectOk();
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
            description:
              "Dynamic resolvers preserve memoization, loop closures, nested helpers, growing messages, null omission, and turn overwrite.",
            async test(t) {
              const session = await t.session();
              const ow1 = (await session.send("Call `shared` and `session_only`.")).expectOk();
              ow1.calledTool("session_only", { count: 1, output: { source: "session" } });
              const ow2 = (
                await session.send("Call `shared` and `session_only` again.")
              ).expectOk();
              const t1 = (
                ow1.toolCalls.find((c) => c.name === "shared")!.output as { turn: number }
              ).turn;
              const t2 = (
                ow2.toolCalls.find((c) => c.name === "shared")!.output as { turn: number }
              ).turn;
              await t.require(t2 > t1, equals(true));

              const stab1 = (await session.send("Call `check_stability`.")).expectOk();
              stab1.calledTool("check_stability", {
                count: 1,
                output: { branch: "first", invocations: 1 },
              });
              const stab2 = (await session.send("Call `check_stability` again.")).expectOk();
              stab2.calledTool("check_stability", {
                count: 1,
                output: { branch: "first", invocations: 1 },
              });

              const io1 = (await session.send("Call `get_io_count`.")).expectOk();
              io1.calledTool("get_io_count", {
                count: 1,
                output: { ioCallCount: 1, label: "fetched" },
              });
              const io2 = (await session.send("Call `get_io_count` again.")).expectOk();
              io2.calledTool("get_io_count", {
                count: 1,
                output: { ioCallCount: 1, label: "fetched" },
              });

              const echo = (await session.send('Call `echo_dynamic` to echo "first".')).expectOk();
              echo.calledTool("echo_dynamic", {
                count: 1,
                output: { echoed: "first", token: DYNAMIC_ECHO_TOKEN },
              });

              const loop = (await session.send("Call `alpha` and `beta`.")).expectOk();
              loop.calledTool("alpha", { count: 1, output: { index: 0, name: "alpha" } });
              loop.calledTool("beta", { count: 1, output: { index: 1, name: "beta" } });

              const nested = (
                await session.send("Call `nested_query` and `nested_status`.")
              ).expectOk();
              nested.calledTool("nested_status", {
                count: 1,
                output: { source: "inline", tier: "premium", version: "v2" },
              });

              const omitted = (await session.send("Check `dynamic-null`.")).expectOk();
              omitted.messageIncludes("NULL_OMITTED_OK");

              const msg1 = (
                await session.send('Call `check_messages` with label "t1".')
              ).expectOk();
              const msg2 = (
                await session.send('Call `check_messages` with label "t2".')
              ).expectOk();
              const c1 = (msg1.toolCalls[0]!.output as { messageCount: number }).messageCount;
              const c2 = (msg2.toolCalls[0]!.output as { messageCount: number }).messageCount;
              await t.require(c2 > c1, equals(true));
            },
          }),
          id: "tools/dynamic-resolvers-suite",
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
        expect(res.verdict, `${id} verdict: assertions=${JSON.stringify(res.assertions)}`).toBe(
          "passed",
        );
      }
    } finally {
      await harness.close();
    }
  }, 60_000);
});
