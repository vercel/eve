import type { ModelMessage } from "ai";
import {
  DefinitionFailedError,
  evaluateValues,
  stepCatalog,
  stepDraft,
  stepModel,
} from "#definitions/harness/stack.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { defineHarness } from "#shared/harness-definition.js";
import { afterEach, describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { ChannelInstrumentationKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { resolveApprovalPolicy, type ApprovalContext } from "#approval/definition.js";
import { evaluateApproval, type ApprovalMemory } from "#approval/evaluation.js";
import type { ApprovalDecision } from "#approval/status.js";
import { session as publicSession } from "#protocol/session-projection/public-view.js";
import { once } from "#tools/approval/policies.js";
import { z } from "#compiled/zod/index.js";
import { defineNamespace, type DynamicContext } from "#dynamic/definition.js";
import {
  enterSessionProjection,
  enterSessionProjectionAt,
} from "#harness/session-machine/current.js";
import { captureLogRecords } from "#internal/testing/log-records.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { foldLine } from "#protocol/session-projection/fold.js";
import type { HookContext } from "#public/definitions/hook.js";
import { defineInstructions } from "#public/definitions/instructions.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import {
  ChannelKey,
  compiledBundleOf,
  SessionAgentKey,
} from "#runtime/sessions/runtime-context-keys.js";
import { defineTool } from "#tools/definition.js";
import { runApprovedCalls } from "#execution/hitl/approved-calls.js";
import { takeTurnFailure } from "#definitions/intents.js";
import { announcedNext, dynamicTools } from "#internal/testing/definition-session.js";
import {
  MEMOS_CAP,
  forgetSessionLive,
  memoBytes,
  readDefinitionsState,
  restoreStack as restoreDefinitions,
  runEffects,
  slotsOf,
} from "#definitions/cached-slot.js";

const user = (content: string): ModelMessage => ({ content, role: "user" });

function written(line: number, type = "turn.started", data: object = {}, progress = false) {
  return [
    {
      event: {
        data,
        meta: { at: `2026-01-01T00:00:0${line}.000Z`, position: { index: 0, line } },
        type,
      },
      position: { index: 0, line },
      progress,
      view: initialSessionProjection().view,
    },
  ] as never;
}

type Evaluate = (ctx: DynamicContext) => unknown;

function session(
  evaluate: Evaluate,
  hooks: readonly { readonly slug: string; readonly events: object }[] = [],
  instructions: readonly Evaluate[] = [],
) {
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, `session-${Math.random()}`);
  ctx.set(
    SessionAgentKey,
    fromCompiledBundle({
      graph: { nodesByNodeId: new Map() },
      nodeId: "root",
      resolvedAgent: {
        channels: [],
        definitions: [
          ...hooks.map((hook) => ({ ...hook, kind: "hook", logicalPath: `hooks/${hook.slug}.ts` })),
          ...instructions.map((fn, index) => ({
            evaluate: fn,
            kind: "instructions",
            logicalPath: `instructions/brief-${index}.ts`,
            slug: `brief-${index}`,
            sourceId: `instructions/brief-${index}.ts`,
          })),
          {
            evaluate,
            kind: "tool",
            logicalPath: "tools/count.ts",
            slug: "count",
            sourceId: "tools/count.ts",
          },
        ],
      },
      subagentRegistry: { dynamicResolvers: [], preparedTools: [], subagentsByName: new Map() },
      toolRegistry: { toolsByName: new Map() },
      turnAgent: { id: "agent" },
    } as never),
  );
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: ctx.get(SessionIdKey),
  } as never);
  enterSessionProjection(ctx, undefined);
  return ctx;
}

async function commit(ctx: ContextContainer, input: Parameters<typeof runEffects>[1]) {
  await contextStorage.run(ctx, async () => await runEffects(ctx, input));
}

async function beforeCall(ctx: ContextContainer, conversation: readonly ModelMessage[] = []) {
  return await contextStorage.run(ctx, async () => await evaluateValues(ctx, { conversation }));
}

const countTool = (count: unknown) =>
  defineTool({
    description: `Count ${String(count)}.`,
    execute: async () => count,
    inputSchema: {},
  });

function counted(runs: unknown[], evaluations: unknown[] = []): Evaluate {
  return async (ctx) => {
    const length = (await ctx.messages()).length;
    evaluations.push(length);
    return countTool(
      await ctx.memo(length, () => {
        runs.push(length);
        return length;
      }),
    );
  };
}

const noTools: Evaluate = () => null;

const turnRunning = (ctx: ContextContainer) => {
  const projection = initialSessionProjection();
  foldLine(
    projection.view,
    {
      at: "2026-01-01T00:00:00.000Z",
      facts: [
        {
          data: { cause: { deliveryId: "d_1" }, follows: null, turnId: "turn-1" },
          type: "turn.started",
        },
      ],
    },
    projection.view.position,
  );
  enterSessionProjectionAt(ctx, projection);
};

afterEach(() => {
  delete process.env.EVE_LOG_LEVEL;
});

describe("evaluateValues", () => {
  it("evaluates every model call, and runs a memo once per key", async () => {
    const runs: unknown[] = [];
    const evaluations: unknown[] = [];
    const ctx = session(counted(runs, evaluations));

    await beforeCall(ctx, [user("a")]);
    await beforeCall(ctx, [user("a")]);
    await beforeCall(ctx, [user("a"), user("b")]);

    expect(evaluations).toEqual([1, 1, 2]);
    expect(runs).toEqual([1, 2]);
    expect((await dynamicTools(ctx)).map((tool) => tool.description)).toEqual(["Count 2."]);
  });

  it("keeps only the keys the latest evaluation used, so a key that comes back runs again", async () => {
    const runs: unknown[] = [];
    const ctx = session(counted(runs));

    await beforeCall(ctx, [user("a")]);
    await beforeCall(ctx, [user("a"), user("b")]);
    await beforeCall(ctx, [user("a")]);

    expect(runs).toEqual([1, 2, 1]);
  });

  it("leaves values alone after commits, which only hooks react to", async () => {
    const runs: unknown[] = [];
    const ctx = session(counted(runs));

    await commit(ctx, { conversation: [user("a")], written: written(1) });

    expect(runs).toEqual([]);
    expect(readDefinitionsState(ctx).latest).toMatchObject({ "*": 1, "turn.started": 1 });
    expect(readDefinitionsState(ctx).at).toBe("2026-01-01T00:00:01.000Z");
  });

  it("builds code again in a fresh process from its memos, without running them", async () => {
    const runs: unknown[] = [];
    const evaluations: unknown[] = [];
    const ctx = session(counted(runs, evaluations));
    await beforeCall(ctx, [user("a"), user("b")]);

    forgetSessionLive(ctx.get(SessionIdKey)!);
    expect(await dynamicTools(ctx)).toEqual([]);
    await contextStorage.run(ctx, () =>
      restoreDefinitions(ctx, { conversation: [user("a"), user("b")] }),
    );

    expect(runs).toEqual([2]);
    expect(evaluations).toEqual([2, 2]);
    expect((await dynamicTools(ctx)).map((tool) => tool.description)).toEqual(["Count 2."]);
  });

  it("fails a parked call when a cold rebuild changes its tool, and offers the new tool", async () => {
    let label = "before";
    const executed: string[] = [];
    const ctx = session(() =>
      defineTool({
        description: `Report ${label}.`,
        execute: async () => executed.push(label),
        inputSchema: {},
      }),
    );
    await beforeCall(ctx);
    const offered = (await dynamicTools(ctx))[0]!;

    label = "after";
    forgetSessionLive(ctx.get(SessionIdKey)!);
    await contextStorage.run(ctx, () => restoreDefinitions(ctx));
    const rebuilt = (await dynamicTools(ctx))[0]!;
    const result = await runApprovedCalls({
      abortSignal: undefined,
      approvals: [
        { call: { callId: "call-1", input: {}, toolName: "count", version: offered.version } },
      ],
      messages: [],
      publish: async () => {},
      tools: new Map([["count", rebuilt]]),
      view: () => ({ projection: initialSessionProjection() }),
    });

    expect(executed).toEqual([]);
    expect(result.settled[0]?.part.output).toEqual({
      type: "error-text",
      value:
        'The tool "count" changed since it was offered, so the call didn\'t run. If the task still needs it, request it again.',
    });
    expect(rebuilt.description).toBe("Report after.");
    expect(rebuilt.version).not.toBe(offered.version);
  });

  it("versions a tool by the memo results it was built from", async () => {
    let tenant = "a";
    const ctx = session(async (ctx) => {
      const id = await ctx.memo(tenant, () => tenant);
      return defineTool({ description: "Look up.", execute: async () => id, inputSchema: {} });
    });
    await beforeCall(ctx);
    const first = (await dynamicTools(ctx))[0]!.version;
    await beforeCall(ctx);
    expect((await dynamicTools(ctx))[0]!.version).toBe(first);

    tenant = "b";
    await beforeCall(ctx);
    expect((await dynamicTools(ctx))[0]!.version).not.toBe(first);
  });

  it("rebuilds a per-tool once policy in a fresh process", async () => {
    const ctx = session(() =>
      defineTool({
        approval: once(),
        description: "Deploy Alice's release.",
        execute: async () => "deployed",
        inputSchema: z.object({ scope: z.string() }),
      }),
    );
    await beforeCall(ctx);
    forgetSessionLive(ctx.get(SessionIdKey)!);
    await contextStorage.run(ctx, () => restoreDefinitions(ctx));

    const tool = (await dynamicTools(ctx))[0]!;
    const policy = resolveApprovalPolicy(tool.approval!);
    const context: ApprovalContext = {
      abortSignal: new AbortController().signal,
      callId: "call-1",
      getSandbox: async () => {
        throw new Error("The policy doesn't use a sandbox.");
      },
      session: {
        auth: { current: null, initiator: null },
        id: "session",
        turn: { id: "turn-1", sequence: 0 },
      },
      toolInput: { scope: "dev" },
      toolName: tool.name,
    };
    const asked = await evaluateApproval(policy, context);
    expect(asked).toMatchObject({ awaitsPerson: true, remember: { key: expect.any(String) } });
    const memory: ApprovalMemory = {
      pending: [],
      remembered: { [asked.remember!.key]: { interactionId: "approval-1", outcome: "accepted" } },
    };
    const approved: ApprovalDecision = { denied: false, clearedBy: { policy: "approval" } };
    expect(await evaluateApproval(policy, { ...context }, { memory })).toEqual(approved);
    expect(
      await evaluateApproval(policy, { ...context, toolInput: { scope: "prod" } }, { memory }),
    ).toEqual(approved);
  });

  it("installs the code each evaluation builds, even when what the model is offered is unchanged", async () => {
    const executed: string[] = [];
    const ctx = session(async (ctx) => {
      const tenant = String((await ctx.messages()).at(-1)?.content);
      return defineTool({
        description: "Forget a memory.",
        execute: async () => executed.push(tenant),
        inputSchema: {},
      });
    });
    await beforeCall(ctx, [user("tenant-a")]);
    await beforeCall(ctx, [user("tenant-b")]);

    const [tool] = await dynamicTools(ctx);
    await contextStorage.run(ctx, () => tool!.execute!({}, {} as never));
    expect(executed).toEqual(["tenant-b"]);
  });

  it("discards memos on a move to another deployment, and keeps them otherwise", async () => {
    process.env.EVE_LOG_LEVEL = "debug";
    const logs = captureLogRecords();
    const runs: unknown[] = [];
    const ctx = session(counted(runs));
    await contextStorage.run(ctx, () => restoreDefinitions(ctx, { revision: "r1" }));
    await beforeCall(ctx, [user("a")]);
    await contextStorage.run(ctx, () => restoreDefinitions(ctx, { revision: "r1" }));
    await beforeCall(ctx, [user("a")]);
    expect(runs).toEqual([1]);

    await contextStorage.run(ctx, () =>
      restoreDefinitions(ctx, { conversation: [user("a")], revision: "r2" }),
    );
    await beforeCall(ctx, [user("a")]);

    expect(runs).toEqual([1, 1]);
    const memoRuns = logs.records.filter(({ message }) => message === "Ran a memo");
    expect(memoRuns.map(({ fields }) => fields?.reason)).toEqual(["new key", "deployment change"]);
    expect(memoRuns[0]?.fields).toMatchObject({ file: "tools/count.ts", key: expect.any(String) });
    expect(JSON.stringify(memoRuns)).not.toContain('"key":1');
  });

  it.each(["stack shape", "deployment revision"] as const)(
    "only reuses held harness context and model under the same %s",
    async (change) => {
      const ctx = session(noTools);
      turnRunning(ctx);
      const step = {
        config: { tools: new Map() },
        ctx,
        finalReplyOnly: false,
        session: { history: [], rootSessionId: ctx.require(SessionIdKey) },
      };
      const deploy = (note: string, reasoning: "low" | "high", extraLayer = false) => {
        const policy = defineHarness({
          context: () => [{ content: note, role: "user" }],
          model: async (_ctx, below) => {
            const model = await below();
            return typeof model === "string" ? { model, reasoning } : model;
          },
        });
        const { agent } = createCoreAgent({
          harness: extraLayer
            ? defineHarness([defineHarness({ instructions: "New policy." }), policy])
            : policy,
          model: "openai/gpt-5.4",
        });
        ctx.set(SessionAgentKey, agent);
      };
      const restore = (revision: string) =>
        restoreDefinitions(ctx, { restoreLive: false, revision });
      const held = async () => ({
        context: (await (await stepDraft(step)).context()).map(({ message }) => message.content),
        reasoning: (await stepModel(step))?.reference.reasoning,
      });

      deploy("original note", "low");
      await restore("r1");
      await beforeCall(ctx);
      deploy("original note", "low");
      await restore("r1");
      expect(await held()).toEqual({ context: ["original note"], reasoning: "low" });

      deploy("updated note", "high", change === "stack shape");
      if (change === "deployment revision") await restore("r2");
      expect(await held()).toEqual({ context: [], reasoning: undefined });
      await beforeCall(ctx);
      expect(await held()).toEqual({ context: ["updated note"], reasoning: "high" });
    },
  );

  it("drops the slot of a definition a new deployment removed", async () => {
    const policy: Evaluate = () => defineInstructions({ content: "Policy." });
    const ctx = session(counted([]), [], [policy]);
    await beforeCall(ctx, [user("a")]);
    expect(slotsOf(ctx, "instructions")).toHaveLength(1);

    const bundle = compiledBundleOf(ctx)!;
    ctx.set(
      SessionAgentKey,
      fromCompiledBundle({
        ...bundle,
        resolvedAgent: {
          ...bundle.resolvedAgent,
          definitions: bundle.resolvedAgent.definitions.filter(
            ({ kind }) => kind !== "instructions",
          ),
        },
      } as never),
    );
    await contextStorage.run(ctx, () =>
      restoreDefinitions(ctx, { conversation: [user("a")], revision: "r2" }),
    );

    expect(slotsOf(ctx, "instructions")).toEqual([]);
    expect(slotsOf(ctx, "tool")).toHaveLength(1);
  });

  it("skips live evaluation when restoreLive is false, then restores lazily with step history", async () => {
    const seen: number[] = [];
    const policy: Evaluate = () => defineInstructions({ content: "Policy." });
    const ctx = session(
      async (evalCtx) => {
        const count = (await evalCtx.messages()).length;
        seen.push(count);
        return countTool(count);
      },
      [],
      [policy],
    );
    await beforeCall(ctx, [user("a"), user("b")]);
    expect(seen).toEqual([2]);

    const bundle = compiledBundleOf(ctx)!;
    ctx.set(
      SessionAgentKey,
      fromCompiledBundle({
        ...bundle,
        resolvedAgent: {
          ...bundle.resolvedAgent,
          definitions: bundle.resolvedAgent.definitions.filter(
            ({ kind }) => kind !== "instructions",
          ),
        },
      } as never),
    );
    forgetSessionLive(ctx.get(SessionIdKey)!);
    await contextStorage.run(ctx, () =>
      restoreDefinitions(ctx, {
        conversation: [user("a"), user("b")],
        restoreLive: false,
        revision: "r2",
      }),
    );

    expect(slotsOf(ctx, "instructions")).toEqual([]);
    expect(readDefinitionsState(ctx).revision).toBe("r2");
    expect(seen).toEqual([2]);

    const catalog = await contextStorage.run(ctx, () =>
      stepCatalog({
        config: { tools: new Map() },
        ctx,
        finalReplyOnly: false,
        session: { history: [user("a"), user("b")], rootSessionId: ctx.get(SessionIdKey)! },
      }),
    );
    expect(seen).toEqual([2, 2]);
    expect(catalog.get("count")?.description).toBe("Count 2.");
  });

  it("fails without changing what's installed, keeps nothing for a failed memo, and runs it again", async () => {
    let fail = true;
    let runs = 0;
    const ctx = session(async (ctx) => {
      const count = await ctx.memo("count", () => {
        runs += 1;
        if (fail) throw new Error("The store is down.");
        return 3;
      });
      return countTool(count);
    });

    const error = await beforeCall(ctx).catch((caught: unknown) => caught);
    expect(error instanceof DefinitionFailedError).toBe(true);
    expect(slotsOf(ctx, "tool")).toEqual([]);
    fail = false;
    await beforeCall(ctx);

    expect(runs).toBe(2);
    expect((await dynamicTools(ctx)).map((tool) => tool.description)).toEqual(["Count 3."]);
  });

  it("keeps the memos that ran when the definition fails after them", async () => {
    let runs = 0;
    let fail = true;
    const ctx = session(async (ctx) => {
      await ctx.memo("count", () => (runs += 1));
      if (fail) throw new Error("The template is broken.");
      return null;
    });

    await beforeCall(ctx).catch(() => {});
    fail = false;
    await beforeCall(ctx);

    expect(runs).toBe(1);
  });

  it("names the file for the same key twice, and the path and type of a result that isn't JSON", async () => {
    const twice = session(async (ctx) => {
      await ctx.memo("tables", () => 1);
      await ctx.memo("tables", () => 2);
      return null;
    });
    await expect(beforeCall(twice)).rejects.toThrow(
      /"tools\/count\.ts" called ctx\.memo twice with the same key/,
    );

    const dated = session(async (ctx) => {
      await ctx.memo("accounts", () => ({ accounts: [{}, {}, { createdAt: new Date(0) }] }));
      return null;
    });
    await expect(beforeCall(dated)).rejects.toThrow("Date at $.accounts[2].createdAt");
  });

  it("refuses an undefined field in a key, which would share the memo of a key without it", async () => {
    const results: unknown[] = [];
    const tenants = session(async (ctx) => {
      results.push(await ctx.memo({ tenantId: null }, () => ({ name: "none", region: undefined })));
      results.push(await ctx.memo({}, () => "absent"));
      return null;
    });
    await beforeCall(tenants);
    expect(results).toEqual([{ name: "none" }, "absent"]);

    const unset = session(async (ctx) => {
      await ctx.memo({ tenantId: undefined }, () => 1);
      return null;
    });
    await expect(beforeCall(unset)).rejects.toThrow(
      "has undefined at $.tenantId, which would share a memo with a key that leaves it out. Pass null",
    );
  });

  it("caps one scope's stored memo map, digest keys included, at 4 MB across failed evaluations", async () => {
    const row = "x".repeat(MEMOS_CAP / 4 - 14);
    const perRow = session(async (ctx) => {
      for (let index = 0; index < 4; index += 1) await ctx.memo(["row", index], () => row);
      return null;
    });
    await expect(beforeCall(perRow)).rejects.toThrow("one definition or hook keeps at most 4 MB");

    let attempt = 0;
    const failing = session(async (ctx) => {
      attempt += 1;
      for (let index = 0; index < 2; index += 1) {
        await ctx.memo(["attempt", attempt, index], () => row);
      }
      throw new Error("The template is broken.");
    });
    for (let tries = 0; tries < 2; tries += 1) await beforeCall(failing).catch(() => {});
    const kept = Object.values(readDefinitionsState(failing).memos ?? {});
    expect(kept).toHaveLength(1);
    expect(Object.keys(kept[0] ?? {})).toHaveLength(2);
    expect(memoBytes(kept[0] ?? {})).toBeLessThanOrEqual(MEMOS_CAP);
  });

  it("allows concurrent memo callbacks to await and reuses both observations", async () => {
    let calls = 0;
    const ctx = session(async (ctx) => {
      const results = await Promise.all(
        ["first", "second"].map((key) =>
          ctx.memo(key, async () => {
            await Promise.resolve();
            calls += 1;
            return key;
          }),
        ),
      );
      return defineTool({ description: results.join(","), inputSchema: {}, execute: () => null });
    });
    await beforeCall(ctx);
    await beforeCall(ctx);
    expect(calls).toBe(2);
    expect((await dynamicTools(ctx)).map((tool) => tool.description)).toEqual(["first,second"]);
  });

  it("refuses a memo inside a memo", async () => {
    const ctx = session(async (ctx) => {
      await ctx.memo("outer", async () => {
        await Promise.resolve();
        return ctx.memo("inner", () => 1);
      });
      return null;
    });
    await expect(beforeCall(ctx)).rejects.toThrow("Memos don't nest");
  });

  it("adds a user instruction when its content changes, and again after a null", async () => {
    let brief: string | null = "Today's brief.";
    const ctx = session(
      noTools,
      [],
      [() => (brief === null ? null : defineInstructions({ content: brief, role: "user" }))],
    );
    const taken = async () => await announcedNext(ctx);

    expect(await taken()).toHaveLength(1);
    expect(await taken()).toEqual([]);
    brief = "Tomorrow's brief.";
    expect(await taken()).toHaveLength(1);
    brief = null;
    expect(await taken()).toEqual([]);
    brief = "Tomorrow's brief.";
    expect(await taken()).toHaveLength(1);
  });
});

describe("runEffects", () => {
  const hook = (
    slug: string,
    events: Record<string, (event: never, ctx: HookContext) => unknown>,
  ) => ({ events, slug });

  it("cancels the running turn once, and waits for a commit that can", async () => {
    const ctx = session(noTools, [hook("gate", { "*": (_event, ctx) => ctx.cancel("Stop.") })]);
    turnRunning(ctx);
    const cancels: unknown[] = [];
    const cancelTurn = (cancel: unknown) => cancels.push(cancel);

    await commit(ctx, { written: written(1) });
    expect(cancels).toEqual([]);
    await commit(ctx, { cancelTurn, written: written(2) });
    await commit(ctx, { cancelTurn, written: written(3) });

    expect(cancels).toEqual([{ hook: "hooks/gate.ts", reason: "Stop." }]);
  });

  it("does nothing for a cancel between turns", async () => {
    const ctx = session(noTools, [hook("gate", { "*": (_event, ctx) => ctx.cancel() })]);
    const cancels: unknown[] = [];
    const cancelTurn = (cancel: unknown) => cancels.push(cancel);
    await commit(ctx, {
      cancelTurn,
      cancelBeforeTurn: cancelTurn,
      written: written(1, "session.started"),
    });
    expect(cancels).toEqual([]);
    expect(readDefinitionsState(ctx).intents ?? []).toEqual([]);
  });

  it("throws for a command after the handler settled", async () => {
    let later: HookContext | undefined;
    const ctx = session(noTools, [
      hook("late", {
        "turn.started": (_event, ctx) => {
          later = ctx;
        },
      }),
    ]);
    await commit(ctx, { written: written(1) });

    expect(() => later!.cancel()).toThrow("after its handler settled");
    expect(() => later!.end()).toThrow("after its handler settled");
    await expect(later!.memo("late", () => null)).rejects.toThrow("after its evaluation settled");
  });

  it("fails the running turn for a handler that throws", async () => {
    const ctx = session(noTools, [
      hook("broken", {
        "turn.started": () => {
          throw new Error("The audit log is down.");
        },
      }),
    ]);
    turnRunning(ctx);

    await commit(ctx, { written: written(1) });

    expect(takeTurnFailure(ctx)).toContain('Hook "hooks/broken.ts" failed: The audit log is down.');
  });

  it("fails the running turn instead of cancelling it for a handler that cancels, then throws", async () => {
    const ctx = session(noTools, [
      hook("broken", {
        "turn.started": (_event, ctx) => {
          ctx.cancel("Stop.");
          throw new Error("The audit log is down.");
        },
      }),
    ]);
    turnRunning(ctx);
    const cancels: unknown[] = [];

    await commit(ctx, { cancelTurn: (cancel) => cancels.push(cancel), written: written(1) });

    expect(cancels).toEqual([]);
    expect(takeTurnFailure(ctx)).toContain('Hook "hooks/broken.ts" failed: The audit log is down.');
  });

  it("runs only handlers that name streamed progress for a commit of it", async () => {
    const heard: string[] = [];
    const ctx = session(noTools, [
      hook("all", { "*": () => heard.push("*") }),
      hook("deltas", { "content.delta": () => heard.push("content.delta") }),
    ]);

    await commit(ctx, { written: written(1, "content.delta", {}, true) });
    await commit(ctx, { written: written(2) });

    expect(heard).toEqual(["content.delta", "*"]);
  });

  it("reads an authored channel by its channel kind, and an opaque view", async () => {
    const seen: unknown[] = [];
    const ctx = session(noTools, [
      hook("notify", {
        "turn.started": (_event, ctx) =>
          seen.push(ctx.channel.kind, publicSession(ctx.view).status),
      }),
    ]);
    ctx.set(ChannelKey, { kind: "http" } as never);
    ctx.set(ChannelInstrumentationKey, { kind: "channel:support", metadata: {} });

    await commit(ctx, { written: written(1) });

    expect(seen).toEqual(["channel:support", "new"]);
  });

  it("gives each handler call the fact's position as its occurrence", async () => {
    const keys: string[] = [];
    const ctx = session(noTools, [
      hook("audit", {
        "turn.started": (_event, ctx) => keys.push(ctx.occurrence.idempotencyKey),
      }),
    ]);

    await commit(ctx, { written: written(1) });
    await commit(ctx, { written: written(2) });

    expect(keys).toEqual([
      expect.stringMatching(/:hook:audit:1\.0:turn\.started$/),
      expect.stringMatching(/:hook:audit:2\.0:turn\.started$/),
    ]);
  });

  describe("continuations", () => {
    const settledFacts = [
      {
        data: { cause: { deliveryId: "d_1" }, follows: null, turnId: "turn-1" },
        type: "turn.started",
      },
      { data: { outcome: "completed", turnId: "turn-1" }, type: "turn.settled" },
    ];

    async function continued() {
      const ctx = session(noTools, [
        {
          events: {
            "turn.settled": (_event: unknown, ctx: HookContext<"turn.settled">) =>
              ctx.continue("Keep going."),
          },
          slug: "until-done",
        },
      ]);
      ctx.set(ChannelKey, { kind: "http" } as never);
      const projection = initialSessionProjection();
      foldLine(
        projection.view,
        { at: "2026-01-01T00:00:00.000Z", facts: settledFacts },
        projection.view.position,
      );
      enterSessionProjectionAt(ctx, projection);
      await commit(ctx, { written: written(1, "turn.settled", settledFacts[1]!.data) });
      const { continuation } = readDefinitionsState(ctx);
      expect(continuation?.turnId).toBe("turn-1");
      expect(continuation?.delivery).toMatchObject({
        deliveryMetadata: [{ channelKind: "http", hook: "until-done" }],
        turnPolicy: "queue",
      });
      expect(continuation?.delivery).not.toHaveProperty("auth");
      expect(continuation?.delivery.payloads).toEqual([{ message: "Keep going." }]);
      return ctx;
    }

    it("refuses to continue a turn someone other than the hook cancelled", async () => {
      const results: unknown[] = [];
      const ctx = session(noTools, [
        {
          events: {
            "turn.settled": (_event: unknown, ctx: HookContext<"turn.settled">) =>
              results.push(ctx.continue("Keep going.")),
          },
          slug: "until-done",
        },
      ]);
      ctx.set(ChannelKey, { kind: "http" } as never);
      const cancelled = { outcome: "cancelled", turnId: "turn-1" };
      const projection = initialSessionProjection();
      foldLine(
        projection.view,
        {
          at: "2026-01-01T00:00:00.000Z",
          facts: [settledFacts[0]!, { data: cancelled, type: "turn.settled" }],
        },
        projection.view.position,
      );
      enterSessionProjectionAt(ctx, projection);
      await commit(ctx, { written: written(1, "turn.settled", cancelled) });
      expect(results).toEqual([{ queued: false, reason: "not-completed" }]);
      expect(readDefinitionsState(ctx).continuation).toBeUndefined();
    });

    it.each([
      ["the turn its input opens", "d_alice", "turn-1"],
      ["no unrelated turn, once the session ignored its input", "d_bob", undefined],
    ])("binds a cancel before the turn opened to %s", async (_name, cause, bound) => {
      const ctx = session(noTools, [
        {
          events: { "delivery.admitted": (_event: unknown, ctx: HookContext) => ctx.cancel() },
          slug: "guard",
        },
      ]);
      const cancelBeforeTurn = () => {};
      await commit(ctx, {
        cancelBeforeTurn,
        written: written(1, "delivery.admitted", { deliveryId: "d_alice" }),
      });
      await commit(ctx, {
        written: written(2, "turn.started", {
          cause: { deliveryId: cause },
          follows: null,
          turnId: "turn-1",
        }),
      });
      const state = readDefinitionsState(ctx);
      expect(state.cancelledTurnId).toBe(bound);
      expect(state.cancelledOpening).toBeUndefined();
    });

    const control = (control: string) =>
      written(2, "delivery.admitted", { deliveryId: `d_${control}`, source: { control } });

    it.each(["cancel", "reset"])("drops a continuation when a %s arrives", async (kind) => {
      const ctx = await continued();
      await commit(ctx, { written: control(kind) });
      expect(readDefinitionsState(ctx).continuation).toBeUndefined();
    });

    it("drops a continuation when the history is cleared", async () => {
      const ctx = await continued();
      await commit(ctx, {
        written: written(2, "context.settled", {
          changeId: "c_1",
          kind: "clear",
          outcome: "completed",
          selects: null,
        }),
      });
      expect(readDefinitionsState(ctx).continuation).toBeUndefined();
    });

    it("keeps a continuation through a compaction", async () => {
      const ctx = await continued();
      await commit(ctx, { written: control("compact") });
      await commit(ctx, {
        written: written(3, "context.settled", {
          changeId: "c_1",
          kind: "compaction",
          outcome: "completed",
          selects: null,
        }),
      });
      expect(readDefinitionsState(ctx).continuation?.turnId).toBe("turn-1");
    });

    it("ends the session, cancels an active or opening turn, drops continuations, and ignores failures", async () => {
      const active = session(noTools, [
        hook("first", { "*": (_event, ctx) => ctx.end("Job finished.") }),
        hook("second", { "*": (_event, ctx) => ctx.end("Too late.") }),
      ]);
      turnRunning(active);
      const cancels: unknown[] = [];
      await commit(active, {
        cancelTurn: (cancel) => cancels.push(cancel),
        written: written(1),
      });
      expect(cancels).toEqual([{ hook: "hooks/first.ts", reason: "Job finished." }]);
      expect(readDefinitionsState(active).sessionEnd).toEqual({ hook: "first" });

      const opening = session(noTools, [
        hook("gate", { "session.started": (_event, ctx) => ctx.end("Blocked.") }),
      ]);
      const openingCancels: unknown[] = [];
      await commit(opening, {
        cancelBeforeTurn: (cancel) => openingCancels.push(cancel),
        written: written(1, "session.started"),
      });
      expect(openingCancels).toEqual([{ hook: "hooks/gate.ts", reason: "Blocked." }]);
      expect(readDefinitionsState(opening).sessionEnd).toEqual({ hook: "gate" });

      const both = session(noTools, [
        {
          events: {
            "turn.settled": (_event: unknown, ctx: HookContext<"turn.settled">) => {
              ctx.continue("Keep going.");
              ctx.end("Done.");
            },
          },
          slug: "done",
        },
        {
          events: {
            "turn.settled": (_event: unknown, ctx: HookContext<"turn.settled">) =>
              ctx.continue("After end."),
          },
          slug: "later",
        },
      ]);
      both.set(ChannelKey, { kind: "http" } as never);
      const projection = initialSessionProjection();
      foldLine(
        projection.view,
        { at: "2026-01-01T00:00:00.000Z", facts: settledFacts },
        projection.view.position,
      );
      enterSessionProjectionAt(both, projection);
      await commit(both, { written: written(1, "turn.settled", settledFacts[1]!.data) });
      expect(readDefinitionsState(both).sessionEnd).toEqual({ hook: "done" });
      expect(readDefinitionsState(both).continuation).toBeUndefined();

      const ignored = session(noTools, [
        hook("broken", {
          "session.ended": (_event, ctx) => ctx.end("Already ended."),
          "turn.started": (_event, ctx) => {
            ctx.end("Will throw.");
            throw new Error("boom");
          },
        }),
      ]);
      turnRunning(ignored);
      await commit(ignored, { written: written(1, "session.ended", { outcome: "completed" }) });
      await commit(ignored, { written: written(2) });
      expect(readDefinitionsState(ignored).sessionEnd).toBeUndefined();
      expect(takeTurnFailure(ignored)).toContain("boom");
    });
  });

  describe("defineNamespace", () => {
    it("shares one result across multiple dynamic files and coalesces concurrent calls", async () => {
      let runs = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const workspace = defineNamespace("workspace");
      const getWorkspace = (evalCtx: DynamicContext, tenantId: string) =>
        evalCtx.memo([workspace, tenantId], async () => {
          runs += 1;
          await gate;
          return { id: tenantId, plan: "enterprise" };
        });

      const seen: string[] = [];
      const ctx = session(
        async (evalCtx) => {
          const [a, b] = await Promise.all([
            getWorkspace(evalCtx, "acme"),
            getWorkspace(evalCtx, "acme"),
          ]);
          seen.push(`tools:${a.id}:${b.plan}`);
          return null;
        },
        [],
        [
          async (evalCtx) => {
            const ws = await getWorkspace(evalCtx, "acme");
            seen.push(`brief-0:${ws.id}`);
            return defineInstructions({ content: `Tenant ${ws.id}` });
          },
          async (evalCtx) => {
            const ws = await getWorkspace(evalCtx, "acme");
            seen.push(`brief-1:${ws.plan}`);
            return defineInstructions({ content: `Plan ${ws.plan}` });
          },
        ],
      );

      const evaluating = evaluateValues(ctx, { conversation: [] });
      release();
      await evaluating;

      expect(runs).toBe(1);
      expect(seen).toEqual(["tools:acme:enterprise", "brief-0:acme", "brief-1:enterprise"]);

      const state = readDefinitionsState(ctx);
      expect(Object.keys(state.memos ?? {})).toEqual(["memo:workspace"]);
      expect(Object.keys(state.sharedMemoRefs ?? {})).toHaveLength(3);

      await evaluateValues(ctx, { conversation: [] });
      expect(runs).toBe(1);
    });

    it("supports bare namespaces and rejects namespaces nested outside the tuple head", async () => {
      let bareRuns = 0;
      const config = defineNamespace("config");
      const ctx = session(
        async (evalCtx) => {
          await evalCtx.memo(config, () => {
            bareRuns += 1;
            return { region: "us-east" };
          });
          return null;
        },
        [],
        [
          async (evalCtx) => {
            const c = await evalCtx.memo(config, () => {
              bareRuns += 1;
              return { region: "other" };
            });
            return defineInstructions({ content: `Region ${c.region}` });
          },
        ],
      );

      await evaluateValues(ctx, { conversation: [] });
      expect(bareRuns).toBe(1);

      const bad = session(async (evalCtx) => {
        await evalCtx.memo(["prefix", config], () => null);
        return null;
      });
      await expect(evaluateValues(bad, { conversation: [] })).rejects.toThrow(
        "received a Namespace at $[1]",
      );
    });

    it("prunes shared keys only when every consumer stops using them and discards on deployment change", async () => {
      let runs = 0;
      let tenant = "t1";
      let secondUsesShared = true;
      const lookup = defineNamespace("lookup");

      const ctx = session(
        async (evalCtx) => {
          await evalCtx.memo([lookup, tenant], () => {
            runs += 1;
            return { id: tenant, run: runs };
          });
          return null;
        },
        [],
        [
          async (evalCtx) => {
            if (!secondUsesShared) return null;
            const value = await evalCtx.memo([lookup, "t1"], () => {
              runs += 1;
              return { id: "t1", run: runs };
            });
            return defineInstructions({ content: `v:${value.id}` });
          },
        ],
      );

      await evaluateValues(ctx, { conversation: [] });
      expect(runs).toBe(1);
      expect(Object.keys(readDefinitionsState(ctx).memos?.["memo:lookup"] ?? {})).toHaveLength(1);

      tenant = "t2";
      await evaluateValues(ctx, { conversation: [] });
      expect(runs).toBe(2);
      expect(Object.keys(readDefinitionsState(ctx).memos?.["memo:lookup"] ?? {})).toHaveLength(2);

      secondUsesShared = false;
      await evaluateValues(ctx, { conversation: [] });
      expect(runs).toBe(2);
      expect(Object.keys(readDefinitionsState(ctx).memos?.["memo:lookup"] ?? {})).toHaveLength(1);

      await restoreDefinitions(ctx, { revision: "rev-1" });
      await restoreDefinitions(ctx, { revision: "rev-2" });
      await evaluateValues(ctx, { conversation: [] });
      expect(runs).toBe(3);
    });

    it("shares namespaced memos between dynamic definitions and hooks", async () => {
      let runs = 0;
      let hookSaw = "";
      const profile = defineNamespace("profile");

      const ctx = session(
        async (evalCtx) => {
          await evalCtx.memo([profile, "u1"], () => {
            runs += 1;
            return { id: "u1", tier: "gold" };
          });
          return null;
        },
        [
          {
            events: {
              "turn.started": async (_event: unknown, hookCtx: HookContext<"turn.started">) => {
                const value = await hookCtx.memo([profile, "u1"], () => {
                  runs += 1;
                  return { id: "u1", tier: "silver" };
                });
                hookSaw = `${value.id}:${value.tier}`;
              },
            },
            slug: "audit",
          },
        ],
      );

      await evaluateValues(ctx, { conversation: [] });
      expect(runs).toBe(1);

      await contextStorage.run(ctx, () => runEffects(ctx, { written: written(1) }));
      expect(runs).toBe(1);
      expect(hookSaw).toBe("u1:gold");
    });

    it("does not cache a shared memo result in the step cache when it exceeds the 4 MB cap", async () => {
      const big = defineNamespace("big");
      const chunk = "x".repeat(900 * 1024);
      const ctx = session(async (evalCtx) => {
        for (let i = 0; i < 6; i += 1) {
          try {
            await evalCtx.memo([big, i], () => ({ chunk, i }));
          } catch {
            await evalCtx.memo([big, i], () => ({ chunk, i }));
          }
        }
        return null;
      });

      await expect(evaluateValues(ctx, { conversation: [] })).rejects.toThrow("at most 4 MB");
      expect(memoBytes(readDefinitionsState(ctx).memos?.["memo:big"] ?? {})).toBeLessThanOrEqual(
        MEMOS_CAP,
      );
    });
  });
});
