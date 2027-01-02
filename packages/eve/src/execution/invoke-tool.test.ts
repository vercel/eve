import { createInstrumentationHooks } from "#instrumentation/hooks.js";
import { type InstrumentationEvent } from "#instrumentation/lifecycle.js";
import { requestAuthorization } from "#harness/authorization.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApprovalPolicy } from "#approval/definition.js";
import { composeCatalogEntry } from "#approval/agent.js";
import type { SessionAuthContext } from "#channel/types.js";
import { shutdownActiveSandboxConnections } from "#sandbox/runtime/active-connections.js";
import { invokeTool, type InvokeToolRuntime } from "#execution/invoke-tool.js";
import { createToolExecuteWithAuth } from "#execution/tool-auth.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeSandboxRegistry } from "#sandbox/registry.js";
import { defineSandboxProvider, type SandboxConnection } from "#sandbox/provider.js";
import type { ToolContext } from "#tools/definition.js";
import { offloadContent } from "#tools/offload-content.js";
import { readFile } from "#tools/provided/read-file.js";
import { defineJsonSchema } from "#tools/schema.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";

vi.mock("#sandbox/prepared-artifacts.js", () => ({
  loadSandboxPreparedArtifact: vi.fn(async () => null),
}));

afterEach(async () => {
  await shutdownActiveSandboxConnections();
  vi.unstubAllGlobals();
});

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user",
};

const inputSchema = defineJsonSchema({
  additionalProperties: false,
  properties: { text: { type: "string" } },
  type: "object",
});

function tool(
  name: string,
  execute: (input: any, ctx: ToolContext) => unknown,
  extra: Partial<HarnessToolDefinition> = {},
): HarnessToolDefinition {
  return {
    description: name,
    execute: createToolExecuteWithAuth({ execute, scope: name }),
    inputSchema,
    name,
    ...extra,
  };
}

function connect(sandbox: ReturnType<typeof mockSandbox>, stop = vi.fn(async () => {})) {
  const { session } = sandbox;
  return {
    readFile: async (options) => await session.readBinaryFile(options),
    removePath: session.removePath,
    spawn: async (options) => await session.spawn(options),
    stop,
    writeFiles: async (options) => await session.writeFiles(options),
  } satisfies SandboxConnection;
}

function registryFor(
  environment: ReturnType<ReturnType<typeof defineSandboxProvider>["environment"]>,
  options: { readonly failSelector?: () => boolean } = {},
): RuntimeSandboxRegistry {
  return {
    sandbox: {
      definition: {
        environment,
        kind: "independent",
        logicalPath: "sandbox.ts",
        revisionHash: "hash",
        selector: defineSandbox(async () => {
          const sandbox = await environment.open();
          if (options.failSelector?.() === true) throw new Error("selector failed");
          return sandbox;
        }),
        sourceId: "sandbox",
        sourceKind: "module",
      },
      workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
    },
  };
}

function sandboxes(
  options: {
    readonly closeError?: Error;
    readonly onStart?: (sandbox: ReturnType<typeof mockSandbox>) => Promise<void>;
    readonly startGate?: Promise<void>;
  } = {},
) {
  const started: string[] = [];
  const deleted = vi.fn(async (_sessionId: string, _reason: string) => {});
  const shutdown = vi.fn(async () => {});
  const closed = vi.fn(async () => {
    if (options.closeError !== undefined) throw options.closeError;
  });
  const environment = defineSandboxProvider({
    name: "memory",
    environment: () => ({
      onSessionEnd: async (context, _state, { reason }) => deleted(context.session.id, reason),
      prepare: async () => null,
      resume: async () => {
        throw new Error("a call's sandbox is never resumed");
      },
      async start(context) {
        started.push(context.session.id);
        await options.startGate;
        const sandbox = mockSandbox();
        await options.onStart?.(sandbox);
        return { connection: { ...connect(sandbox, shutdown), close: closed }, state: null };
      },
    }),
  }).environment();
  return { closed, deleted, registry: registryFor(environment), shutdown, started };
}

function keyedSandboxes(options: { readonly failSelector?: () => boolean } = {}) {
  const live = new Map<string, ReturnType<typeof mockSandbox>>();
  const starts: string[] = [];
  const kinds: string[] = [];
  const handles: object[] = [];
  const released: object[] = [];
  const stopped = vi.fn(async () => {});
  const deleted = vi.fn((sessionId: string) => void live.delete(sessionId));
  const reopen = (sessionId: string) => {
    let sandbox = live.get(sessionId);
    if (sandbox === undefined) {
      starts.push(sessionId);
      sandbox = mockSandbox();
      live.set(sessionId, sandbox);
    }
    const connection = {
      ...connect(sandbox, stopped),
      close: async () => void released.push(connection),
    };
    handles.push(connection);
    return connection;
  };
  const environment = defineSandboxProvider({
    name: "keyed",
    environment: () => ({
      onSessionEnd: async (context) => deleted(context.session.id),
      prepare: async () => null,
      resume: async (context) => reopen(context.session.id),
      async start(context) {
        kinds.push(context.kind);
        return { connection: reopen(context.session.id), state: {} };
      },
      toolSessions: true,
    }),
  }).environment();
  return {
    deleted,
    handles,
    kinds,
    live,
    registry: registryFor(environment, options),
    released,
    starts,
    stopped,
  };
}

function noteTool(gate: Promise<void> = Promise.resolve()) {
  return tool("note", async (input: { text: string }, ctx) => {
    const sandbox = await ctx.getSandbox();
    await gate;
    const previous = await sandbox.readTextFile({ path: "/workspace/note.txt" });
    const note = (previous ?? "") + input.text;
    await sandbox.writeTextFile({ content: note, path: "/workspace/note.txt" });
    return note;
  });
}

function runtimeWith(
  tools: readonly HarnessToolDefinition[],
  registry = sandboxes().registry,
  owners: Readonly<Record<string, "application" | "framework">> = {},
): InvokeToolRuntime {
  return {
    agentName: "test-agent",
    callbackBaseUrl: "https://agent.example",
    compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    manifest: {
      bindings: Object.fromEntries(
        tools.map(({ name }) => [
          `source:${name}`,
          { owner: { kind: owners[name] ?? "application" } } as never,
        ]),
      ),
      tools: tools.map(({ name }) => ({ hasExecute: true, name, sourceId: `source:${name}` })),
    },
    nodeId: "__root__",
    sandboxRegistry: registry,
    tools: new Map(tools.map((definition) => [definition.name, definition])),
  };
}

describe("invokeTool", () => {
  it.each([
    ["missing", {}, "failed", undefined],
    ["echo", { text: 7 }, "failed", undefined],
    ["approve", {}, "rejected", "approval-required"],
    ["sign-in", {}, "rejected", "sign-in-required"],
    ["denied", {}, "rejected", "Release blocked."],
    ["echo", { text: "Alice's report" }, "completed", undefined],
  ] as const)(
    "publishes the caller's actual outcome for %s",
    async (name, input, outcome, reason) => {
      const events: InstrumentationEvent[] = [];
      const forceFlush = vi.fn(async () => {});
      const hooks = createInstrumentationHooks([
        {
          name: "observer",
          tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
          events: {
            "call.requested": (event) => {
              events.push(event);
            },
            "call.settled": (event) => {
              events.push(event);
            },
          },
        },
      ]);
      vi.stubGlobal(Symbol.for("eve.instrumentation-runtime"), {
        hooks,
        forceFlush,
        otelSettings: undefined,
      });
      const runtime = runtimeWith([
        tool("echo", (value) => value),
        tool("approve", () => "not executed", { approval: () => "user-approval" }),
        tool("denied", () => "not executed", {
          approval: () => ({ type: "denied", reason: "Release blocked." }),
        }),
        tool("sign-in", () =>
          requestAuthorization([
            {
              name: "reports",
              hookUrl: "https://agent.example/callback",
              challenge: { url: "https://reports.example/sign-in" },
            },
          ]),
        ),
      ]);
      await invokeTool(runtime, name, input, { auth: alice });
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        type: "call.settled",
        outcome,
        reason,
        idempotencyKey: events[0]!.idempotencyKey,
      });
      if (name === "denied") expect(events[1]).toHaveProperty("cause", { policy: "approval" });
      expect(events[0]).toMatchObject({
        type: "call.requested",
        capability: { kind: "tool", name },
      });
      expect((events[0] as InstrumentationEvent<"call.requested">).scope.turnId).toBeUndefined();
      expect(forceFlush).toHaveBeenCalledOnce();
    },
  );

  it("runs as auth, with initiator defaulting to auth", async () => {
    const bob: SessionAuthContext = { ...alice, principalId: "bob" };
    const seen: unknown[] = [];
    const runtime = runtimeWith([
      tool("whoami", (_input, ctx) => {
        seen.push({ ...ctx.session.auth });
        return "ok";
      }),
    ]);
    await invokeTool(runtime, "whoami", {}, { auth: alice });
    await invokeTool(runtime, "whoami", {}, { auth: alice, initiator: bob });
    expect(seen).toEqual([
      { current: alice, initiator: alice },
      { current: alice, initiator: bob },
    ]);
  });

  it("evaluates the approval policy and never asks anyone", async () => {
    const policies: Array<[ApprovalPolicy, object, boolean]> = [
      [() => "user-approval", { outcome: "rejected", reason: "approval-required" }, false],
      [
        () => ({ reason: "Read-only mode.", type: "denied" }),
        { reason: "Read-only mode.", outcome: "rejected" },
        false,
      ],
      [() => "not-applicable", { output: "ran", outcome: "completed" }, true],
      [() => true, { outcome: "rejected", reason: "approval-required" }, false],
      [() => false, { output: "ran", outcome: "completed" }, true],
      [
        () => ({ type: "approved", reason: "Within the team's policy." }),
        {
          outcome: "completed",
          output: "ran",
          modelOutput: { type: "text", value: "ran" },
        },
        true,
      ],
    ];
    for (const [approval, expected, ran] of policies) {
      const execute = vi.fn(() => "ran");
      const runtime = runtimeWith([tool("deploy", execute, { approval })]);
      expect(await invokeTool(runtime, "deploy", {}, { auth: alice })).toMatchObject(expected);
      expect(execute).toHaveBeenCalledTimes(ran ? 1 : 0);
    }
  });

  it("applies the agent-wide policy the invoke route wraps its tools with", async () => {
    const execute = vi.fn(() => "ran");
    const runtime = runtimeWith([
      tool("deploy", execute),
      tool("release", execute, { approval: () => "user-approval" }),
      tool("note", execute),
    ]);
    const agent: ApprovalPolicy = ({ toolName }) =>
      toolName === "deploy"
        ? { reason: "Deploys are blocked.", type: "denied" }
        : toolName === "release"
          ? "approved"
          : undefined;
    const governed = {
      ...runtime,
      tools: new Map(
        [...runtime.tools].map(([name, def]) => [name, composeCatalogEntry(def, agent)]),
      ),
    };

    expect(await invokeTool(governed, "deploy", {}, { auth: alice })).toMatchObject({
      outcome: "rejected",
      reason: "Deploys are blocked.",
    });
    expect(await invokeTool(governed, "release", {}, { auth: alice })).toMatchObject({
      outcome: "rejected",
      reason: "approval-required",
    });
    expect(await invokeTool(governed, "note", {}, { auth: alice })).toMatchObject({
      outcome: "completed",
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("refuses unknown, framework, and badly typed calls before running anything", async () => {
    const execute = vi.fn();
    const runtime = runtimeWith([tool("note", execute), tool("web_fetch", execute)], undefined, {
      web_fetch: "framework",
    });
    expect(await invokeTool(runtime, "missing", {}, { auth: alice })).toMatchObject({
      error: { message: 'The agent has no tool named "missing".' },
      outcome: "failed",
    });
    expect(await invokeTool(runtime, "web_fetch", {}, { auth: alice })).toMatchObject({
      error: { message: expect.stringContaining("framework tool") },
      outcome: "failed",
    });
    expect(await invokeTool(runtime, "note", { text: 7 }, { auth: alice })).toMatchObject({
      outcome: "failed",
      error: { code: "INVALID_INPUT" },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("checks input as a conversation does: none is {}, and a non-object is refused", async () => {
    const execute = vi.fn((input: unknown) => input);
    const runtime = runtimeWith([tool("note", execute)]);
    for (const input of [[1], "plain", 7, true]) {
      expect(await invokeTool(runtime, "note", input, { auth: alice })).toMatchObject({
        error: {
          code: "INVALID_INPUT",
          message: expect.stringContaining('Invalid input for tool "note"'),
        },
        outcome: "failed",
      });
    }
    expect(execute).not.toHaveBeenCalled();
    for (const input of [undefined, null, ""]) {
      expect(await invokeTool(runtime, "note", input, { auth: alice })).toMatchObject({
        output: {},
        outcome: "completed",
      });
    }
  });

  it("gives each call its own sandbox and deletes it when the call ends", async () => {
    const { deleted, registry, shutdown, started } = sandboxes();
    const write = tool("write", async (input: { text: string }, ctx) => {
      const sandbox = await ctx.getSandbox();
      await sandbox.writeTextFile({ content: input.text, path: "/workspace/note.txt" });
      return ctx.session.auth.current?.principalId;
    });
    const plain = tool("plain", () => "no sandbox");
    const runtime = runtimeWith([write, plain], registry);

    expect(await invokeTool(runtime, "write", { text: "a" }, { auth: alice })).toMatchObject({
      output: "alice",
      outcome: "completed",
    });
    await invokeTool(runtime, "write", { text: "b" }, { auth: alice });
    await invokeTool(runtime, "plain", {}, { auth: alice });

    expect(started).toHaveLength(2);
    expect(started[0]).not.toBe(started[1]);
    expect(deleted).toHaveBeenCalledTimes(2);
    await shutdownActiveSandboxConnections();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("maps sandbox.stop() onto the connection and sandbox.delete() onto onSessionEnd", async () => {
    const { closed, deleted, registry, shutdown } = sandboxes();
    const runtime = runtimeWith(
      [
        tool("open", async (_input: unknown, ctx) => void (await ctx.getSandbox())),
        tool("pause", async (_input: unknown, ctx) => await (await ctx.getSandbox()).stop()),
        tool("discard", async (_input: unknown, ctx) => await (await ctx.getSandbox()).delete()),
      ],
      registry,
    );
    const reasons = () => deleted.mock.calls.map(([, reason]) => reason);

    expect(await invokeTool(runtime, "open", {}, { auth: alice })).toMatchObject({
      outcome: "completed",
    });
    expect(closed).toHaveBeenCalledTimes(1);
    expect(reasons()).toEqual(["completed"]);

    expect(await invokeTool(runtime, "pause", {}, { auth: alice })).toMatchObject({
      outcome: "completed",
    });
    await shutdownActiveSandboxConnections();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledTimes(2);

    expect(await invokeTool(runtime, "discard", {}, { auth: alice })).toMatchObject({
      outcome: "completed",
    });
    expect(closed).toHaveBeenCalledTimes(3);
    expect(reasons()).toEqual(["completed", "completed", "deleted", "completed"]);
  });

  it("deletes the sandbox even when closing the connection fails", async () => {
    const { deleted, registry } = sandboxes({ closeError: new Error("interpreter stuck") });
    const runtime = runtimeWith(
      [tool("discard", async (_input: unknown, ctx) => await (await ctx.getSandbox()).delete())],
      registry,
    );

    expect(await invokeTool(runtime, "discard", {}, { auth: alice })).toMatchObject({
      outcome: "failed",
    });
    expect(deleted.mock.calls.map(([, reason]) => reason)).toEqual(["deleted", "completed"]);
  });

  it("deletes a sandbox whose start finishes after the call failed", async () => {
    let finishStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      finishStart = resolve;
    });
    const { deleted, registry, shutdown, started } = sandboxes({ startGate });
    let gaveUp = false;
    const racing = tool("racing", async (_input: unknown, ctx) => {
      void ctx.getSandbox().catch(() => {});
      await vi.waitFor(() => expect(started).toHaveLength(1));
      gaveUp = true;
      throw new Error("gave up");
    });
    const runtime = runtimeWith([racing], registry);

    const result = invokeTool(runtime, "racing", {}, { auth: alice });
    await vi.waitFor(() => expect(gaveUp).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deleted).not.toHaveBeenCalled();
    finishStart();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(await result).toMatchObject({ outcome: "failed" });
    expect(deleted).toHaveBeenCalledTimes(1);
    await shutdownActiveSandboxConnections();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("keeps one sandbox per caller and key across calls", async () => {
    const { deleted, registry, starts } = keyedSandboxes();
    const runtime = runtimeWith([noteTool()], registry);
    const note = (text: string, auth: SessionAuthContext, key: string) =>
      invokeTool(runtime, "note", { text }, { auth, key });

    const first = await Promise.all([note("a", alice, "desk"), note("b", alice, "desk")]);
    expect(first.map((result) => result.outcome)).toEqual(["completed", "completed"]);
    expect(starts).toHaveLength(1);
    expect(await note("c", alice, "desk")).toMatchObject({
      output: expect.stringMatching(/^[ab]{1,2}c$/u),
    });
    expect(await note("x", alice, "lobby")).toMatchObject({ output: "x" });
    expect(await note("y", bob, "desk")).toMatchObject({ output: "y" });
    expect(starts).toHaveLength(3);
    expect(deleted).not.toHaveBeenCalled();
  });

  it("offloads an over-budget result only when the call has a tool-session key", async () => {
    const { registry } = keyedSandboxes();
    const big = "x".repeat(400);
    const runtime = runtimeWith(
      [
        tool("dump", () => big, {
          toModelOutput: offloadContent({ maxBytes: 40 }),
        }),
      ],
      registry,
    );

    const oneOff = await invokeTool(runtime, "dump", {}, { auth: alice });
    expect(oneOff).toMatchObject({ modelOutput: { type: "text", value: big } });

    const keyed = await invokeTool(runtime, "dump", {}, { auth: alice, key: "desk" });
    expect(keyed).toMatchObject({
      modelOutput: {
        type: "text",
        value: expect.stringContaining("/tmp/.eve/tool-results/dump-"),
      },
    });
  });

  it("keeps forwarded callers apart by effective user and by the forwarder that vouched", async () => {
    const { registry, starts } = keyedSandboxes();
    const runtime = runtimeWith([noteTool()], registry);
    const router = (principalId: string): SessionAuthContext => ({
      ...alice,
      principalId,
      principalType: "service",
    });
    const [routerA, routerB] = [router("router-a"), router("router-b")];
    const forwarded = (principalId: string): SessionAuthContext => ({
      ...alice,
      attributes: { "eve:forwarded-by": "router" },
      principalId,
    });
    const note = (text: string, auth: SessionAuthContext, forwardedBy: SessionAuthContext) =>
      invokeTool(runtime, "note", { text }, { auth, forwardedBy, key: "desk" });

    expect(await note("a", forwarded("alice"), routerA)).toMatchObject({ output: "a" });
    expect(await note("b", forwarded("bob"), routerA)).toMatchObject({ output: "b" });
    expect(await note("c", forwarded("alice"), routerB)).toMatchObject({ output: "c" });
    const direct = await invokeTool(runtime, "note", { text: "d" }, { auth: alice, key: "desk" });
    expect(direct).toMatchObject({ output: "d" });
    expect(await note("e", forwarded("alice"), routerA)).toMatchObject({ output: "ae" });
    expect(starts).toHaveLength(4);
    expect(new Set(starts).size).toBe(4);
  });

  it("leaves a keyed sandbox running and lets go of each call's handle when it ends", async () => {
    const { deleted, handles, kinds, registry, released, stopped } = keyedSandboxes();
    let openGate!: () => void;
    const held = runtimeWith(
      [noteTool(new Promise<void>((resolve) => (openGate = resolve)))],
      registry,
    );
    const failing = tool("failing", async (_input: unknown, ctx) => {
      await ctx.getSandbox();
      throw new Error("boom");
    });
    const runtime = runtimeWith([noteTool(), failing], registry);
    const call = (name: string, text: string, run = runtime) =>
      invokeTool(run, name, { text }, { auth: alice, key: "desk" });

    const holding = call("note", "a", held);
    await vi.waitFor(() => expect(handles).toHaveLength(1));
    expect(await call("note", "b")).toMatchObject({ outcome: "completed" });
    expect(released).toEqual([handles[1]]);
    openGate();
    expect(await holding).toMatchObject({ outcome: "completed" });
    expect(released).toEqual([handles[1], handles[0]]);
    expect(await call("failing", "")).toMatchObject({ outcome: "failed" });
    expect(handles).toHaveLength(3);
    expect(released).toEqual([handles[1], handles[0], handles[2]]);

    await shutdownActiveSandboxConnections();
    expect(stopped).not.toHaveBeenCalled();
    expect(new Set(kinds)).toEqual(new Set(["tool-session"]));
    expect(deleted).not.toHaveBeenCalled();
    expect(await call("note", "c")).toMatchObject({ output: expect.stringMatching(/^[ab]{2}c$/u) });
  });

  it("denies an anonymous caller a key before deriving a session or opening a sandbox", async () => {
    const { registry, starts } = keyedSandboxes();
    const execute = vi.fn(() => "ran");
    const runtime = runtimeWith([tool("note", execute)], registry);
    const anonymous: SessionAuthContext = {
      attributes: {},
      authenticator: "none",
      principalId: "anonymous",
      principalType: "anonymous",
    };

    expect(await invokeTool(runtime, "note", {}, { auth: anonymous, key: "desk" })).toEqual({
      reason: expect.stringContaining("anonymous caller cannot send a key"),
      outcome: "rejected",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(starts).toHaveLength(0);
    expect(await invokeTool(runtime, "note", {}, { auth: anonymous })).toMatchObject({
      output: "ran",
      outcome: "completed",
    });
  });

  it("refuses a keyed sandbox on a provider that cannot keep it, and an empty key", async () => {
    const { registry, started } = sandboxes();
    const runtime = runtimeWith([noteTool()], registry);
    expect(await invokeTool(runtime, "note", { text: "a" }, { auth: alice, key: "desk" })).toEqual({
      error: {
        code: "TOOL_FAILED",
        message: expect.stringContaining('Sandbox provider "memory" cannot keep a sandbox'),
      },
      outcome: "failed",
    });
    expect(started).toHaveLength(0);
    expect(await invokeTool(runtime, "note", { text: "a" }, { auth: alice, key: "" })).toEqual({
      error: { code: "INVALID_INPUT", message: "The tool session key must not be empty." },
      outcome: "failed",
    });
  });

  it("never deletes a keyed sandbox another call is using when its own start fails", async () => {
    let failSelector = false;
    const { deleted, live, registry } = keyedSandboxes({ failSelector: () => failSelector });
    let openGate!: () => void;
    const runtime = runtimeWith(
      [noteTool(new Promise<void>((resolve) => (openGate = resolve)))],
      registry,
    );
    const holding = invokeTool(runtime, "note", { text: "a" }, { auth: alice, key: "desk" });
    await vi.waitFor(() => expect(live.size).toBe(1));

    failSelector = true;
    expect(
      await invokeTool(runtime, "note", { text: "b" }, { auth: alice, key: "desk" }),
    ).toMatchObject({ outcome: "failed" });
    openGate();
    expect(await holding).toMatchObject({ output: "a", outcome: "completed" });
    expect(deleted).not.toHaveBeenCalled();
  });

  it("inlines image bytes from read_file during an unkeyed invokeTool call", async () => {
    const png = pngBytes(16, 16, 42);
    const { registry } = sandboxes({
      onStart: async (sandbox) => {
        await sandbox.session.writeBinaryFile({ content: png, path: "/workspace/chart.png" });
      },
    });
    const readFileEntry: HarnessToolDefinition = {
      description: readFile.description,
      execute: createToolExecuteWithAuth({
        execute: readFile.execute as (input: unknown, ctx: ToolContext) => unknown,
        scope: "read_file",
      }),
      inputSchema: defineJsonSchema({
        additionalProperties: false,
        properties: { filePath: { type: "string" } },
        required: ["filePath"],
        type: "object",
      }),
      name: "read_file",
      toModelOutput: (output, ctx) => readFile.toModelOutput!(output as never, ctx),
    };
    const runtime = runtimeWith([readFileEntry], registry);

    const result = await invokeTool(
      runtime,
      "read_file",
      { filePath: "/workspace/chart.png" },
      { auth: alice },
    );
    expect(result).toMatchObject({
      modelOutput: {
        type: "content",
        value: [
          {
            text: `Image /workspace/chart.png (image/png, ${png.byteLength} bytes).`,
            type: "text",
          },
          {
            data: { data: png.toString("base64"), type: "data" },
            filename: "chart.png",
            mediaType: "image/png",
            type: "file",
          },
        ],
      },
      outcome: "completed",
    });
  });
});

const bob: SessionAuthContext = { ...alice, principalId: "bob" };
