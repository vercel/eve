import { context as apiContext } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it, vi } from "vitest";

import { createAgentRun, otelTelemetry } from "#compiled/@vercel/agent-runs/index.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SteeredByKey } from "#context/keys.js";
import { writeDefinitionsState } from "#definitions/state.js";
import { anchorToTurn, createUserMessage } from "#harness/messages.js";
import { byPrincipal } from "#public/memory/scope.js";
import { withModelCall } from "#runtime/connections/identity-hold.js";
import { defineTool } from "#tools/definition.js";

import {
  accumulate,
  memoryDefinition,
  memoryTools,
  memoryToolsDefinition,
  resolveMemoryScope,
} from "./definition.js";

const recalled = (turnId: string, overrides: { cleared?: number; scope?: string } = {}) => ({
  cleared: overrides.cleared ?? null,
  result: null,
  scope: overrides.scope ?? "alice",
  turnId,
});

describe("accumulate", () => {
  it("keeps earlier turns' recalls, and replaces what an id recalled before", () => {
    const first = accumulate(null, recalled("turn_0"), [
      { content: "Prefers Spanish.", itemKey: "language" },
      { content: "Asked about invoices." },
    ]);
    const second = accumulate(first as never, recalled("turn_1"), [
      { content: "Prefers French.", itemKey: "language" },
      { content: "Asked about refunds." },
    ]);

    expect(second.batches).toEqual([
      { messages: [{ content: "Asked about invoices." }], turnId: "turn_0" },
      {
        messages: [
          { content: "Prefers French.", id: "language" },
          { content: "Asked about refunds." },
        ],
        turnId: "turn_1",
      },
    ]);
  });

  it("leaves an id's message where it was when its content is the same", () => {
    const first = accumulate(null, recalled("turn_0"), [
      { content: "Prefers Spanish.", itemKey: "language" },
    ]);
    const second = accumulate(first as never, recalled("turn_1"), [
      { content: "Prefers Spanish.", itemKey: "language" },
    ]);

    expect(second.batches).toEqual(first.batches);
  });

  it("replaces a turn's recall when that turn recalls again", () => {
    const first = accumulate(null, recalled("turn_0"), [{ content: "Once." }]);
    const again = accumulate(first as never, recalled("turn_0"), [{ content: "Once." }]);

    expect(again.batches).toEqual([{ messages: [{ content: "Once." }], turnId: "turn_0" }]);
  });

  it("starts over after a clear or under another scope", () => {
    const first = accumulate(null, recalled("turn_0"), [{ content: "Alice's note." }]);
    const cleared = accumulate(first as never, recalled("turn_1", { cleared: 7 }), [
      { content: "After the clear." },
    ]);
    const bob = accumulate(first as never, recalled("turn_1", { scope: "bob" }), [
      { content: "Bob's note." },
    ]);

    expect(cleared.batches).toEqual([
      { messages: [{ content: "After the clear." }], turnId: "turn_1" },
    ]);
    expect(bob.batches).toEqual([{ messages: [{ content: "Bob's note." }], turnId: "turn_1" }]);
  });

  it("keeps locked turns untouched, labels superseding records, and hides unlocked turns", () => {
    const turn0 = accumulate(null, recalled("turn_0"), [
      { content: "Prefers Spanish.", itemKey: "language" },
    ]);
    const turn1 = accumulate(
      turn0 as never,
      recalled("turn_1"),
      [{ content: "Prefers French.", itemKey: "language" }],
      false,
      new Set(["turn_0"]),
    );
    const turn2 = accumulate(
      turn1 as never,
      recalled("turn_2"),
      [{ content: "Prefers German.", itemKey: "language" }],
      false,
      new Set(["turn_0"]),
    );

    expect(turn1.batches).toEqual([
      { messages: [{ content: "Prefers Spanish.", id: "language" }], turnId: "turn_0" },
      {
        messages: [{ content: "Prefers French.", id: "language", labeled: true }],
        turnId: "turn_1",
      },
    ]);
    expect(turn2.batches).toEqual([
      { messages: [{ content: "Prefers Spanish.", id: "language" }], turnId: "turn_0" },
      {
        messages: [{ content: "Prefers German.", id: "language", labeled: true }],
        turnId: "turn_2",
      },
    ]);
    expect(
      accumulate(
        turn1 as never,
        recalled("turn_1"),
        [{ content: "Prefers Italian.", itemKey: "language" }],
        false,
        new Set(["turn_0", "turn_1"]),
      ),
    ).toBe(turn1);
  });
});

describe("memoryDefinition", () => {
  it.each([
    {
      name: "locks earlier recalls before Anthropic redacted thinking under default supersede",
      providerOptions: { anthropic: { redactedData: "opaque-redacted" } },
      supersede: undefined,
      keepsEarlier: true,
    },
    {
      name: "locks earlier recalls before Bedrock signed reasoning under default supersede",
      providerOptions: { bedrock: { signature: "bedrock-sig" } },
      supersede: undefined,
      keepsEarlier: true,
    },
    {
      name: "hides earlier recalls when reasoning has no signature under default supersede",
      providerOptions: { openai: { itemId: "rs_1" } },
      supersede: undefined,
      keepsEarlier: false,
    },
    {
      name: "still hides earlier recalls when supersede is explicitly hide",
      providerOptions: { anthropic: { signature: "sig-0" } },
      supersede: "hide" as const,
      keepsEarlier: false,
    },
  ])("$name", async ({ keepsEarlier, providerOptions, supersede }) => {
    const container = new ContextContainer();
    const definition = memoryDefinition({
      logicalPath: "memory/notes.ts",
      provider: { recall: { "turn.started": async () => null } },
      scope: "alice",
      slot: "notes",
      sourceId: "memory/notes.ts",
      sourceKind: "module",
      ...(supersede !== undefined && { supersede }),
    } as never);
    let stored: unknown;
    const runTurn = async (
      turnSequence: number,
      turnId: string,
      content: string,
      history: readonly unknown[],
    ) => {
      writeDefinitionsState(container, { latest: { "turn.started": turnSequence }, slots: {} });
      const contribution = definition.contribute({
        container,
        history: history as never,
        keep: async (evaluate) => {
          const kept = await evaluate(
            {
              abortSignal: new AbortController().signal,
              channel: undefined,
              ctx: container,
              history: history as never,
              memo: async () => ({
                cleared: null,
                result: { messages: [{ content, id: "pref" }] },
                scope: "alice",
                turnId,
              }),
              session: { auth: { current: null, initiator: null }, id: "session-1" },
            } as never,
            stored as never,
          );
          stored = kept?.value;
          return kept ?? undefined;
        },
        signal: new AbortController().signal,
      });
      const context = contribution.context;
      return typeof context === "function" ? await context() : (context ?? []);
    };

    const turn0User = anchorToTurn(createUserMessage("user", "First"), "turn_0");
    await runTurn(0, "turn_0", "Prefers Spanish.", [turn0User]);

    const entries = await runTurn(1, "turn_1", "Prefers French.", [
      turn0User,
      {
        content: [
          { providerOptions, text: "Thinking.", type: "reasoning" },
          { text: "Hola.", type: "text" },
        ],
        role: "assistant",
      },
      anchorToTurn(createUserMessage("user", "Second"), "turn_1"),
    ]);

    if (keepsEarlier) {
      expect(entries).toHaveLength(2);
      expect(entries[0]?.turnId).toBe("turn_0");
      expect(entries[0]?.message.content).toBe("Prefers Spanish.");
      expect(entries[1]?.turnId).toBe("turn_1");
      expect(entries[1]?.message.content).toContain("Use only the latest version of this record.");
      expect(entries[1]?.message.content).toContain("Prefers French.");
    } else {
      expect(entries).toHaveLength(1);
      expect(entries[0]?.turnId).toBe("turn_1");
      expect(entries[0]?.message.content).toBe("Prefers French.");
    }
  });
});

describe("memoryToolsDefinition", () => {
  it("keeps a memory's tools under the ID of the tool file eve generated for them", () => {
    const definition = memoryToolsDefinition({
      logicalPath: "memory/profile.ts",
      offersTools: true,
      provider: { recall: {} },
      slot: "profile",
      sourceId: "memory/profile.ts",
      sourceKind: "module",
    } as never);

    expect(definition.id).toBe("tool::profile");
  });
});

describe("memoryTools", () => {
  it("names the turn's memory store on the span of each provider tool call", async () => {
    const memory = {
      logicalPath: "memory/profile.ts",
      provider: {
        recall: {},
        tools: async () => ({
          save: defineTool({
            description: "Save a note.",
            execute: async () => "saved",
            inputSchema: {},
          }),
        }),
      },
      scope: "alice",
      slot: "profile",
    };
    const ctx = {
      abortSignal: new AbortController().signal,
      channel: undefined,
      ctx: { get: () => undefined },
      memo: (_key: unknown, compute: () => unknown) => compute(),
      session: { auth: { current: null, initiator: null }, id: "session-1" },
    };
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const manager = new AsyncLocalStorageContextManager().enable();
    apiContext.setGlobalContextManager(manager);
    const tracing = createAgentRun({ telemetry: otelTelemetry({ provider }) });
    try {
      const tools = await memoryTools(memory as never, ctx as never);
      const scope = await resolveMemoryScope(memory as never, ctx as never);
      const turn = await tracing.turn({
        agentName: "support",
        capture: { emit: true, recordInputs: false, recordOutputs: false },
        identity: { conversationId: "c", runId: "r", turnId: "turn_0" },
        sequence: 0,
      });
      const attempt = await turn.attempt({ stepIndex: 0, attempt: 0 });
      const call = await attempt.tool({ callId: "call-1", name: "profile__save" });

      const result = await call.run(() => tools!.profile__save!.execute({}, {} as never));
      await call.complete();
      await attempt.complete();
      await turn.complete();

      expect(result).toBe("saved");
      const span = exporter.getFinishedSpans().find((next) => next.name.includes("profile__save"));
      expect(span?.attributes).toMatchObject({
        "agent.memory.slot": "profile",
        "gen_ai.memory.store.id": scope!.key,
      });
    } finally {
      apiContext.disable();
      manager.disable();
      await tracing.shutdown();
    }
  });
});

describe("resolveMemoryScope", () => {
  it("lets a scope resolver key memory by the conversation's space", async () => {
    const conversation = {
      audience: "private",
      channel: { kind: "channel:slack", name: "slack" },
      environment: "production",
      principalType: "user",
      space: { id: "slack:T1:C1", type: "shared", workspaceId: "slack:T1" },
    } as const;

    const resolver = vi.fn(
      (ctx: { conversation?: typeof conversation }) => ctx.conversation?.space?.id ?? null,
    );
    const scope = await resolveMemoryScope(
      { namespace: "team", scope: resolver as never, slot: "notes" },
      {
        abortSignal: new AbortController().signal,
        channel: { kind: "channel:slack", metadata: {} },
        conversation,
        ctx: new ContextContainer() as never,
        session: { auth: { current: null, initiator: null }, id: "session-1" },
      },
    );

    expect(resolver).toHaveReturnedWith("slack:T1:C1");
    expect(scope).not.toBeNull();
  });

  it("holds byPrincipal memory tools while steered, while leaving shared-scope tools available", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "bob" };
    const provider = {
      recall: { "turn.started": async () => null },
      tools: async () => ({
        save: defineTool({
          description: "Save a note.",
          execute: async () => "saved",
          inputSchema: {} as never,
        }),
      }),
    };
    const container = new ContextContainer();
    container.set(AuthKey, alice);
    container.set(SteeredByKey, [bob]);
    const evalCtx = {
      abortSignal: new AbortController().signal,
      channel: { kind: "channel:slack", metadata: {} },
      ctx: container,
      memo: (_key: unknown, compute: () => unknown) => compute(),
      session: { auth: { current: alice, initiator: alice, steeredBy: [bob] }, id: "session-1" },
    };

    const personalTools = await memoryTools(
      { namespace: "team", provider, scope: byPrincipal, slot: "personal" } as never,
      evalCtx as never,
    );
    const sharedTools = await memoryTools(
      { namespace: "team", provider, scope: "channel:C1", slot: "channel" } as never,
      evalCtx as never,
    );

    expect(() =>
      contextStorage.run(container, () =>
        withModelCall(() => personalTools!.personal__save!.execute({}, {} as never)),
      ),
    ).toThrow(/memory "personal" can't use the caller's identity/u);

    await expect(
      contextStorage.run(container, () =>
        withModelCall(() => sharedTools!.channel__save!.execute({}, {} as never)),
      ),
    ).resolves.toBe("saved");

    container.delete(SteeredByKey);
    await expect(
      contextStorage.run(container, () =>
        withModelCall(() => personalTools!.personal__save!.execute({}, {} as never)),
      ),
    ).resolves.toBe("saved");
  });

  it("re-evaluates custom memory.scope when steeredBy changes within the same turn", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "bob" };
    const memoCache = new Map<string, unknown>();
    const provider = {
      recall: { "turn.started": async () => null },
      tools: async () => ({
        save: defineTool({
          description: "Save.",
          execute: async () => "saved",
          inputSchema: {} as never,
        }),
      }),
    };
    const memory = {
      namespace: "team",
      provider,
      scope: (scopeCtx: { session: { auth: { steeredBy?: readonly unknown[] } } }) =>
        scopeCtx.session.auth.steeredBy ? null : "alice-only",
      slot: "custom",
    };
    const container = new ContextContainer();
    const memo = (key: unknown, compute: () => unknown) => {
      const serialized = JSON.stringify(key);
      if (memoCache.has(serialized)) return memoCache.get(serialized);
      const value = compute();
      memoCache.set(serialized, value);
      return value;
    };

    const unsteered = await memoryTools(
      memory as never,
      {
        abortSignal: new AbortController().signal,
        channel: { kind: "channel:slack", metadata: {} },
        ctx: container,
        memo,
        session: { auth: { current: alice, initiator: alice }, id: "session-1" },
      } as never,
    );
    expect(unsteered?.custom__save).toBeDefined();

    const steered = await memoryTools(
      memory as never,
      {
        abortSignal: new AbortController().signal,
        channel: { kind: "channel:slack", metadata: {} },
        ctx: container,
        memo,
        session: { auth: { current: alice, initiator: alice, steeredBy: [bob] }, id: "session-1" },
      } as never,
    );
    expect(steered).toBeNull();
  });
});
