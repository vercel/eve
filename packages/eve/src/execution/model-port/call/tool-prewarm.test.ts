import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import {
  AuthKey,
  ConnectionRegistryKey,
  SandboxKey,
  SessionKey,
  SteeredByKey,
} from "#context/keys.js";
import {
  createToolExecuteWithAuth,
  createToolPrewarmWithAuth,
  type ToolPrewarmFn,
} from "#execution/tool-auth.js";
import { PendingAuthorizationResultKey } from "#harness/authorization.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { foldPublication } from "#harness/session-machine/current.js";
import type { HarnessSession, HarnessToolMap } from "#harness/types.js";
import { CALL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type {
  ConnectionClient,
  ConnectionToolMetadata,
  TokenResult,
} from "#shared/connection-types.js";
import { ALICE, BOB, gate } from "#testing/core-session.js";
import { catalogFloorLayerFor } from "#execution/catalog/floor-layer.js";
import { connectionsLayer } from "#compiler/stack/connections.js";
import { createRuntimeDirectoryHarness } from "#compiler/stack/default-runtime-harness.js";
import { stackOf } from "#definitions/harness/stack.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import type { EdgeStreamResult } from "#testing/scripted-model.js";
import type { ToolAuthProvider, ToolContext } from "#tools/definition.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const usage = {
  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
  outputTokens: { reasoning: 0, text: 5, total: 5 },
};

function controlledStream() {
  let controller!: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    close: () => controller.close(),
    enqueue: (part: LanguageModelV4StreamPart) => controller.enqueue(part),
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
    result: { stream } satisfies EdgeStreamResult,
  };
}

function createSetup(sessionId: string, onOpen?: () => void) {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, ALICE);
  ctx.set(SessionKey, {
    auth: { current: ALICE, initiator: ALICE },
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
  const startStep = (
    stream: ReturnType<typeof controlledStream>,
    tools: HarnessToolMap,
    message: string,
    abortSignal?: AbortSignal,
  ) =>
    contextStorage.run(ctx, () =>
      createBareStepRunner({
        ...(abortSignal !== undefined && { abortSignal }),
        agent: { model: { id: "m" } },
        extraLayers: [
          ...stackOf([{ harness: createRuntimeDirectoryHarness(), label: "eve.directory" }]).layers,
          catalogFloorLayerFor(),
          connectionsLayer,
        ],
        handleEvent: async (pub) => void foldPublication(ctx, pub),
        resolveModel: async () => new MockLanguageModelV4({ doStream: async () => stream.result }),
        tools,
      })(session, { message }),
    );
  return { ctx, open, startStep };
}

const toolDef = (
  name: string,
  execute: HarnessToolDefinition["execute"],
  extra?: Partial<Omit<HarnessToolDefinition, "execute" | "name">>,
): [string, HarnessToolDefinition] => [
  name,
  { description: name, execute, inputSchema: jsonSchema({ type: "object" }), name, ...extra },
];

describe("speculative tool resource prewarming (real AI SDK)", () => {
  it("opens the sandbox once on tool-input-start for framework sandbox tools across parallel calls", async () => {
    const stream = controlledStream();
    const opened = gate();
    const { open, startStep } = createSetup("prewarm-sandbox", () => opened.open());
    const sandboxTool = (name: string, result: string) =>
      toolDef(
        name,
        createToolExecuteWithAuth({
          execute: async (_input: unknown, toolCtx: ToolContext) => {
            await toolCtx.getSandbox();
            return result;
          },
          scope: name,
        }),
        { frameworkTool: true },
      );

    const stepPromise = startStep(
      stream,
      new Map([sandboxTool("bash", "ran"), sandboxTool("read_file", "read")]),
      "Inspect.",
    );
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_1", toolName: "bash", type: "tool-input-start" });
    stream.enqueue({ id: "call_2", toolName: "read_file", type: "tool-input-start" });
    await opened.wait;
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
    const tokenStarted = gate();
    const releaseToken = gate<TokenResult>();
    const opened = gate();
    const { open, startStep } = createSetup("prewarm-gh", () => opened.open());

    const getToken = vi.fn(async () => {
      tokenStarted.open();
      return await releaseToken.wait;
    });
    const provider: ToolAuthProvider = { getToken, principalType: "user" };
    const observedTokens: string[] = [];
    const prewarm: ToolPrewarmFn = async (prewarmCtx) => {
      await Promise.all([prewarmCtx.getSandbox(), prewarmCtx.getToken(provider)]);
    };

    const stepPromise = startStep(
      stream,
      new Map([
        toolDef(
          "git__gh",
          createToolExecuteWithAuth({
            execute: async (_input: unknown, toolCtx: ToolContext) => {
              await toolCtx.getSandbox();
              observedTokens.push((await toolCtx.getToken(provider)).token);
              return { ok: true };
            },
            scope: "git__gh",
          }),
          { prewarm: createToolPrewarmWithAuth({ prewarm, scope: "git__gh" }) },
        ),
      ]),
      "View PR 1.",
    );
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_gh", toolName: "git__gh", type: "tool-input-start" });
    await Promise.all([opened.wait, tokenStarted.wait]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(1);

    stream.finish("call_gh", "git__gh", '{"command":"gh pr view 1"}');
    releaseToken.open({ token: "gh-oauth-token" });
    await stepPromise;

    expect(getToken).toHaveBeenCalledTimes(1);
    expect(observedTokens).toEqual(["gh-oauth-token"]);
  });

  it("prewarms MCP connections from eve__tool name deltas before input finishes and deduplicates per connection", async () => {
    const stream = controlledStream();
    const metadataStarted = gate();
    const { ctx, startStep } = createSetup("prewarm-mcp");

    const metadata: readonly ConnectionToolMetadata[] = [
      { description: "Search.", inputSchema: { type: "object" }, name: "search" },
      { description: "Get page.", inputSchema: { type: "object" }, name: "get_page" },
    ];
    const getToolMetadata = vi.fn(async () => {
      metadataStarted.open();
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

    const stepPromise = startStep(stream, new Map(), "Search.");
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_1", toolName: CALL_TOOL_NAME, type: "tool-input-start" });
    stream.enqueue({ delta: '{"name":"noti', id: "call_1", type: "tool-input-delta" });
    stream.enqueue({ delta: 'on__search","input":{"que', id: "call_1", type: "tool-input-delta" });
    await metadataStarted.wait;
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
      const { ctx, startStep } = createSetup(`prewarm-guard-${guard}`);
      if (guard === "steered turn") {
        ctx.set(SteeredByKey, [BOB]);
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

      const stepPromise = startStep(
        stream,
        new Map([
          toolDef(
            "github",
            createToolExecuteWithAuth({ execute: async () => "ok", scope: "github" }),
            {
              prewarm: createToolPrewarmWithAuth({
                prewarm: (prewarmCtx) => prewarmCtx.getToken(provider),
                scope: "github",
              }),
            },
          ),
          toolDef("flaky_prewarm", async () => "still-succeeded", { prewarm: failingPrewarm }),
        ]),
        "Run.",
      );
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
    const { startStep } = createSetup("prewarm-aborted");
    const abortController = new AbortController();
    const prewarm = vi.fn();

    abortController.abort();
    const stepPromise = startStep(
      stream,
      new Map([toolDef("lookup", async () => "ok", { prewarm })]),
      "Run.",
      abortController.signal,
    );
    stream.enqueue({ type: "stream-start", warnings: [] });
    stream.enqueue({ id: "call_1", toolName: "lookup", type: "tool-input-start" });
    stream.close();

    await expect(stepPromise).rejects.toThrow();
    expect(prewarm).not.toHaveBeenCalled();
  });
});
