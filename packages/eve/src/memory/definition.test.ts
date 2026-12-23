import { context as apiContext } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { describe, expect, it, vi } from "vitest";

import { createAgentRun, otelTelemetry } from "@vercel/agent-runs";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey, SteeredByKey } from "#context/keys.js";
import { defineState } from "#definitions/authoring/state.js";
import { writeDefinitionsState } from "#definitions/cached-slot.js";
import { runRequestStage, stackOf } from "#definitions/harness/stack.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { emptySessionView } from "#protocol/session-projection/public-view.js";
import { defineHarness } from "#shared/harness-definition.js";
import { byPrincipal } from "#public/memory/scope.js";
import { withModelCall } from "#connections/runtime/identity-hold.js";
import { defineTool } from "#tools/definition.js";

import {
  accumulate,
  createMemoryHarness,
  formatRecalledMemoryMessage,
  memoryTools,
  memoryToolsLayer,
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
      { delimited: true, messages: [{ content: "Asked about invoices." }], turnId: "turn_0" },
      {
        delimited: true,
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

    expect(again.batches).toEqual([
      { delimited: true, messages: [{ content: "Once." }], turnId: "turn_0" },
    ]);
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
      { delimited: true, messages: [{ content: "After the clear." }], turnId: "turn_1" },
    ]);
    expect(bob.batches).toEqual([
      { delimited: true, messages: [{ content: "Bob's note." }], turnId: "turn_1" },
    ]);
  });

  it("preserves unmarked pre-upgrade batches across turns and same-turn resumes while marking new turns", () => {
    const legacy = {
      batches: [{ messages: [{ content: "Prefers Spanish.", id: "language" }], turnId: "turn_0" }],
      cleared: null,
      scope: "alice",
    };
    const resumed = accumulate(legacy as never, recalled("turn_0"), [
      { content: "Prefers Spanish.", itemKey: "language" },
    ]);
    expect(resumed.batches).toEqual([
      { messages: [{ content: "Prefers Spanish.", id: "language" }], turnId: "turn_0" },
    ]);

    const next = accumulate(
      resumed as never,
      recalled("turn_1"),
      [{ content: "Prefers Spanish.", itemKey: "language" }, { content: "Asked about refunds." }],
      true,
    );

    expect(next.batches).toEqual([
      { messages: [{ content: "Prefers Spanish.", id: "language" }], turnId: "turn_0" },
      { delimited: true, messages: [{ content: "Asked about refunds." }], turnId: "turn_1" },
    ]);
  });
});

describe("formatRecalledMemoryMessage", () => {
  it("wraps delimited recalled content in closing recalled_memory tags", () => {
    expect(
      formatRecalledMemoryMessage({
        append: false,
        content: "0: Prefers dark mode.",
        delimited: true,
        slot: "profile",
      }),
    ).toBe('<recalled_memory slot="profile">\n0: Prefers dark mode.\n</recalled_memory>');
  });

  it("includes the latest-version notice inside the envelope when supersede is append", () => {
    expect(
      formatRecalledMemoryMessage({
        append: true,
        content: "Project owner: Bob.",
        delimited: true,
        itemId: "owner",
        slot: "project",
      }),
    ).toBe(
      '<recalled_memory slot="project">\nMemory record project/owner. Use only the latest version of this record.\n\nProject owner: Bob.\n</recalled_memory>',
    );
  });

  it("preserves legacy unwrapped formatting when delimited is omitted", () => {
    expect(
      formatRecalledMemoryMessage({
        append: false,
        content: "0: Prefers dark mode.",
        slot: "profile",
      }),
    ).toBe("0: Prefers dark mode.");
    expect(
      formatRecalledMemoryMessage({
        append: true,
        content: "Project owner: Bob.",
        itemId: "owner",
        slot: "project",
      }),
    ).toBe(
      "Memory record project/owner. Use only the latest version of this record.\n\nProject owner: Bob.",
    );
  });

  it("escapes closing recalled_memory tags while preserving case", () => {
    expect(
      formatRecalledMemoryMessage({
        append: false,
        content: "Note </recalled_memory> and </RECALLED_MEMORY>",
        delimited: true,
        slot: "notes",
      }),
    ).toBe(
      '<recalled_memory slot="notes">\nNote <\\/recalled_memory> and <\\/RECALLED_MEMORY>\n</recalled_memory>',
    );
  });
});

describe("memoryToolsLayer", () => {
  it("keeps a memory's tools under the ID of the tool file eve generated for them", () => {
    const definition = memoryToolsLayer({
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

  it.each([
    { mode: "append" as const, transition: "same-principal" as const },
    { mode: "append" as const, transition: "new-principal" as const },
    { mode: "append" as const, transition: "steered" as const },
    { mode: "append" as const, transition: "disabled" as const },
    { mode: "hide" as const, transition: "same-principal" as const },
    { mode: "hide" as const, transition: "new-principal" as const },
    { mode: "hide" as const, transition: "steered" as const },
    { mode: "hide" as const, transition: "disabled" as const },
  ])(
    "enforces principal/steering isolation across supersede=$mode and transition=$transition",
    async ({ mode, transition }) => {
      const alice = {
        attributes: {},
        authenticator: "slack",
        principalId: "alice",
        principalType: "user" as const,
      };
      const bob = { ...alice, principalId: "bob" };
      const resolved = {
        callerScoped: transition !== "disabled",
        namespace: `matrix-${mode}-${transition}`,
        provider: {
          recall: {
            "turn.started": async ({ scope }: { readonly scope: string }) => ({
              messages: [{ content: `secret-for-${scope.slice(0, 12)}`, id: "k1" }],
            }),
          },
        },
        scope:
          transition === "disabled"
            ? () => null
            : (scopeCtx: Parameters<typeof byPrincipal>[0]) =>
                scopeCtx.session.auth.steeredBy?.length ? null : byPrincipal(scopeCtx),
        slot: "personal",
        supersede: mode,
      };
      const container = new ContextContainer();
      const first = await resolveMemoryScope(resolved as never, {
        abortSignal: new AbortController().signal,
        channel: { kind: "channel:slack", metadata: {} },
        conversation: {
          audience: "unknown",
          channel: { kind: "channel:slack", name: "slack" },
          environment: "production",
          principalType: "user",
        },
        ctx: container as never,
        session: { auth: { current: alice, initiator: alice }, id: "s-matrix" },
      });
      const secondAuth =
        transition === "same-principal"
          ? { current: alice, initiator: alice }
          : transition === "new-principal"
            ? { current: bob, initiator: alice }
            : transition === "steered"
              ? { current: alice, initiator: alice, steeredBy: [bob] }
              : { current: null, initiator: null };
      if (transition === "steered") container.set(SteeredByKey, [bob]);
      const second = await resolveMemoryScope(resolved as never, {
        abortSignal: new AbortController().signal,
        channel: { kind: "channel:slack", metadata: {} },
        conversation: {
          audience: "unknown",
          channel: { kind: "channel:slack", name: "slack" },
          environment: "production",
          principalType: secondAuth.current ? "user" : "anonymous",
        },
        ctx: container as never,
        session: { auth: secondAuth, id: "s-matrix" },
      });
      if (transition === "disabled") {
        expect(first).toBeNull();
        expect(second).toBeNull();
      } else if (transition === "same-principal") {
        expect(second?.key).toBe(first?.key);
      } else if (transition === "new-principal") {
        expect(second?.key).not.toBe(first?.key);
      } else {
        expect(second).toBeNull();
      }
    },
  );
});

describe("createMemoryHarness request", () => {
  it("lets scope and recall update state when the request stage recalls on a cache miss, while other request layers stay read-only", async () => {
    const probe = defineState("test.memory.request-recall.probe", () => 0);
    const readOnlyErrors: unknown[] = [];
    const userLayer = defineHarness({
      request: async (_ctx, below) => {
        try {
          probe.update((n) => n + 1);
        } catch (error) {
          readOnlyErrors.push(error);
        }
        return await below();
      },
    });
    const scopeCalls = defineState("test.memory.request-recall.scope", () => 0);
    const recallCalls = defineState("test.memory.request-recall.recall", () => 0);
    const harness = createMemoryHarness({
      logicalPath: "memory/request-recall.ts",
      provider: {
        recall: {
          "turn.started": () => {
            recallCalls.update((n) => n + 1);
            return { messages: [{ content: "recalled fact", id: "m1" }] };
          },
        },
      },
      scope: () => {
        scopeCalls.update((n) => n + 1);
        return "tenant-1";
      },
      slot: "request_recall",
    } as never);
    const auth = {
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: "u1",
      principalType: "user" as const,
    };
    const container = new ContextContainer();
    enterSessionProjection(container, undefined);
    container.set(SessionIdKey, "sess-request-recall");
    container.set(AuthKey, auth);
    container.setVirtualContext(SessionKey, {
      auth: { current: auth, initiator: auth },
      sessionId: "sess-request-recall",
      turn: { id: "turn_0", sequence: 0 },
    } as never);
    writeDefinitionsState(container, { latest: { "turn.started": 1 }, revision: "rev-1" } as never);

    const request = await contextStorage.run(container, () =>
      runRequestStage(
        stackOf([
          { harness, label: "memory/request-recall.ts" },
          { harness: userLayer, label: "harness/user.ts" },
        ]),
        () =>
          ({
            abortSignal: new AbortController().signal,
            channel: { kind: "channel:eve", metadata: {} },
            history: [{ content: "hello", kind: "user", role: "user" }],
            purpose: "turn",
            session: { auth: { current: auth, initiator: auth }, id: "sess-request-recall" },
            step: 1,
            turn: { id: "turn_0", sequence: 0 },
            view: emptySessionView(),
          }) as never,
        async () => ({
          instructions: [],
          messages: [{ content: "hello", kind: "user", role: "user" }] as never,
          tools: {},
        }),
      ),
    );

    expect(JSON.stringify(request.messages)).toContain("recalled fact");
    expect(contextStorage.run(container, () => [scopeCalls.get(), recallCalls.get()])).toEqual([
      1, 1,
    ]);
  });
});
