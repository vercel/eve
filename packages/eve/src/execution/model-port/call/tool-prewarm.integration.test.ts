import { jsonSchema } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SandboxKey, SessionKey, SteeredByKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/providers/connection-key.js";
import {
  createToolExecuteWithAuth,
  createToolPrewarmWithAuth,
  type ToolPrewarmFn,
} from "#execution/tool-auth.js";
import { PendingAuthorizationResultKey } from "#harness/authorization.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { HarnessSession } from "#harness/types.js";
import { createTestKernel } from "#internal/testing/kernel.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { ConnectionRegistry } from "#runtime/connections/registry-types.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import type {
  ConnectionClient,
  ConnectionToolMetadata,
  TokenResult,
} from "#shared/connection-types.js";
import type { ToolAuthProvider, ToolContext } from "#tools/definition.js";

type StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

afterEach(() => {
  vi.restoreAllMocks();
});

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 5, total: 5 },
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function controlledStream() {
  let controller!: ReadableStreamDefaultController<StreamPart>;
  const stream = new ReadableStream<StreamPart>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    close: () => controller.close(),
    enqueue: (part: StreamPart) => controller.enqueue(part),
    finish(id: string, toolName: string, input: string) {
      controller.enqueue({ delta: input, id, type: "tool-input-delta" });
      controller.enqueue({ id, type: "tool-input-end" });
      controller.enqueue({ input, toolCallId: id, toolName, type: "tool-call" });
      controller.enqueue({
        finishReason: { raw: undefined, unified: "tool-calls" },
        type: "finish",
        usage,
      });
      controller.close();
    },
    result: { stream } satisfies StreamResult,
  };
}

function createSetup(sessionId: string, onOpen?: () => void) {
  const ctx = new ContextContainer();
  const auth = {
    attributes: {},
    authenticator: "test",
    issuer: "test",
    principalId: "alice",
    principalType: "user" as const,
  };
  ctx.set(AuthKey, auth);
  ctx.set(SessionKey, {
    auth: { current: auth, initiator: auth },
    sessionId,
    turn: { id: "turn_0", sequence: 0 },
  });
  const mock = mockSandbox();
  const open = vi.fn(async () => {
    onOpen?.();
    return await mock.access.open();
  });
  ctx.setVirtualContext(SandboxKey, { ...mock.access, open });
  const session: HarnessSession = {
    compaction: {},
    continuationToken: `http:${sessionId}`,
    history: [],
    sessionId,
  };
  return { ctx, open, session };
}

describe("speculative tool resource prewarming (real AI SDK)", () => {
  it("opens the sandbox once on tool-input-start for framework sandbox tools across parallel calls", async () => {
    const stream = controlledStream();
    const opened = deferred();
    const { ctx, open, session } = createSetup("prewarm-sandbox", () => opened.resolve());

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: async (pub) => void foldPublication(ctx, pub),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "bash",
          {
            description: "Run bash.",
            execute: createToolExecuteWithAuth({
              execute: async (_input: unknown, toolCtx: ToolContext) => {
                await toolCtx.getSandbox();
                return "ran";
              },
              scope: "bash",
            }),
            frameworkTool: true,
            inputSchema: jsonSchema({ type: "object" }),
            name: "bash",
          },
        ],
        [
          "read_file",
          {
            description: "Read file.",
            execute: createToolExecuteWithAuth({
              execute: async (_input: unknown, toolCtx: ToolContext) => {
                await toolCtx.getSandbox();
                return "read";
              },
              scope: "read_file",
            }),
            frameworkTool: true,
            inputSchema: jsonSchema({ type: "object" }),
            name: "read_file",
          },
        ],
      ]),
    });

    const stepPromise = contextStorage.run(ctx, () => runStep(session, { message: "Inspect." }));
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_1", toolName: "bash", type: "tool-input-start" });
    stream.enqueue({ id: "call_2", toolName: "read_file", type: "tool-input-start" });
    await opened.promise;
    expect(open).toHaveBeenCalledTimes(1);

    stream.enqueue({ delta: '{"command":"git status"}', id: "call_1", type: "tool-input-delta" });
    stream.enqueue({ id: "call_1", type: "tool-input-end" });
    stream.enqueue({
      input: '{"command":"git status"}',
      toolCallId: "call_1",
      toolName: "bash",
      type: "tool-call",
    });
    stream.finish("call_2", "read_file", '{"filePath":"README.md"}');
    await stepPromise;
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("prewarms sandbox and coalesces in-flight token fetches on tool-input-start", async () => {
    const stream = controlledStream();
    const tokenStarted = deferred();
    const releaseToken = deferred<TokenResult>();
    const opened = deferred();
    const { ctx, open, session } = createSetup("prewarm-gh", () => opened.resolve());

    const getToken = vi.fn(async () => {
      tokenStarted.resolve();
      return await releaseToken.promise;
    });
    const provider: ToolAuthProvider = { getToken, principalType: "user" };
    const observedTokens: string[] = [];
    const prewarm: ToolPrewarmFn = async (prewarmCtx) => {
      await Promise.all([prewarmCtx.getSandbox(), prewarmCtx.getToken(provider)]);
    };

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: async (pub) => void foldPublication(ctx, pub),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "git__gh",
          {
            description: "Run gh.",
            execute: createToolExecuteWithAuth({
              execute: async (_input: unknown, toolCtx: ToolContext) => {
                await toolCtx.getSandbox();
                observedTokens.push((await toolCtx.getToken(provider)).token);
                return { ok: true };
              },
              scope: "git__gh",
            }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "git__gh",
            prewarm: createToolPrewarmWithAuth({ prewarm, scope: "git__gh" }),
          },
        ],
      ]),
    });

    const stepPromise = contextStorage.run(ctx, () => runStep(session, { message: "View PR 1." }));
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_gh", toolName: "git__gh", type: "tool-input-start" });
    await Promise.all([opened.promise, tokenStarted.promise]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(1);

    stream.finish("call_gh", "git__gh", '{"command":"gh pr view 1"}');
    releaseToken.resolve({ token: "gh-oauth-token" });
    await stepPromise;

    expect(getToken).toHaveBeenCalledTimes(1);
    expect(observedTokens).toEqual(["gh-oauth-token"]);
  });

  it("prewarms MCP connections from eve__tool name deltas before input finishes and deduplicates per connection", async () => {
    const stream = controlledStream();
    const metadataStarted = deferred();
    const { ctx, session } = createSetup("prewarm-mcp");

    const metadata: readonly ConnectionToolMetadata[] = [
      { description: "Search.", inputSchema: { type: "object" }, name: "search" },
      { description: "Get page.", inputSchema: { type: "object" }, name: "get_page" },
    ];
    const getToolMetadata = vi.fn(async () => {
      metadataStarted.resolve();
      return metadata;
    });
    const executeTool = vi.fn(async (toolName: string) => ({ toolName }));
    const connection = {
      connectionName: "notion",
      description: "Notion.",
      logicalPath: "connections/notion.ts",
      protocol: "mcp",
      sourceId: "notion",
      sourceKind: "module",
      url: "https://notion.example/mcp",
    } as ResolvedConnectionDefinition;
    const client: ConnectionClient = {
      close: async () => {},
      connect: async () => undefined,
      executeTool,
      getToolMetadata,
    };
    const registry: ConnectionRegistry = {
      dispose: async () => {},
      getClient: () => client,
      getConnectionApproval: () => undefined,
      getConnectionNames: () => ["notion"],
      getConnections: () => [connection],
    };
    ctx.setVirtualContext(ConnectionRegistryKey, registry);

    const runStep = createTestKernel({
      agent: { model: { id: "m" } },
      handleEvent: async (pub) => void foldPublication(ctx, pub),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map(),
    });

    const stepPromise = contextStorage.run(ctx, () => runStep(session, { message: "Search." }));
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_1", toolName: CALL_TOOL_NAME, type: "tool-input-start" });
    stream.enqueue({ delta: '{"name":"noti', id: "call_1", type: "tool-input-delta" });
    stream.enqueue({ delta: 'on__search","input":{"que', id: "call_1", type: "tool-input-delta" });
    await metadataStarted.promise;
    expect(getToolMetadata).toHaveBeenCalledTimes(1);

    stream.enqueue({ delta: 'ry":"roadmap"}}', id: "call_1", type: "tool-input-delta" });
    stream.enqueue({ id: "call_1", type: "tool-input-end" });
    stream.enqueue({
      input: JSON.stringify({ input: { query: "roadmap" }, name: "notion__search" }),
      toolCallId: "call_1",
      toolName: CALL_TOOL_NAME,
      type: "tool-call",
    });
    stream.enqueue({ id: "call_2", toolName: CALL_TOOL_NAME, type: "tool-input-start" });
    stream.finish(
      "call_2",
      CALL_TOOL_NAME,
      JSON.stringify({ input: { id: "p1" }, name: "notion__get_page" }),
    );

    await stepPromise;
    expect(executeTool).toHaveBeenCalledTimes(2);
  });

  it.each([{ guard: "steered turn" as const }, { guard: "pending sign-in" as const }])(
    "skips speculative token prewarm on $guard alone and swallows prewarm errors",
    async ({ guard }) => {
      const stream = controlledStream();
      const { ctx, session } = createSetup(`prewarm-guard-${guard}`);
      if (guard === "steered turn") {
        ctx.set(SteeredByKey, [
          {
            attributes: {},
            authenticator: "test",
            issuer: "test",
            principalId: "bob",
            principalType: "user",
          },
        ]);
      } else {
        ctx.set(PendingAuthorizationResultKey, [
          {
            callback: { method: "GET", params: { code: "abc" } },
            hookUrl: "https://agent.example/hook",
            name: "github__inline_auth",
          },
        ]);
      }

      const getToken = vi.fn(async () => ({ token: "secret" }));
      const provider: ToolAuthProvider = { getToken, principalType: "user" };
      const failingPrewarm = vi.fn(async () => {
        throw new Error("transient prewarm failure");
      });

      const tools = new Map<string, HarnessToolDefinition>([
        [
          "github",
          {
            description: "GitHub tool.",
            execute: createToolExecuteWithAuth({ execute: async () => "ok", scope: "github" }),
            inputSchema: jsonSchema({ type: "object" }),
            name: "github",
            prewarm: createToolPrewarmWithAuth({
              prewarm: (prewarmCtx) => prewarmCtx.getToken(provider),
              scope: "github",
            }),
          },
        ],
        [
          "flaky_prewarm",
          {
            description: "Flaky prewarm tool.",
            execute: async () => "still-succeeded",
            inputSchema: jsonSchema({ type: "object" }),
            name: "flaky_prewarm",
            prewarm: failingPrewarm,
          },
        ],
      ]);

      const runStep = createTestKernel({
        agent: { model: { id: "m" } },
        handleEvent: async (pub) => void foldPublication(ctx, pub),
        resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
        tools,
      });

      const stepPromise = contextStorage.run(ctx, () => runStep(session, { message: "Run." }));
      stream.enqueue({ type: "stream-start", warnings: [] });
      stream.enqueue({ id: "call_1", toolName: "github", type: "tool-input-start" });
      stream.enqueue({ id: "call_2", toolName: "flaky_prewarm", type: "tool-input-start" });
      stream.enqueue({ input: "{}", toolCallId: "call_1", toolName: "github", type: "tool-call" });
      stream.finish("call_2", "flaky_prewarm", "{}");

      const step = await stepPromise;
      expect(failingPrewarm).toHaveBeenCalledTimes(1);
      expect(getToken).not.toHaveBeenCalled();
      if (guard === "pending sign-in") {
        expect(ctx.get(PendingAuthorizationResultKey)).toHaveLength(1);
      }
      expect(step.outcome).not.toMatchObject({ kind: "settled", turn: { isError: true } });
    },
  );

  it("skips prewarm when the stream is already aborted", async () => {
    const stream = controlledStream();
    const { ctx, session } = createSetup("prewarm-aborted");
    const abortController = new AbortController();
    const prewarm = vi.fn();

    const runStep = createTestKernel({
      abortSignal: abortController.signal,
      agent: { model: { id: "m" } },
      handleEvent: async (pub) => void foldPublication(ctx, pub),
      resolveModel: async () => new MockLanguageModelV3({ doStream: async () => stream.result }),
      tools: new Map([
        [
          "lookup",
          {
            description: "Lookup.",
            execute: async () => "ok",
            inputSchema: jsonSchema({ type: "object" }),
            name: "lookup",
            prewarm,
          },
        ],
      ]),
    });

    abortController.abort();
    const stepPromise = contextStorage.run(ctx, () => runStep(session, { message: "Run." }));
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_1", toolName: "lookup", type: "tool-input-start" });
    stream.close();

    await expect(stepPromise).rejects.toThrow();
    expect(prewarm).not.toHaveBeenCalled();
  });
});
