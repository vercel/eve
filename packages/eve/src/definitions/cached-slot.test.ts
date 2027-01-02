import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { ModelMessage } from "ai";
import { sessionHarness } from "#definitions/agent.js";
import {
  DefinitionFailedError,
  resolveStep,
  stackOf,
  stepCatalog,
  stepModel,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { defineMemory } from "#public/memory/index.js";
import { defineHarness } from "#shared/harness-definition.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import {
  ChannelInstrumentationKey,
  HistoryStateKey,
  SessionIdKey,
  SessionKey,
} from "#context/keys.js";
import { resolveApprovalPolicy, type ApprovalContext } from "#approval/definition.js";
import { evaluateApproval, type ApprovalMemory } from "#approval/evaluation.js";
import type { ApprovalDecision } from "#approval/status.js";
import { session as publicSession } from "#protocol/session-projection/public-view.js";
import { once } from "#tools/approval/policies.js";
import { z } from "zod";
import type { DynamicContext } from "#dynamic/definition.js";
import {
  enterSessionProjection,
  enterSessionProjectionAt,
} from "#harness/session-machine/current.js";
import { captureLogRecords } from "#testing/log-records.js";
import {
  assertFailFastCancellation,
  extractCausalDag,
  VirtualClock,
} from "#testing/perf-invariants.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { foldLine } from "#protocol/session-projection/fold.js";
import type { HookContext } from "#definitions/authoring/hook.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineDynamic } from "#dynamic/definition.js";
import { sessionAgentFromConfig } from "#hosts/runtime/lower-agent-config.js";
import { toPublicTools } from "#definitions/harness/context.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { defineTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";
import { runApprovedCalls } from "#execution/hitl/approved-calls.js";
import { takeTurnFailure } from "#runtime-stack/hooks.js";
import {
  announcedNext as announcedWithHarness,
  beforeModelCall,
  definitionHarnessOf,
  definitionSession,
  dynamicTools as dynamicToolsWithHarness,
} from "#runtime-stack/stack.fixtures.js";
import {
  DefinitionsStateKey,
  MEMOS_CAP,
  digestOf,
  dynamicConnectionVersions,
  dynamicLayer,
  evaluateDynamic,
  forgetSessionLive,
  memoBytes,
  readDefinitionsState,
  slotsOf,
  withDefinitionsStateBatch,
  writeDefinitionsState,
} from "#definitions/cached-slot.js";
import * as frameModule from "#definitions/frame.js";
import { dynamicInstructionsLayer } from "#execution/instructions/layer.js";
import {
  installStack,
  restoreStack as restoreDefinitions,
  runEffects,
} from "#runtime-stack/runtime-effects.js";
import { toolLayerFor } from "#runtime-stack/tools.js";
import * as jsonModule from "#shared/json.js";

setFlagsFromString("--expose_gc");
const gc = runInNewContext("gc") as () => void;

async function collected(ref: WeakRef<object>): Promise<boolean> {
  for (let attempt = 0; attempt < 50 && ref.deref() !== undefined; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
  return ref.deref() === undefined;
}

const user = (content: string): ModelMessage => ({ content, role: "user" });

function freshProcess(ctx: ContextContainer): ContextContainer {
  const sid = ctx.get(SessionIdKey);
  if (sid !== undefined) forgetSessionLive(sid);
  const next = new ContextContainer();
  for (const [key, value] of ctx.entries()) next.set(key, value);
  const agent = ctx.get(SessionAgentKey);
  if (agent !== undefined) next.setVirtualContext(SessionAgentKey, agent);
  const sess = ctx.get(SessionKey);
  if (sess !== undefined) next.setVirtualContext(SessionKey, sess);
  enterSessionProjection(next, undefined);
  return next;
}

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
  const hookMap = Object.fromEntries(hooks.map((hook) => [hook.slug, { events: hook.events }]));
  const instrMap = Object.fromEntries(
    instructions.map((fn, index) => [`brief-${index}`, defineDynamic(fn as never)]),
  );
  ctx.set(
    SessionAgentKey,
    sessionAgentFromConfig({
      ...(Object.keys(hookMap).length > 0 && { hooks: hookMap as never }),
      id: "agent",
      ...(Object.keys(instrMap).length > 0 && { instructions: instrMap as never }),
      model: "openai/gpt-5.4",
      name: "agent",
      tools: { count: defineDynamic(evaluate as never) as never },
    }),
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
  const harness = await sessionHarness(ctx);
  return await contextStorage.run(ctx, async () => {
    const activeHarness = harness ?? (await sessionHarness(ctx));
    return (
      await resolveStep(
        {
          config: { harness: activeHarness },
          ctx,
          finalReplyOnly: false,
          session: { rootSessionId: ctx.get(SessionIdKey) ?? "" },
        },
        { evaluate: { conversation } },
      )
    ).turnContext;
  });
}

async function announcedNext(ctx: ContextContainer) {
  return await announcedWithHarness(ctx, definitionHarnessOf(ctx) ?? (await sessionHarness(ctx)));
}

async function dynamicTools(ctx: ContextContainer) {
  return await dynamicToolsWithHarness(
    ctx,
    definitionHarnessOf(ctx) ?? (await sessionHarness(ctx)),
  );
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
    const cold = freshProcess(ctx);
    expect(await dynamicTools(cold)).toEqual([]);
    await contextStorage.run(cold, () =>
      restoreDefinitions(cold, { conversation: [user("a"), user("b")] }),
    );

    expect(runs).toEqual([2]);
    expect(evaluations).toEqual([2, 2]);
    expect((await dynamicTools(cold)).map((tool) => tool.description)).toEqual(["Count 2."]);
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
    const cold = freshProcess(ctx);
    await contextStorage.run(cold, () => restoreDefinitions(cold));
    const rebuilt = (await dynamicTools(cold))[0]!;
    const result = await runApprovedCalls({
      ctx: cold,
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
    "only reuses held harness model under the same %s",
    async (change) => {
      const ctx = session(noTools);
      turnRunning(ctx);
      let currentHarness!: HarnessStack;
      const step = () => ({
        config: { harness: currentHarness },
        ctx,
        finalReplyOnly: false,
        session: { history: [], rootSessionId: ctx.require(SessionIdKey) },
      });
      const deploy = (reasoning: "low" | "high", extraLayer = false) => {
        const policy = defineHarness({
          model: async (_ctx, below) => {
            const model = await below();
            return typeof model === "string" ? { model, reasoning } : model;
          },
        });
        const { harness } = createCoreAgent({
          harness: extraLayer
            ? defineHarness([defineHarness({ instructions: "New policy." }), policy])
            : policy,
          model: "openai/gpt-5.4",
        });
        currentHarness = harness;
        ctx.set(SessionAgentKey, { harness: async () => harness } as never);
      };
      const restore = (revision: string) =>
        restoreDefinitions(ctx, { restoreLive: false, revision });
      const held = async () => ({
        reasoning: (await stepModel(step()))?.reference.reasoning,
      });

      deploy("low");
      await restore("r1");
      await beforeCall(ctx);
      deploy("low");
      await restore("r1");
      expect(await held()).toEqual({ reasoning: "low" });

      deploy("high", change === "stack shape");
      if (change === "deployment revision") await restore("r2");
      expect(await held()).toEqual({ reasoning: undefined });
      await beforeCall(ctx);
      expect(await held()).toEqual({ reasoning: "high" });
    },
  );

  it("drops the slot of a definition a new deployment removed", async () => {
    const policy: Evaluate = () => defineInstructions({ content: "Policy." });
    const ctx = session(counted([]), [], [policy]);
    await beforeCall(ctx, [user("a")]);
    expect(slotsOf(ctx, "instructions")).toHaveLength(1);

    const current = ctx.require(SessionAgentKey);
    const { instructions: _dropped, ...restConfig } = current.config!;
    ctx.set(SessionAgentKey, sessionAgentFromConfig(restConfig));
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

    const current = ctx.require(SessionAgentKey);
    const { instructions: _dropped, ...restConfig } = current.config!;
    ctx.set(SessionAgentKey, sessionAgentFromConfig(restConfig));
    const cold = freshProcess(ctx);
    await contextStorage.run(cold, () =>
      restoreDefinitions(cold, {
        conversation: [user("a"), user("b")],
        restoreLive: false,
        revision: "r2",
      }),
    );

    expect(slotsOf(cold, "instructions")).toEqual([]);
    expect(readDefinitionsState(cold).revision).toBe("r2");
    expect(seen).toEqual([2]);

    const catalog = await contextStorage.run(cold, async () =>
      stepCatalog({
        config: { harness: await sessionHarness(cold) },
        ctx: cold,
        finalReplyOnly: false,
        session: { history: [user("a"), user("b")], rootSessionId: cold.get(SessionIdKey)! },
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
});

describe("live caching and metadataOnly", () => {
  it("reuses cached schemas, hoisted tools and connections, DefinitionsState slots, and skips unchanged installs", async () => {
    let schemaEmits = 0;
    const hoistedSchema = {
      "~standard": {
        jsonSchema: {
          input: () => {
            schemaEmits += 1;
            return { properties: { q: { type: "string" } }, type: "object" };
          },
          output: () => ({ type: "object" }),
        },
        validate: (value: unknown) => ({ value }),
        vendor: "test",
        version: 1 as const,
      },
    };
    const hoistedTool = defineTool({
      description: "Hoisted lookup.",
      execute: async () => ({ ok: true }),
      inputSchema: hoistedSchema,
    });
    const hoistedConnection = defineMcpClientConnection({
      description: "Hoisted Linear.",
      url: "https://linear.example",
    });

    const { ctx, registry } = definitionSession({
      connections: [{ evaluate: () => hoistedConnection, slug: "linear" }],
      tools: [
        {
          evaluate: async (dynCtx) => {
            const enabled = await dynCtx.memo("gate", () => true);
            return enabled ? hoistedTool : null;
          },
          slug: "lookup",
        },
      ],
    });

    await beforeModelCall(ctx);
    const stateAfterStep1 = readDefinitionsState(ctx);
    const connAfterStep1 = registry.getConnections()[0];
    expect(schemaEmits).toBe(1);

    await beforeModelCall(ctx);
    expect(schemaEmits).toBe(1);
    expect(registry.getConnections()[0]).toBe(connAfterStep1);
    expect(readDefinitionsState(ctx)).toBe(stateAfterStep1);

    let installRuns = 0;
    const installLayer = dynamicLayer(
      {
        id: "tool::custom",
        install: async () => {
          installRuns += 1;
        },
        label: "tools/custom.ts",
      },
      () => ({ live: { ok: true }, value: { name: "custom" } }),
      { tools: (lower) => lower },
    );
    const installCtx = new ContextContainer();
    installCtx.set(SessionIdKey, `session-install-${Math.random()}`);
    installCtx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: installCtx.get(SessionIdKey),
    } as never);
    enterSessionProjection(installCtx, undefined);
    const step = {
      config: { harness: { activeStages: 0, layers: [installLayer], naked: false } },
      ctx: installCtx,
      finalReplyOnly: false,
      session: { rootSessionId: installCtx.get(SessionIdKey)! },
    };

    await contextStorage.run(installCtx, () =>
      resolveStep(step, { evaluate: { conversation: [] } }),
    );
    await contextStorage.run(installCtx, () =>
      resolveStep(step, { evaluate: { conversation: [] } }),
    );
    expect(installRuns).toBe(1);
    const coldInstall = freshProcess(installCtx);
    await contextStorage.run(coldInstall, () =>
      resolveStep({ ...step, ctx: coldInstall }, { evaluate: { conversation: [] } }),
    );
    expect(installRuns).toBe(2);
  });

  it("reads tool and connection metadata without rebuilding live dynamic functions under metadataOnly", async () => {
    let toolRuns = 0;
    let connRuns = 0;
    const backgroundRun = Object.assign(async () => ({ ok: true }), {
      workflowId: "workflow//./tools/deploy//task",
    });
    const { ctx, harness } = definitionSession({
      connections: [
        {
          evaluate: () => {
            connRuns += 1;
            return defineMcpClientConnection({
              description: "Linear workspace.",
              url: "https://linear.example",
            });
          },
          slug: "linear",
        },
      ],
      tools: [
        {
          evaluate: () => {
            toolRuns += 1;
            return {
              billing: defineTool({
                availableInSubagents: false,
                deferred: true,
                description: "Inspect billing.",
                execute: async () => null,
                inputSchema: {},
              }),
              deploy: defineWorkflowTool({
                description: "Deploy release.",
                inputSchema: {},
                task: backgroundRun,
              }),
            };
          },
          slug: "billing",
        },
      ],
    });

    await beforeModelCall(ctx);
    expect([toolRuns, connRuns]).toEqual([1, 1]);
    const cold = freshProcess(ctx);
    const draft = await contextStorage.run(
      cold,
      async () =>
        (
          await resolveStep(
            {
              config: { harness },
              ctx: cold,
              finalReplyOnly: false,
              session: { rootSessionId: undefined },
            },
            { metadataOnly: true },
          )
        ).draft,
    );
    const table = await contextStorage.run(cold, () => draft.tools());
    const tools = toPublicTools(table);

    expect([toolRuns, connRuns]).toEqual([1, 1]);
    expect(tools.billing).toEqual({
      description: "Inspect billing.",
      name: "billing",
      source: "tool::billing",
      visibility: "deferred",
    });
    expect(tools.linear).toEqual({
      description: "Linear workspace.",
      name: "linear",
      source: "connection:linear",
      visibility: "deferred",
    });
    expect(table.entries.get("billing")?.definition.availableInSubagents).toBe(false);
    expect(tools.eve__task_wait).toBeUndefined();
    expect(tools.eve__task_cancel).toBeUndefined();

    const subagentDraft = await contextStorage.run(
      cold,
      async () =>
        (
          await resolveStep(
            {
              config: { harness },
              ctx: cold,
              finalReplyOnly: false,
              session: { rootSessionId: "root-session" },
            },
            { metadataOnly: true },
          )
        ).draft,
    );
    const subagentTable = await contextStorage.run(cold, () => subagentDraft.tools());
    expect(subagentTable.catalog?.get("billing")).toBeUndefined();
    expect(subagentTable.catalog?.get("deploy")).toBeDefined();
  });

  it("evaluates dynamic connections and tools concurrently while preserving connection-before-tool validation", async () => {
    const started: string[] = [];
    const allStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let moved = false;

    const enter = async (label: string) => {
      started.push(label);
      if (started.length === 4) allStarted.resolve();
      await release.promise;
    };

    const { ctx, registry } = definitionSession({
      connections: [
        {
          evaluate: async () => {
            await enter("conn:first");
            return {
              [moved ? "jira" : "linear"]: defineMcpClientConnection({
                description: "First.",
                url: "https://first.example",
              }),
            };
          },
          slug: "first",
        },
        {
          evaluate: async () => {
            await enter("conn:second");
            return {
              github: defineMcpClientConnection({
                description: "Second.",
                url: "https://second.example",
              }),
            };
          },
          slug: "second",
        },
      ],
      tools: [
        {
          evaluate: async () => {
            await enter("tool:alpha");
            return moved
              ? { linear__search: countTool("released") }
              : { shared: countTool("first") };
          },
          slug: "alpha",
        },
        {
          evaluate: async () => {
            await enter("tool:beta");
            return { shared: countTool("second") };
          },
          slug: "beta",
        },
      ],
    });

    const pending = beforeModelCall(ctx);
    await allStarted.promise;
    expect(started).toEqual(["conn:first", "conn:second", "tool:alpha", "tool:beta"]);
    release.resolve();
    await pending;

    expect(registry.getConnections().map(({ connectionName }) => connectionName)).toEqual([
      "linear",
      "github",
    ]);
    expect((await dynamicTools(ctx)).map((t) => [t.name, t.description])).toEqual([
      ["shared", "Count first."],
    ]);

    moved = true;
    await beforeModelCall(ctx);
    expect(registry.getConnections().map(({ connectionName }) => connectionName)).toEqual([
      "jira",
      "github",
    ]);
    expect((await dynamicTools(ctx)).map((t) => t.name)).toEqual(["linear__search", "shared"]);
  });

  it("waits for concurrent tool siblings to settle, throws the first failure in definition order, and skips committing later siblings", async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    const thirdGate = Promise.withResolvers<void>();
    let thirdSignal: AbortSignal | undefined;
    const thirdTool = countTool("third");

    const { ctx } = definitionSession({
      tools: [
        { evaluate: () => first.promise, slug: "first" },
        {
          evaluate: async (dynCtx) => {
            await dynCtx.memo("second_memo", () => "saved");
            return await second.promise;
          },
          slug: "second",
        },
        {
          evaluate: async (dynCtx) => {
            await dynCtx.memo("third_memo", async ({ abortSignal }) => {
              thirdSignal = abortSignal;
              await thirdGate.promise;
              return "late";
            });
            return { third_only: thirdTool };
          },
          slug: "third",
        },
      ],
    });

    const pending = beforeModelCall(ctx);
    second.reject(new Error("second failed first in time"));
    first.reject(new Error("first failed in definition order"));
    await expect(pending).rejects.toThrow("first failed in definition order");
    expect(thirdSignal?.aborted).toBe(true);

    thirdGate.resolve();
    await new Promise<void>((r) => setImmediate(r));
    expect(slotsOf(ctx, "tool")).toEqual([]);
    expect(readDefinitionsState(ctx).memos).toBeUndefined();
    expect(await dynamicTools(ctx)).toEqual([]);
  });

  it("does not deadlock when an outer dynamic sibling awaits ctx.abortSignal while an inner sibling throws", async () => {
    const inner = Promise.withResolvers<unknown>();
    let outerAborted = false;
    const { ctx } = definitionSession({
      tools: [
        { evaluate: () => inner.promise, slug: "inner" },
        {
          evaluate: async (dynCtx) => {
            await dynCtx.memo(
              "outer_wait",
              ({ abortSignal }) =>
                new Promise<string>((_resolve, reject) => {
                  abortSignal.addEventListener(
                    "abort",
                    () => {
                      outerAborted = true;
                      reject(abortSignal.reason ?? new Error("aborted"));
                    },
                    { once: true },
                  );
                }),
            );
            return {};
          },
          slug: "outer",
        },
      ],
    });

    const pending = beforeModelCall(ctx);
    await new Promise<void>((r) => setImmediate(r));
    inner.reject(new Error("inner-boom"));
    await expect(pending).rejects.toThrow("inner-boom");
    expect(outerAborted).toBe(true);
    expect(slotsOf(ctx, "tool")).toEqual([]);
  });

  it("overlaps dynamic instructions with memory recalls concurrently and skips inner dynamic tools when outer harness omits below()", async () => {
    const started: string[] = [];
    const gate = Promise.withResolvers<void>();
    const enter = async (label: string) => {
      started.push(label);
      if (started.length === 4) gate.resolve();
      await gate.promise;
    };

    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, `session-concurrent-${Math.random()}`);
    ctx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: ctx.get(SessionIdKey),
    } as never);
    const memorySlot = (slot: string, withCompactionCapture = false) => ({
      ...defineMemory({
        namespace: `test-${slot}`,
        provider: {
          ...(withCompactionCapture && {
            capture: { "compaction.requested": async () => {} },
          }),
          recall: {
            "turn.started": async () => {
              await enter(`memory:${slot}`);
              return { messages: [{ content: `Recalled ${slot}.`, id: slot }] };
            },
          },
        },
        scope: "test",
      }),
      exportName: "default",
      kind: "memory" as const,
      logicalPath: `memory/${slot}.ts`,
      slot,
      sourceId: `memory/${slot}.ts`,
      sourceKind: "module" as const,
    });
    ctx.set(
      SessionAgentKey,
      sessionAgentFromConfig({
        id: "agent",
        instructions: {
          first: defineDynamic(async () => {
            await enter("instructions:first");
            return defineInstructions({ content: "First." });
          }),
          second: defineDynamic(async () => {
            await enter("instructions:second");
            return defineInstructions({ content: "Second." });
          }),
        },
        memory: {
          personal: memorySlot("personal"),
          team: memorySlot("team", true),
        } as never,
        model: "openai/gpt-5.4",
        name: "agent",
      }),
    );
    turnRunning(ctx);
    await runEffects(ctx, { written: written(1, "turn.started", { turnId: "turn-1" }) });
    await beforeCall(ctx, [user("hi")]);

    expect(started.filter((entry) => entry.startsWith("instructions:"))).toEqual([
      "instructions:first",
      "instructions:second",
    ]);
    expect(started.filter((entry) => entry.startsWith("memory:"))).toEqual([
      "memory:personal",
      "memory:team",
    ]);

    let innerRan = 0;
    const overridden = definitionSession({
      tools: [
        {
          evaluate: () => {
            innerRan += 1;
            return countTool("inner");
          },
          slug: "inner",
        },
      ],
    });
    const override = stackOf([
      { harness: defineHarness({ selectTools: () => ({}) }), label: "override" },
    ]);
    const harness: HarnessStack = {
      ...overridden.harness,
      activeStages: (overridden.harness.activeStages ?? 0) | (override.activeStages ?? 0),
      layers: [...override.layers, ...overridden.harness.layers],
    };
    await contextStorage.run(overridden.ctx, () =>
      resolveStep(
        {
          config: { harness },
          ctx: overridden.ctx,
          finalReplyOnly: false,
          session: { rootSessionId: overridden.ctx.get(SessionIdKey)! },
        },
        { evaluate: { conversation: [] } },
      ),
    );
    expect(innerRan).toBe(0);
  });

  it("deduplicates in-flight memory recall, respects outer turnContext overrides, and fails fast on instruction errors", async () => {
    const makeMemorySlot = (
      recall: (ctx: { readonly abortSignal: AbortSignal }) => Promise<{
        messages: { content: string; id: string }[];
      }>,
    ) => ({
      ...defineMemory({
        namespace: "test-dedup",
        provider: { recall: { "turn.started": recall } },
        scope: "test",
      }),
      exportName: "default",
      kind: "memory" as const,
      logicalPath: "memory/notes.ts",
      slot: "notes",
      sourceId: "memory/notes.ts",
      sourceKind: "module" as const,
    });

    let slowRecallCalls = 0;
    const recallStarted = Promise.withResolvers<void>();
    const instructionsDone = Promise.withResolvers<void>();
    const releaseRecall = Promise.withResolvers<void>();
    const slowCtx = new ContextContainer();
    slowCtx.set(SessionIdKey, `session-slow-recall-${Math.random()}`);
    slowCtx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: slowCtx.get(SessionIdKey),
    } as never);
    slowCtx.set(
      SessionAgentKey,
      sessionAgentFromConfig({
        id: "agent",
        instructions: {
          fast: defineDynamic(async () => {
            await recallStarted.promise;
            instructionsDone.resolve();
            return defineInstructions({ content: "Fast." });
          }),
        },
        memory: {
          notes: makeMemorySlot(async () => {
            slowRecallCalls += 1;
            recallStarted.resolve();
            await releaseRecall.promise;
            return { messages: [{ content: "Slow recall.", id: "n1" }] };
          }),
        } as never,
        model: "openai/gpt-5.4",
        name: "agent",
      }),
    );
    turnRunning(slowCtx);
    await runEffects(slowCtx, { written: written(1, "turn.started", { turnId: "turn-1" }) });
    const slowStep = beforeCall(slowCtx, [user("hi")]);
    await instructionsDone.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRecall.resolve();
    await slowStep;
    expect(slowRecallCalls).toBe(1);

    let skippedRecallCalls = 0;
    const overrideCtx = new ContextContainer();
    overrideCtx.set(SessionIdKey, `session-override-recall-${Math.random()}`);
    overrideCtx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: overrideCtx.get(SessionIdKey),
    } as never);
    overrideCtx.set(
      SessionAgentKey,
      sessionAgentFromConfig({
        harness: defineHarness({ turnContext: () => [] }),
        id: "agent",
        instructions: {
          policy: defineDynamic(async () => defineInstructions({ content: "Policy." })),
        },
        memory: {
          notes: makeMemorySlot(async () => {
            skippedRecallCalls += 1;
            return { messages: [{ content: "Should not run.", id: "n0" }] };
          }),
        } as never,
        model: "openai/gpt-5.4",
        name: "agent",
      }),
    );
    turnRunning(overrideCtx);
    await runEffects(overrideCtx, { written: written(1, "turn.started", { turnId: "turn-1" }) });
    await beforeCall(overrideCtx, [user("hi")]);
    expect(skippedRecallCalls).toBe(0);

    let failedRecallCalls = 0;
    const recallFailed = Promise.withResolvers<void>();
    const failCtx = new ContextContainer();
    failCtx.set(SessionIdKey, `session-fail-recall-${Math.random()}`);
    failCtx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: failCtx.get(SessionIdKey),
    } as never);
    failCtx.set(
      SessionAgentKey,
      sessionAgentFromConfig({
        id: "agent",
        instructions: {
          slow: defineDynamic(async () => {
            await recallFailed.promise;
            await Promise.resolve();
            return defineInstructions({ content: "Slow." });
          }),
        },
        memory: {
          notes: makeMemorySlot(async () => {
            failedRecallCalls += 1;
            recallFailed.resolve();
            throw new Error("recall boom");
          }),
        } as never,
        model: "openai/gpt-5.4",
        name: "agent",
      }),
    );
    turnRunning(failCtx);
    await runEffects(failCtx, { written: written(1, "turn.started", { turnId: "turn-1" }) });
    await expect(beforeCall(failCtx, [user("hi")])).rejects.toThrow(DefinitionFailedError);
    expect(failedRecallCalls).toBe(1);

    let cleanupRecallCalls = 0;
    let failInstructions = true;
    let hungRecallSignal: AbortSignal | undefined;
    const cleanupCtx = new ContextContainer();
    cleanupCtx.set(SessionIdKey, `session-cleanup-recall-${Math.random()}`);
    cleanupCtx.set(SessionKey, {
      auth: { current: null, initiator: null },
      sessionId: cleanupCtx.get(SessionIdKey),
    } as never);
    cleanupCtx.set(
      SessionAgentKey,
      sessionAgentFromConfig({
        id: "agent",
        instructions: {
          flaky: defineDynamic(async () => {
            if (failInstructions) throw new Error("instructions boom");
            return defineInstructions({ content: "Recovered." });
          }),
        },
        memory: {
          notes: makeMemorySlot(async ({ abortSignal }) => {
            cleanupRecallCalls += 1;
            if (cleanupRecallCalls === 1) {
              hungRecallSignal = abortSignal;
              return await new Promise<never>(() => {});
            }
            return { messages: [{ content: "Recovered recall.", id: "n2" }] };
          }),
        } as never,
        model: "openai/gpt-5.4",
        name: "agent",
      }),
    );
    turnRunning(cleanupCtx);
    await runEffects(cleanupCtx, { written: written(1, "turn.started", { turnId: "turn-1" }) });
    await expect(beforeCall(cleanupCtx, [user("hi")])).rejects.toThrow(DefinitionFailedError);
    expect(cleanupRecallCalls).toBe(1);
    expect(hungRecallSignal?.aborted).toBe(true);
    failInstructions = false;
    await beforeCall(cleanupCtx, [user("hi")]);
    expect(cleanupRecallCalls).toBe(2);
  });

  it("keeps unchanged sibling tool and connection versions stable and preserves first-wins connection versions", async () => {
    let siblingVariant = "v1";
    const { ctx } = definitionSession({
      connections: [
        {
          evaluate: () => ({
            linear: defineMcpClientConnection({
              description: "Linear.",
              url: "https://linear.example",
            }),
            other: defineMcpClientConnection({
              description: `Other ${siblingVariant}.`,
              url: `https://other-${siblingVariant}.example`,
            }),
          }),
          slug: "primary",
        },
      ],
      tools: [
        {
          evaluate: () => ({
            a: countTool("stable"),
            b: countTool(siblingVariant),
          }),
          slug: "pair",
        },
      ],
    });

    await beforeModelCall(ctx);
    const beforeTools = new Map((await dynamicTools(ctx)).map((t) => [t.name, t.version]));
    const beforeConns = dynamicConnectionVersions(ctx);

    siblingVariant = "v2";
    await beforeModelCall(ctx);
    const afterTools = new Map((await dynamicTools(ctx)).map((t) => [t.name, t.version]));
    const afterConns = dynamicConnectionVersions(ctx);

    expect(afterTools.get("a")).toBe(beforeTools.get("a"));
    expect(afterTools.get("b")).not.toBe(beforeTools.get("b"));
    expect(afterConns.get("linear")).toBe(beforeConns.get("linear"));
    expect(afterConns.get("other")).not.toBe(beforeConns.get("other"));
    expect(afterConns.get("linear")).not.toBe(afterConns.get("other"));

    const colliding = new ContextContainer();
    const state = readDefinitionsState(ctx);
    const primary = state.slots!["connection::primary"]!;
    writeDefinitionsState(colliding, {
      ...state,
      slots: {
        "connection::primary": primary,
        "connection::shadow": {
          ...primary,
          value: [{ name: "linear", url: "https://shadow.example" }],
        },
        "connection::nonarray": { ...primary, value: { name: "ignored" } },
      },
    });
    const collided = dynamicConnectionVersions(colliding);
    expect(collided.get("linear")).toBe(afterConns.get("linear"));
    expect(collided.has("ignored")).toBe(false);
  });

  it("discards saved memos when a successful run uses none, merges memos on ephemeral model switches, and reuses held model and warm live values across steps", async () => {
    let useMemo = true;
    let memoLoads = 0;
    const ctx = session(async (dynCtx) => {
      if (useMemo) {
        const v = await dynCtx.memo("config", () => ++memoLoads);
        return countTool(`m${v}`);
      }
      return countTool("none");
    });

    await beforeCall(ctx, [user("1")]);
    expect(memoLoads).toBe(1);
    expect(readDefinitionsState(ctx).memos).toBeDefined();

    useMemo = false;
    await beforeCall(ctx, [user("2")]);
    expect(readDefinitionsState(ctx).memos).toBeUndefined();

    useMemo = true;
    await beforeCall(ctx, [user("3")]);
    expect(memoLoads).toBe(2);

    const nextStep = new ContextContainer();
    for (const [k, v] of ctx.entries()) nextStep.set(k, v);
    nextStep.setVirtualContext(SessionAgentKey, ctx.get(SessionAgentKey)!);
    nextStep.setVirtualContext(SessionKey, ctx.get(SessionKey)!);
    enterSessionProjection(nextStep, undefined);
    expect((await dynamicTools(nextStep)).map((t) => t.name)).toEqual(["count"]);

    let modelCalls = 0;
    let ephemeralLoads = 0;
    const modelCtx = session(async (dynCtx) => {
      const m = dynCtx.model.id;
      const tag = await dynCtx.memo(`m:${m}`, () => `${m}:${++ephemeralLoads}`);
      return countTool(tag);
    });
    turnRunning(modelCtx);
    const policy = defineHarness({
      model: async (_ctx, below) => {
        modelCalls += 1;
        const base = await below();
        return typeof base === "string" ? { model: base, reasoning: "low" } : base;
      },
    });
    const { harness } = createCoreAgent({ harness: policy, model: "openai/gpt-5.4" });
    const step = {
      config: { harness },
      ctx: modelCtx,
      finalReplyOnly: false,
      session: { history: [], rootSessionId: modelCtx.require(SessionIdKey) },
    };
    await contextStorage.run(modelCtx, () =>
      resolveStep(step, { evaluate: { conversation: [user("a")] } }),
    );
    expect(modelCalls).toBe(1);
    expect((await stepModel(step))?.reference.reasoning).toBe("low");
    expect(modelCalls).toBe(1);

    const agentHarness = await modelCtx.get(SessionAgentKey)!.harness();
    const overrideStep = {
      config: { harness: agentHarness },
      ctx: modelCtx,
      finalReplyOnly: false,
      session: { history: [], rootSessionId: modelCtx.require(SessionIdKey) },
    };
    await contextStorage.run(modelCtx, async () => {
      await resolveStep(overrideStep, {
        evaluate: { conversation: [user("a")] },
        keepModel: true,
        model: { id: "openai/gpt-5.4" },
      });
      const first = await resolveStep(overrideStep, {
        model: { id: "anthropic/claude-sonnet-4.5" },
      });
      await first.draft.tools();
      const second = await resolveStep(overrideStep, {
        model: { id: "anthropic/claude-sonnet-4.5" },
      });
      await second.draft.tools();
    });
    expect(ephemeralLoads).toBe(2);
  });

  it("restoreStack overlaps tools, system, and announcements cold rebuilds", async () => {
    const runRestore = async (onNode: (node: string) => Promise<void>) => {
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, `session-restore-dag-${Math.random()}`);
      ctx.set(SessionKey, {
        auth: { current: null, initiator: null },
        sessionId: ctx.get(SessionIdKey),
      } as never);
      enterSessionProjection(ctx, undefined);
      const harness: HarnessStack = {
        activeStages: 0,
        layers: [
          {
            id: "restore:tool",
            label: "restore:tool",
            resolveTools: async (_run, below) => {
              await onNode("restore:tool");
              return await below();
            },
          },
          {
            id: "restore:instr",
            label: "restore:instr",
            resolveSystem: async (_run, below) => {
              await onNode("restore:instr");
              return await below();
            },
          },
          {
            id: "restore:ann",
            label: "restore:ann",
            resolveAnnouncements: async (_run, below) => {
              await onNode("restore:ann");
              return await below();
            },
          },
        ],
        naked: false,
      };
      await contextStorage.run(ctx, () => restoreDefinitions(ctx, { harness }));
    };

    expect(
      await extractCausalDag(["restore:tool", "restore:instr", "restore:ann"], runRestore),
    ).toEqual([]);

    const clock = new VirtualClock();
    const durations: Record<string, number> = {
      "restore:ann": 40,
      "restore:instr": 50,
      "restore:tool": 30,
    };
    await clock.drive(runRestore((node) => clock.work(node, durations[node]!)));
    expect(clock.now, clock.formatTimeline()).toBe(50);
  });

  it("installStack overlaps independent install hooks while deduplicating shared references", async () => {
    const makeCtx = () => new ContextContainer();
    const runInstall = async (onNode: (node: string) => Promise<void>) => {
      const shared = async () => {
        await onNode("install:a");
      };
      const harness: HarnessStack = {
        activeStages: 0,
        layers: [
          { id: "a1", install: shared, label: "a1" },
          { id: "a2", install: shared, label: "a2" },
          {
            id: "b",
            install: async () => {
              await onNode("install:b");
            },
            label: "b",
          },
        ],
        naked: false,
      };
      await installStack(makeCtx(), harness);
    };

    expect(await extractCausalDag(["install:a", "install:b"], runInstall)).toEqual([]);

    const clock = new VirtualClock();
    const calls: string[] = [];
    await clock.drive(
      runInstall(async (node) => {
        calls.push(node);
        await clock.work(node, node === "install:a" ? 30 : 45);
      }),
    );
    expect(clock.now, clock.formatTimeline()).toBe(45);
    expect(calls.toSorted()).toEqual(["install:a", "install:b"]);
  });

  it("aborts sibling restoreStack stages on failure and settles all installStack hooks before rethrowing in registration order", async () => {
    await assertFailFastCancellation(
      ["restore:tool", "restore:instr", "restore:ann"],
      async (enter) => {
        const restoreCtx = new ContextContainer();
        restoreCtx.set(SessionIdKey, `restore-abort-${Math.random()}`);
        restoreCtx.set(SessionKey, {
          auth: { current: null, initiator: null },
          sessionId: restoreCtx.get(SessionIdKey),
        } as never);
        enterSessionProjection(restoreCtx, undefined);
        const restoreHarness: HarnessStack = {
          activeStages: 0,
          layers: [
            {
              id: "restore:tool",
              label: "restore:tool",
              resolveTools: async (run, below) => {
                await enter("restore:tool", run.where.signal);
                return await below();
              },
            },
            {
              id: "restore:instr",
              label: "restore:instr",
              resolveSystem: async (run, below) => {
                await enter("restore:instr", run.where.signal);
                return await below();
              },
            },
            {
              id: "restore:ann",
              label: "restore:ann",
              resolveAnnouncements: async (run, below) => {
                await enter("restore:ann", run.where.signal);
                return await below();
              },
            },
          ],
          naked: false,
        };
        await contextStorage.run(restoreCtx, () =>
          restoreDefinitions(restoreCtx, { harness: restoreHarness }),
        );
      },
    );

    const slowDone = Promise.withResolvers<void>();
    let slowFinished = false;
    const installHarness: HarnessStack = {
      activeStages: 0,
      layers: [
        {
          id: "second",
          install: async () => {
            await slowDone.promise;
            slowFinished = true;
            throw new Error("second-install-boom");
          },
          label: "second",
        },
        {
          id: "first",
          install: async () => {
            throw new Error("first-install-boom");
          },
          label: "first",
        },
      ],
      naked: false,
    };
    const pendingInstall = installStack(new ContextContainer(), installHarness);
    let installRejected = false;
    void pendingInstall.catch(() => {
      installRejected = true;
    });
    await new Promise<void>((r) => setImmediate(r));
    expect(installRejected).toBe(false);
    slowDone.resolve();
    await expect(pendingInstall).rejects.toThrow("first-install-boom");
    expect(slowFinished).toBe(true);
  });
});

describe("dynamic slot scaling and copy-on-write state batching", () => {
  const countDefinitionsWrites = (ctx: ContextContainer) => {
    let writes = 0;
    const orig = ctx.set.bind(ctx);
    const spy = vi.spyOn(ctx, "set").mockImplementation((key, value) => {
      if (key.name === DefinitionsStateKey.name) writes += 1;
      return orig(key, value);
    });
    return {
      count: () => writes,
      reset: () => {
        writes = 0;
      },
      restore: () => spy.mockRestore(),
    };
  };

  const makeScaledStack = (count: number, memoTag: () => string): HarnessStack => {
    const schema = z.object({ query: z.string() });
    const toolLayers = Array.from({ length: count }, (_, i) => {
      const def = defineTool({
        description: `Scaled tool ${i}.`,
        execute: async () => `ok:${i}`,
        inputSchema: schema,
      });
      return toolLayerFor({
        evaluate: async (ctx: DynamicContext) => {
          await ctx.memo([memoTag(), `tool:${i}`], async () => ({ index: i, tag: memoTag() }));
          return { [`scaled_tool_${i}`]: def };
        },
        kind: "tool",
        logicalPath: `tools/scaled-${i}.ts`,
        slug: `scaled-${i}`,
        sourceId: `tools/scaled-${i}.ts`,
        sourceKind: "module",
      });
    });
    const instructionLayers = Array.from({ length: count }, (_, i) => {
      const block = defineInstructions({ content: `Scaled instruction ${i}.` });
      return dynamicInstructionsLayer({
        evaluate: async (ctx: DynamicContext) => {
          await ctx.memo([memoTag(), `instr:${i}`], async () => ({ section: i, tag: memoTag() }));
          return block;
        },
        kind: "instructions",
        logicalPath: `instructions/scaled-${i}.ts`,
        slug: `scaled-${i}`,
        sourceId: `instructions/scaled-${i}.ts`,
        sourceKind: "module",
      });
    });
    return {
      activeStages: 0,
      layers: [...toolLayers, ...instructionLayers],
      naked: false,
    };
  };

  const runEvalStep = (ctx: ContextContainer, stack: HarnessStack) =>
    contextStorage.run(ctx, () =>
      resolveStep(
        { config: { harness: stack }, ctx, finalReplyOnly: false, session: {} },
        { evaluate: { conversation: [user("go")] }, evaluateTurnContext: false },
      ),
    );

  it("batches cold, warm, and turn-keyed memo updates in O(1) DefinitionsState writes for N=10 and N=100", async () => {
    for (const count of [10, 100]) {
      let tag = "turn-1";
      const stack = makeScaledStack(count, () => tag);
      const ctx = new ContextContainer();
      ctx.set(SessionIdKey, `scale-${count}`);
      enterSessionProjection(ctx, undefined);
      const tracker = countDefinitionsWrites(ctx);
      const frameSpy = vi.spyOn(frameModule, "sessionFrameOf");
      const parseSpy = vi.spyOn(jsonModule, "parseJsonValue");

      try {
        const cold = await runEvalStep(ctx, stack);
        expect(tracker.count()).toBe(1);
        expect(frameSpy).toHaveBeenCalledTimes(1);
        expect((await cold.draft.tools()).entries.size).toBe(count);
        expect(await cold.draft.system()).toHaveLength(count);
        expect(
          Object.values(await cold.draft.announcements()).every((entry) => entry.value === ""),
        ).toBe(true);

        tracker.reset();
        frameSpy.mockClear();
        parseSpy.mockClear();
        await runEvalStep(ctx, stack);
        expect(tracker.count()).toBe(0);
        expect(frameSpy).toHaveBeenCalledTimes(1);
        expect(parseSpy).toHaveBeenCalledTimes(count);

        const beforeMemoUpdate = readDefinitionsState(ctx);
        const beforeSlotsRef = beforeMemoUpdate.slots;
        tracker.reset();
        frameSpy.mockClear();
        tag = "turn-2";
        await runEvalStep(ctx, stack);
        const afterMemoUpdate = readDefinitionsState(ctx);
        expect(tracker.count()).toBe(1);
        expect(frameSpy).toHaveBeenCalledTimes(1);
        expect(afterMemoUpdate.slots).toBe(beforeSlotsRef);
        expect(Object.keys(afterMemoUpdate.memos ?? {})).toHaveLength(count * 2);
      } finally {
        tracker.restore();
        frameSpy.mockRestore();
        parseSpy.mockRestore();
      }
    }
  });

  it("preserves copy-on-write snapshot immutability and mid-step read visibility", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "cow-visibility");
    enterSessionProjection(ctx, undefined);
    writeDefinitionsState(ctx, {
      latest: { "*": 1 },
      memos: { "tool::seed": { existing: "keep" } },
      slots: {
        "tool::seed": { digest: "seed-d", since: 1, value: [{ name: "seed" }] },
      },
    });
    const before = readDefinitionsState(ctx);
    const beforeSlotsSnapshot = structuredClone(before.slots);
    const beforeMemosSnapshot = structuredClone(before.memos);

    let seenSlotCountDuringInstall = 0;
    let seenOwnMemoDuringInstall = false;
    const layer = dynamicLayer(
      {
        id: "tool::visible",
        install: (installCtx) => {
          seenSlotCountDuringInstall = slotsOf(installCtx, "tool").length;
          seenOwnMemoDuringInstall =
            readDefinitionsState(installCtx).memos?.["tool::visible"] !== undefined;
        },
        label: "tools/visible.ts",
      },
      async (evalCtx) => {
        await evalCtx.memo("k1", async () => ({ ok: true }));
        return { value: [{ name: "visible" }] };
      },
      { tools: (lower) => lower },
    );

    await runEvalStep(ctx, { activeStages: 0, layers: [layer], naked: false });

    expect(before.slots).toEqual(beforeSlotsSnapshot);
    expect(before.memos).toEqual(beforeMemosSnapshot);
    expect(seenSlotCountDuringInstall).toBe(2);
    expect(seenOwnMemoDuringInstall).toBe(true);
    expect(slotsOf(ctx, "tool")).toHaveLength(2);
  });

  it("omits emptied discarded arrays and emptied memos maps after batched cleanup", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "cleanup-empty");
    enterSessionProjection(ctx, undefined);
    writeDefinitionsState(ctx, {
      discarded: ["tool::a", "tool::b"],
      latest: { "*": 1 },
      memos: {
        "tool::a": { old: 1 },
        "tool::b": { old: 2 },
      },
      slots: {
        "tool::a": { digest: "da", since: 1, value: "a" },
        "tool::b": { digest: "db", since: 1, value: "b" },
      },
    });

    const stack: HarnessStack = {
      activeStages: 0,
      layers: ["a", "b"].map((name) =>
        dynamicLayer(
          { id: `tool::${name}`, label: `tools/${name}.ts` },
          async () => ({ digest: `d${name}`, value: name }),
          { tools: (lower) => lower },
        ),
      ),
      naked: false,
    };

    const tracker = countDefinitionsWrites(ctx);
    try {
      await runEvalStep(ctx, stack);
      expect(tracker.count()).toBe(1);
    } finally {
      tracker.restore();
    }
    const after = readDefinitionsState(ctx);
    expect(after.discarded).toBeUndefined();
    expect(after.memos).toBeUndefined();
  });

  it("persists failing-slot memos on flush while fencing late aborted sibling writes", async () => {
    const failingCtx = new ContextContainer();
    failingCtx.set(SessionIdKey, "failing-batch-memos");
    enterSessionProjection(failingCtx, undefined);
    const failingLayer = dynamicLayer(
      { id: "tool::boom", label: "tools/boom.ts" },
      async (evalCtx) => {
        await evalCtx.memo("saved-before-throw", async () => ({ survived: true }));
        throw new Error("slot-boom");
      },
      { tools: (lower) => lower },
    );
    await expect(
      runEvalStep(failingCtx, { activeStages: 0, layers: [failingLayer], naked: false }),
    ).rejects.toThrow(DefinitionFailedError);
    expect(Object.values(readDefinitionsState(failingCtx).memos?.["tool::boom"] ?? {})).toEqual([
      { survived: true },
    ]);

    const lateCtx = new ContextContainer();
    lateCtx.set(SessionIdKey, "aborted-sibling-batch");
    enterSessionProjection(lateCtx, undefined);
    const gate = Promise.withResolvers<void>();
    const lateInstr = dynamicInstructionsLayer({
      evaluate: async () => {
        await gate.promise;
        return defineInstructions({ content: "Delayed instruction." });
      },
      kind: "instructions",
      logicalPath: "instructions/delayed.ts",
      slug: "delayed",
      sourceId: "instructions/delayed.ts",
      sourceKind: "module",
    });
    const blockingHarness = defineHarness({
      instructions: () => [],
      turnContext: async () => {
        await Promise.resolve();
        throw new Error("turn-context-abort");
      },
    });
    const stack: HarnessStack = {
      activeStages: 0,
      layers: [{ definition: blockingHarness.layers[0], id: "outer", label: "outer" }, lateInstr],
      naked: false,
    };
    await expect(
      contextStorage.run(lateCtx, () =>
        resolveStep(
          { config: { harness: stack }, ctx: lateCtx, finalReplyOnly: false, session: {} },
          { evaluate: { conversation: [user("hi")] }, evaluateTurnContext: true },
        ),
      ),
    ).rejects.toThrow(DefinitionFailedError);
    gate.resolve();
    for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setImmediate(r));
    expect(slotsOf(lateCtx, "instructions")).toEqual([]);
  });

  it("keeps only the latest live value reachable across evaluations of a slot", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, `live-chain-${Math.random()}`);
    enterSessionProjection(ctx, undefined);
    const refs: WeakRef<object>[] = [];
    const evaluateStep = async () => {
      const where = { history: [user("hi")] };
      await evaluateDynamic(
        {
          container: ctx,
          getModel: async () => undefined,
          getTools: async () => ({}),
          mode: "evaluate",
          model: undefined,
          system: [],
          tools: { connections: [], entries: new Map(), skills: new Map() },
          where,
        },
        { id: "tool::chain", label: "tools/chain.ts" },
        () => {
          // A live tool closes over its step, as real tool closures do.
          const live = { payload: new Array(1_000).fill(0), where };
          refs.push(new WeakRef(live));
          return { live, value: "chain" };
        },
      );
    };
    try {
      for (let step = 0; step < 4; step++) await evaluateStep();
      for (const ref of refs.slice(0, -1)) expect(await collected(ref)).toBe(true);
      expect(refs.at(-1)!.deref()).toBeDefined();
    } finally {
      forgetSessionLive(ctx.get(SessionIdKey)!);
    }
  });

  it("supports unbatched direct evaluateDynamic calls, batched restoreStack, and user-to-system announcement clearing", async () => {
    const directCtx = new ContextContainer();
    directCtx.set(SessionIdKey, "direct-eval");
    enterSessionProjection(directCtx, undefined);
    const directKept = await evaluateDynamic(
      {
        container: directCtx,
        getModel: async () => undefined,
        getTools: async () => ({}),
        mode: "evaluate",
        model: undefined,
        system: [],
        tools: { connections: [], entries: new Map(), skills: new Map() },
        where: { history: [user("hi")] },
      },
      { id: "tool::direct", label: "tools/direct.ts" },
      async (evalCtx) => {
        await evalCtx.memo("direct-key", async () => "direct-val");
        return { value: "direct-slot" };
      },
    );
    expect(directKept?.value).toBe("direct-slot");
    expect(readDefinitionsState(directCtx).slots?.["tool::direct"]?.value).toBe("direct-slot");
    expect(Object.values(readDefinitionsState(directCtx).memos?.["tool::direct"] ?? {})).toEqual([
      "direct-val",
    ]);

    let role: "user" | "system" = "user";
    const switching = dynamicInstructionsLayer({
      evaluate: () => defineInstructions({ content: "Dynamic guidance.", role }),
      kind: "instructions",
      logicalPath: "instructions/switch.ts",
      slug: "switch",
      sourceId: "instructions/switch.ts",
      sourceKind: "module",
    });
    const switchCtx = new ContextContainer();
    switchCtx.set(SessionIdKey, "switch-role");
    enterSessionProjection(switchCtx, undefined);
    const switchStack: HarnessStack = { activeStages: 0, layers: [switching], naked: false };

    const asUser = await runEvalStep(switchCtx, switchStack);
    const userAnn = await asUser.draft.announcements();
    expect(userAnn["instructions:switch"]?.value).toBeTruthy();
    switchCtx.set(HistoryStateKey, {
      announcements: { "instructions:switch": userAnn["instructions:switch"]!.value },
    });

    role = "system";
    const asSystem = await runEvalStep(switchCtx, switchStack);
    const clearedAnn = await asSystem.draft.announcements();
    expect(clearedAnn["instructions:switch"]?.value).toBe("");
    expect(clearedAnn["instructions:switch"]?.render("prev")).toBeUndefined();

    const restoreCtx = freshProcess(switchCtx);
    const restoreTracker = countDefinitionsWrites(restoreCtx);
    try {
      await contextStorage.run(restoreCtx, () =>
        restoreDefinitions(restoreCtx, { harness: switchStack }),
      );
      expect(restoreTracker.count()).toBeLessThanOrEqual(1);
    } finally {
      restoreTracker.restore();
    }

    const schema = z.object({ id: z.string() });
    const toolA = defineTool({
      description: "Tool A.",
      execute: async () => "a",
      inputSchema: schema,
    });
    const toolB = defineTool({
      description: "Tool B.",
      execute: async () => "b",
      inputSchema: schema,
    });
    const multiToolLayer = toolLayerFor({
      evaluate: () => ({ multi_a: toolA, multi_b: toolB }),
      kind: "tool",
      logicalPath: "tools/multi.ts",
      slug: "multi",
      sourceId: "tools/multi.ts",
      sourceKind: "module",
    });
    const multiCtx = new ContextContainer();
    multiCtx.set(SessionIdKey, "multi-tool-digest");
    enterSessionProjection(multiCtx, undefined);
    const multiStack: HarnessStack = { activeStages: 0, layers: [multiToolLayer], naked: false };
    await runEvalStep(multiCtx, multiStack);
    const multiSlot = readDefinitionsState(multiCtx).slots?.["tool::multi"];
    expect(multiSlot?.digest).toBe(digestOf(multiSlot!.value));
    const parseSpy = vi.spyOn(jsonModule, "parseJsonValue");
    try {
      await runEvalStep(multiCtx, multiStack);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }

    const nowCtx = new ContextContainer();
    nowCtx.set(SessionIdKey, "isolated-now-date");
    enterSessionProjection(nowCtx, undefined);
    writeDefinitionsState(nowCtx, { at: "2026-06-15T14:30:00.000Z", latest: {} });
    const seenHours: number[] = [];
    const order: string[] = [];
    const mutatingLayer = dynamicInstructionsLayer({
      evaluate: (ctx: DynamicContext) => {
        order.push("mutate");
        seenHours.push(ctx.now.getUTCHours());
        ctx.now.setUTCHours(0, 0, 0, 0);
        return defineInstructions({ content: "Mutated local now copy." });
      },
      kind: "instructions",
      logicalPath: "instructions/mut-now.ts",
      slug: "mut-now",
      sourceId: "instructions/mut-now.ts",
      sourceKind: "module",
    });
    const readingLayer = dynamicInstructionsLayer({
      evaluate: (ctx: DynamicContext) => {
        order.push("read");
        seenHours.push(ctx.now.getUTCHours());
        return defineInstructions({ content: "Read sibling now copy." });
      },
      kind: "instructions",
      logicalPath: "instructions/read-now.ts",
      slug: "read-now",
      sourceId: "instructions/read-now.ts",
      sourceKind: "module",
    });
    await runEvalStep(nowCtx, {
      activeStages: 0,
      layers: [readingLayer, mutatingLayer],
      naked: false,
    });
    expect(order).toEqual(["mutate", "read"]);
    expect(seenHours).toEqual([14, 14]);

    const overlapCtx = new ContextContainer();
    const overlapTracker = countDefinitionsWrites(overlapCtx);
    const secondEntered = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    try {
      const firstBatch = withDefinitionsStateBatch(overlapCtx, async () => {
        writeDefinitionsState(overlapCtx, { latest: {}, revision: "rev-a" });
        await secondEntered.promise;
      });
      const secondBatch = withDefinitionsStateBatch(overlapCtx, async () => {
        secondEntered.resolve();
        await releaseSecond.promise;
        writeDefinitionsState(overlapCtx, {
          ...readDefinitionsState(overlapCtx),
          slots: {
            "tool::overlap": { digest: "d1", since: 1, value: "ok" },
          },
        });
      });
      await firstBatch;
      expect(overlapTracker.count()).toBe(0);
      releaseSecond.resolve();
      await secondBatch;
      expect(overlapTracker.count()).toBe(1);
      expect(readDefinitionsState(overlapCtx).revision).toBe("rev-a");
      expect(readDefinitionsState(overlapCtx).slots?.["tool::overlap"]?.value).toBe("ok");
    } finally {
      overlapTracker.restore();
    }
  });
});
