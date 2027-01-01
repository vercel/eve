import type { LanguageModelV4 } from "@ai-sdk/provider";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";

import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { assembleAgentPlanLayers, type AgentPlan } from "#runtime-stack/agent-plan.js";
import { connectionLayerFor, connectionsLayer } from "#runtime-stack/connections.js";
import { toolLayerFor } from "#runtime-stack/tools.js";
import type { HostPorts, StepLifecyclePort } from "#context/core-host.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConnectionRegistryKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { deserializeValidatedCoreEntries, serializeCoreEntries } from "#context/serialize.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { defineState } from "#definitions/authoring/state.js";
import {
  dynamicLayer,
  forgetSessionLive,
  readDefinitionsState,
  slotsOf,
} from "#definitions/cached-slot.js";
import { runEffects } from "#runtime-stack/runtime-effects.js";
import {
  DefinitionFailedError,
  resolveStep,
  TurnContextEvaluatedKey,
  type HarnessLayer,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession, memory, type CoreSessionHandle } from "#embed/core-session.js";
import { compactionContext } from "#execution/compaction/step.js";
import { dynamicInstructionsLayer } from "#execution/instructions/layer.js";
import { skillLayer } from "#execution/skills/layer.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { memoryLayer } from "#memory/definition.js";
import type { SessionEvent, WrittenEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { emptySessionView } from "#protocol/session-projection/public-view.js";
import { defineMemory } from "#public/memory/index.js";
import { defineHarness, type Harness, type HarnessMount } from "#shared/harness-definition.js";
import {
  assertFailFastCancellation,
  flushQuiescence,
  transitiveReduction,
} from "#testing/perf-invariants.js";
import { createScriptedModel, type ScriptedModelStep } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { webSearch } from "#tools/provided/web-search.js";

const PIPELINE_NODES = [
  "model",
  "credentials",
  "dynamic:tool",
  "dynamic:conn",
  "dynamic:skill",
  "selectTools",
  "dynamic:instructions",
  "workspace:cwd",
  "harness:instructions",
  "memory:recall",
  "memory:compaction",
  "user:turnContext",
  "request",
  "model:stream",
] as const;

type PipelineNode = (typeof PIPELINE_NODES)[number];
type WorkCounts = Record<
  PipelineNode | "dynamicInstallRuns" | "dynamicMemoRuns" | "prepareWebSearch",
  number
>;
type Edge = `${PipelineNode} -> ${PipelineNode}`;
type NodeHook = (node: PipelineNode, signal?: AbortSignal) => Promise<void>;

const cross = (from: readonly PipelineNode[], to: readonly PipelineNode[]): Edge[] =>
  from.flatMap((u) => to.map((v): Edge => `${u} -> ${v}`));
const TOOL_NODES: readonly PipelineNode[] = [
  "dynamic:tool",
  "dynamic:conn",
  "dynamic:skill",
  "selectTools",
];
const INSTR_NODES: readonly PipelineNode[] = [
  "dynamic:instructions",
  "workspace:cwd",
  "harness:instructions",
];
const TC_NODES: readonly PipelineNode[] = [
  "memory:recall",
  "memory:compaction",
  "user:turnContext",
];
const TARGET_DAG_EDGES: readonly Edge[] = [
  ...cross(
    ["model"],
    ["credentials", "dynamic:tool", "dynamic:conn", "dynamic:skill", "dynamic:instructions"],
  ),
  ...cross(TOOL_NODES, ["workspace:cwd"]),
  ...cross(["credentials", ...INSTR_NODES, ...TC_NODES], ["request"]),
  "request -> model:stream",
];
const TARGET_MAKESPAN_TICKS = 105;

const EMPTY_SCHEMA = z.object({});
const BASH_TOOL = defineTool({
  description: "Run bash.",
  execute: async () => "bash-ok",
  inputSchema: EMPTY_SCHEMA,
});
const countsOf = (fill: number, overrides: Partial<WorkCounts> = {}): WorkCounts => ({
  ...(Object.fromEntries(
    [...PIPELINE_NODES, "dynamicInstallRuns", "dynamicMemoRuns", "prepareWebSearch"].map((k) => [
      k,
      fill,
    ]),
  ) as WorkCounts),
  ...overrides,
});
const flush = (turns = 6) => flushQuiescence(turns);

function formatDagDiff(expected: readonly Edge[], actual: readonly Edge[]): string {
  const exp = new Set(expected);
  const act = new Set(actual);
  const extra = actual.filter((e) => !exp.has(e));
  const missing = expected.filter((e) => !act.has(e));
  return [
    extra.length ? `unexpected edges:\n  + ${extra.join("\n  + ")}` : "",
    missing.length ? `missing edges:\n  - ${missing.join("\n  - ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

async function driveUntilSettled<T>(
  work: Promise<T>,
  step: () => boolean,
  turns = 6,
  stalled = "Stalled.",
): Promise<T> {
  let done = false;
  let failed = false;
  let value!: T;
  let err: unknown;
  void work.then(
    (v) => {
      done = true;
      value = v;
    },
    (e) => {
      done = true;
      failed = true;
      err = e;
    },
  );
  while (!done) {
    await flush(turns);
    if (done) break;
    if (!step()) {
      await flush(24);
      if (done) break;
      if (!step()) throw new Error(stalled);
    }
  }
  if (failed) throw err;
  return value;
}

function awaitWithAbort<T>(
  signal: AbortSignal | undefined,
  label: string,
  register: (resolve: (value: T) => void) => () => void,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error(`aborted:${label}`));
  return new Promise<T>((resolve, reject) => {
    const cancel = register(resolve);
    signal?.addEventListener(
      "abort",
      () => {
        cancel();
        reject(signal.reason ?? new Error(`aborted:${label}`));
      },
      { once: true },
    );
  });
}

const makePlan = (overrides: Partial<AgentPlan> = {}): AgentPlan => ({
  connections: { dynamic: [] },
  hooks: [],
  id: "test-agent",
  instructions: { dynamic: [] },
  memory: [],
  model: { layers: [] },
  schedules: [],
  skills: { dynamic: [] },
  subagents: [],
  tools: { dynamic: [] },
  ...overrides,
});

const meta = <K extends "tool" | "connection" | "skill" | "instructions">(
  kind: K,
  slug: string,
) => {
  const path = `${kind === "instructions" ? kind : `${kind}s`}/${slug}.ts`;
  return { kind, logicalPath: path, slug, sourceId: path, sourceKind: "module" as const };
};

const makeMemory = (
  slot: string,
  recall: (ctx: {
    readonly abortSignal: AbortSignal;
  }) => Promise<{ messages: { content: string; id: string }[] }>,
  compactionCapture = false,
): HarnessLayer =>
  memoryLayer({
    ...defineMemory({
      namespace: `ns-${slot}`,
      provider: {
        ...(compactionCapture && { capture: { "compaction.requested": async () => {} } }),
        recall: { "turn.started": recall },
      },
      scope: "test",
    }),
    exportName: "default",
    logicalPath: `memory/${slot}.ts`,
    slot,
    sourceId: `memory/${slot}.ts`,
    sourceKind: "module",
  });

const makeTool = (slug: string, name: string, onRun: () => Promise<void>, onMemo?: () => void) =>
  toolLayerFor({
    ...meta("tool", slug),
    evaluate: async (ctx: {
      readonly memo: (k: string, fn: () => Promise<string>) => Promise<string>;
    }) => {
      if (onMemo !== undefined) {
        await ctx.memo("stable-key", async () => {
          onMemo();
          return "cached";
        });
      }
      await onRun();
      return {
        [name]: defineTool({
          description: `Dynamic ${name}.`,
          execute: async () => `ok:${name}`,
          inputSchema: EMPTY_SCHEMA,
        }),
      };
    },
  });

const makeConn = (slug: string, name: string, onRun: () => Promise<void>) =>
  connectionLayerFor({
    ...meta("connection", slug),
    evaluate: async () => {
      await onRun();
      return {
        [name]: defineMcpClientConnection({
          description: `Connection ${name}.`,
          url: `https://${name}.example.test/mcp`,
        }),
      };
    },
  });

const makeSkill = (slug: string, name: string, onRun: () => Promise<void>) =>
  skillLayer({
    ...meta("skill", slug),
    evaluate: async () => {
      await onRun();
      return {
        [name]: defineSkill({ content: `# ${name}\nBody.`, description: `Skill ${name}.` }),
      };
    },
  });

const makeInstr = (
  slug: string,
  content: string,
  onRun: (signal: AbortSignal) => Promise<void>,
) => {
  let n = 0;
  return dynamicInstructionsLayer({
    ...meta("instructions", slug),
    evaluate: async (ctx: {
      readonly memo: (
        k: string,
        fn: (o: { readonly abortSignal: AbortSignal }) => Promise<null>,
      ) => Promise<null>;
    }) => {
      await ctx.memo(`instr:${slug}:${++n}`, async ({ abortSignal }) => {
        await onRun(abortSignal);
        return null;
      });
      return defineInstructions({ content });
    },
  });
};

function createLifecycle(): StepLifecyclePort {
  let line = 0;
  return {
    onPublish: async ({ abortSignal, ctx, harness, history, publication, view }) => {
      const progress = !Array.isArray(publication);
      const events = [publication]
        .flat()
        .flatMap((p) =>
          p && typeof p === "object" && "events" in p
            ? (p as { events: SessionEvent[] }).events
            : [p as SessionEvent],
        );
      if (!events.length) return;
      if (!progress) line += 1;
      const cur = Math.max(1, line);
      const written: WrittenEvent[] = events.map((event, index) => ({
        event: {
          ...event,
          meta: { at: "2026-01-01T00:00:00.000Z", position: { index, line: cur } },
        },
        position: { index, line: cur },
        progress,
        view,
      }));
      await runEffects(ctx, { abortSignal, conversation: history, written }, harness);
    },
    seedContext: (ctx) =>
      ctx.setVirtualContext(ConnectionRegistryKey, new ConnectionRegistryImpl([])),
  };
}

const wrapStream = (
  model: LanguageModelV4,
  onStream: (s?: AbortSignal) => Promise<void>,
): LanguageModelV4 =>
  Object.create(model, {
    doStream: {
      enumerable: true,
      value: async (opts: Parameters<LanguageModelV4["doStream"]>[0]) => {
        await onStream(opts.abortSignal);
        return await model.doStream(opts);
      },
    },
  });

const agentForPlan = (plan: AgentPlan) =>
  createCoreAgent({
    ...assembleAgentPlanLayers(plan),
    id: plan.id ?? "test-agent",
    model: "openai/gpt-5.4",
    tools: { bash: BASH_TOOL },
  });

function createInstrumentedSession(
  hook: NodeHook,
  options: {
    readonly callWrapper?: (
      ctx: { readonly model: { readonly id: string } },
      below: (o?: { readonly model?: string | LanguageModelV4 }) => Promise<unknown>,
    ) => Promise<unknown>;
    readonly extraModels?: Readonly<Record<string, LanguageModelV4>>;
    readonly includeApprovalTool?: boolean;
    readonly includeWebSearch?: boolean;
    readonly onDynamicInstall?: () => void;
    readonly onDynamicMemo?: () => void;
    readonly onPrepareWebSearch?: () => void;
    readonly steps?: readonly ScriptedModelStep[];
  } = {},
): CoreSessionHandle {
  const primary = wrapStream(
    createScriptedModel(options.steps ?? ["done"], { chunkDelayInMs: null }).model,
    (s) => hook("model:stream", s),
  );
  const extras = Object.fromEntries(
    Object.entries(options.extraModels ?? {}).map(([id, m]) => [
      id,
      wrapStream(m, (s) => hook("model:stream", s)),
    ]),
  );
  const pass =
    <T>(node: PipelineNode) =>
    async (ctx: { readonly abortSignal?: AbortSignal }, below: () => Promise<T>) =>
      (await Promise.all([below(), hook(node, ctx.abortSignal)]))[0];
  const plan = makePlan({
    connections: {
      dynamic: [makeConn("alpha", "alpha-conn", () => hook("dynamic:conn"))],
      hasAny: true,
      layer: connectionsLayer,
    },
    harness: defineHarness({
      ...(options.callWrapper && {
        call: (ctx, below) => options.callWrapper!(ctx, below as never) as never,
      }),
      instructions: async (ctx, below) => [
        ...(await pass<readonly any[]>("harness:instructions")(ctx, below)),
        "Harness policy.",
      ],
      model: async (ctx) => {
        await hook("model", ctx.abortSignal);
        return "openai/gpt-5.4";
      },
      request: pass("request"),
      selectTools: pass("selectTools"),
      turnContext: async (ctx, below) => [
        ...(await pass<readonly any[]>("user:turnContext")(ctx, below)),
        { content: "User turn context.", role: "user" },
      ],
    }),
    id: "instrumented-agent",
    instructions: {
      dynamic: [makeInstr("policy", "Dynamic policy.", (s) => hook("dynamic:instructions", s))],
    },
    memory: [
      makeMemory("notes", async ({ abortSignal }) => {
        await hook("memory:recall", abortSignal);
        return { messages: [{ content: "Remembered note.", id: "note-1" }] };
      }),
      makeMemory(
        "compaction",
        async ({ abortSignal }) => {
          await hook("memory:compaction", abortSignal);
          return { messages: [{ content: "Compaction note.", id: "comp-1" }] };
        },
        true,
      ),
    ],
    resolveHostCwd: async () => {
      await hook("workspace:cwd");
      return "/workspace";
    },
    sandboxProvider: "host",
    skills: { dynamic: [makeSkill("guide", "guide-skill", () => hook("dynamic:skill"))] },
    tools: {
      dynamic: [
        makeTool("ping", "dyn_ping", () => hook("dynamic:tool"), options.onDynamicMemo),
        ...(options.onDynamicInstall !== undefined
          ? [
              dynamicLayer(
                {
                  id: "test:install-probe",
                  install: async () => {
                    options.onDynamicInstall?.();
                  },
                  label: "test/install.ts",
                },
                async () => ({ value: "v1" }),
                { tools: (lower) => lower },
              ),
            ]
          : []),
      ],
    },
  });
  const hostPorts: HostPorts = {
    auth: {
      modelCredentials: {
        credentialFailureMessage: () => "credential failure",
        credentialedModel: async (resolved) => {
          await hook("credentials");
          return { model: resolved as LanguageModelV4 };
        },
        prepareModelSignIn: async () => {
          throw new Error("unexpected sign-in");
        },
      },
    },
    host: { stepLifecycle: createLifecycle() },
    ...(options.includeWebSearch && {
      provider: {
        webSearchProvider: {
          resolveWebSearchBackend: () => "test-backend",
          resolveWebSearchProviderTool: async () => {
            options.onPrepareWebSearch?.();
            return {
              description: "Web search.",
              execute: async () => "search result",
              inputSchema: z.object({ query: z.string() }),
            } as never;
          },
        },
      },
    }),
  };
  const session = createCoreSession({
    agent: {
      ...assembleAgentPlanLayers(plan),
      id: "instrumented-agent",
      model: "openai/gpt-5.4",
      modelContextWindowTokens: 128_000,
      resolveModel: async (ref) => extras[ref.id] ?? primary,
      tools: {
        bash: BASH_TOOL,
        ...(options.includeApprovalTool && {
          deploy: defineTool({
            approval: always(),
            description: "Deploy release.",
            execute: async () => "deployed",
            inputSchema: EMPTY_SCHEMA,
          }),
        }),
        ...(options.includeWebSearch && { web_search: webSearch({ provider: "exa" }) as any }),
      },
    },
    hostPorts,
    storage: memory(),
  });
  onTestFinished(() => session.close());
  return session;
}

function createVirtualClock() {
  let now = 0;
  const spans: { readonly end: number; readonly label: string; readonly start: number }[] = [];
  const waiters: { readonly resolve: () => void; readonly wakeTick: number }[] = [];
  return {
    get now() {
      return now;
    },
    sleep: (ticks: number, label: string, signal?: AbortSignal) => {
      const start = now;
      return awaitWithAbort<void>(signal, label, (resolve) => {
        const entry = {
          resolve: () => {
            spans.push({ end: now, label, start });
            resolve();
          },
          wakeTick: start + ticks,
        };
        waiters.push(entry);
        return () => {
          const i = waiters.indexOf(entry);
          if (i >= 0) waiters.splice(i, 1);
        };
      });
    },
    drive: <T>(work: Promise<T>) =>
      driveUntilSettled(
        work,
        () => {
          if (!waiters.length) return false;
          now = Math.min(...waiters.map((w) => w.wakeTick));
          const ready = waiters.filter((w) => w.wakeTick <= now);
          for (const item of ready) waiters.splice(waiters.indexOf(item), 1);
          for (const item of ready) item.resolve();
          return true;
        },
        6,
        `VirtualClock deadlocked at tick ${now}.`,
      ),
    diff: (expected: number) => {
      const chain: string[] = [];
      for (let c = now; c > 0;) {
        const hit = spans.filter((s) => s.end === c).sort((a, b) => a.start - b.start)[0];
        if (!hit) break;
        chain.unshift(`${hit.label}(${hit.end - hit.start})[${hit.start}..${hit.end}]`);
        c = hit.start;
      }
      return `expected makespan=${expected}, observed=${now}; critical path: ${chain.join(" -> ")}`;
    },
  };
}

async function openStepContext(plan: AgentPlan) {
  const ctx = new ContextContainer();
  const sessionId = `step-conc-${Math.random().toString(36).slice(2)}`;
  ctx.set(SessionIdKey, sessionId);
  ctx.set(SessionKey, { auth: { current: null, initiator: null }, sessionId } as never);
  ctx.setVirtualContext(ConnectionRegistryKey, new ConnectionRegistryImpl([]));
  enterSessionProjection(ctx, undefined);
  const { harness } = agentForPlan(plan);
  await contextStorage.run(ctx, () =>
    runEffects(
      ctx,
      {
        written: [
          {
            event: {
              data: { turnId: "turn-1" },
              meta: { at: "2026-01-01T00:00:01.000Z", position: { index: 0, line: 1 } },
              type: "turn.started",
            },
            position: { index: 0, line: 1 },
            progress: false,
            view: initialSessionProjection().view,
          },
        ] as never,
      },
      harness,
    ),
  );
  return { ctx, stack: harness };
}

const runStep = (ctx: ContextContainer, stack: HarnessStack, abortSignal?: AbortSignal) =>
  contextStorage.run(ctx, () =>
    resolveStep(
      {
        config: { abortSignal, harness: stack },
        ctx,
        finalReplyOnly: false,
        session: { rootSessionId: ctx.get(SessionIdKey) },
      },
      {
        evaluate: { abortSignal, conversation: [{ content: "hi", role: "user" }] },
        evaluateTurnContext: true,
      },
    ),
  );

async function assertParallel(
  nodes: readonly string[],
  build: (arrive: (name: string) => Promise<void>) => AgentPlan,
  expectedMissing: readonly string[] = [],
) {
  const entered = new Set<string>();
  const gate = Promise.withResolvers<void>();
  let released = false;
  const { ctx, stack } = await openStepContext(
    build(async (name) => {
      entered.add(name);
      if (!released && nodes.every((n) => entered.has(n))) {
        released = true;
        gate.resolve();
      }
      await gate.promise;
    }),
  );
  const run = runStep(ctx, stack);
  let done = false;
  void run.finally(() => {
    done = true;
  });
  let missing: string[] = [];
  while (!done && !released) {
    await flush();
    if (done || released) break;
    missing = nodes.filter((n) => !entered.has(n));
    released = true;
    gate.resolve();
  }
  await run;
  expect(missing).toEqual(expectedMissing);
}

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createScheduler(mode: "fifo" | "lifo" | "random", rng: () => number) {
  const pending: (() => void)[] = [];
  return {
    drain: () => {
      while (pending.length) pending.pop()!();
    },
    drive: <T>(work: Promise<T>) =>
      mode === "fifo"
        ? work
        : driveUntilSettled(
            work,
            () => {
              if (!pending.length) return false;
              const idx = mode === "lifo" ? pending.length - 1 : Math.floor(rng() * pending.length);
              pending.splice(idx, 1)[0]!();
              return true;
            },
            4,
            "Scheduler stalled.",
          ),
    pause: (label: string, signal?: AbortSignal) =>
      mode === "fifo"
        ? Promise.resolve()
        : awaitWithAbort<void>(signal, label, (resolve) => {
            pending.push(resolve);
            return () => {
              const i = pending.indexOf(resolve);
              if (i >= 0) pending.splice(i, 1);
            };
          }),
  };
}

describe("harness step concurrency, causal DAG, makespan, and work budgets", () => {
  it("extracts the exact causal DAG via differential single-node stall perturbation", async () => {
    const reach = new Map<PipelineNode, Set<PipelineNode>>();
    for (const stalled of PIPELINE_NODES) {
      const started = new Set<PipelineNode>();
      const gate = Promise.withResolvers<void>();
      let held = false;
      const session = createInstrumentedSession(async (node) => {
        started.add(node);
        if (node === stalled && !held) {
          held = true;
          await gate.promise;
        }
      });
      const turn = session.send("hello");
      await flush(8);
      reach.set(stalled, new Set(PIPELINE_NODES.filter((c) => c !== stalled && !started.has(c))));
      gate.resolve();
      expect((await turn).settledTurn?.isError).not.toBe(true);
      await session.close();
    }
    for (const u of PIPELINE_NODES) {
      for (const v of reach.get(u) ?? [])
        expect(reach.get(v)?.has(u), `cycle ${u}/${v}`).not.toBe(true);
    }
    const observed = transitiveReduction(PIPELINE_NODES, reach);
    const expected = [...TARGET_DAG_EDGES].sort();
    expect(observed, formatDagDiff(expected, observed)).toEqual(expected);
  });

  it("enforces fail-fast cancellation across concurrent step stages without leaking state", async () => {
    const turnState = defineState("test/fail-fast-turn-state", () => ({ writes: 0 }));
    const failFastNodes = [
      "selectTools",
      "dynamic:tool",
      "instructions",
      "dynamic:instructions",
      "memory:recall",
      "turnContext",
    ] as const;

    const rollbackObservations: { readonly node: string; readonly persistedWrites: number }[] = [];
    await assertFailFastCancellation(failFastNodes, async (enter, failingNode) => {
      const { ctx, stack } = await openStepContext(
        makePlan({
          harness: defineHarness({
            instructions: async (ctx, below) => {
              const [lower] = await Promise.all([below(), enter("instructions", ctx.abortSignal)]);
              return lower;
            },
            selectTools: async (ctx, below) => {
              const [lower] = await Promise.all([below(), enter("selectTools", ctx.abortSignal)]);
              return lower;
            },
            turnContext: async (ctx, below) => {
              turnState.update((cur) => ({ writes: cur.writes + 1 }));
              const [lower] = await Promise.all([below(), enter("turnContext", ctx.abortSignal)]);
              return lower;
            },
          }),
          instructions: {
            dynamic: [
              makeInstr("policy", "Policy.", (signal) => enter("dynamic:instructions", signal)),
            ],
          },
          memory: [
            makeMemory("notes", async ({ abortSignal }) => {
              await enter("memory:recall", abortSignal);
              return { messages: [{ content: "Late.", id: "late" }] };
            }),
          ],
          tools: {
            dynamic: [
              toolLayerFor({
                ...meta("tool", "probe"),
                evaluate: async (ctx: {
                  readonly memo: (
                    k: string,
                    fn: (o: { readonly abortSignal: AbortSignal }) => Promise<string>,
                  ) => Promise<string>;
                }) => {
                  await ctx.memo("fail-fast-tool", async ({ abortSignal }) => {
                    await enter("dynamic:tool", abortSignal);
                    return "ok";
                  });
                  return {
                    probe_tool: defineTool({
                      description: "Probe.",
                      execute: async () => "ok",
                      inputSchema: EMPTY_SCHEMA,
                    }),
                  };
                },
              }),
            ],
          },
        }),
      );
      try {
        await runStep(ctx, stack);
      } finally {
        rollbackObservations.push({
          node: failingNode,
          persistedWrites: contextStorage.run(ctx, () => turnState.get().writes),
        });
      }
    });
    expect(rollbackObservations).toEqual(
      failFastNodes.map((node) => ({ node, persistedWrites: 0 })),
    );

    const turnAbort = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const okStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          selectTools: async (ctx, below) => {
            capturedSignal = ctx.abortSignal;
            return await below();
          },
        }),
      }),
    );
    await runStep(okStep.ctx, okStep.stack, turnAbort.signal);
    expect(capturedSignal?.aborted).toBe(false);
    turnAbort.abort(new Error("turn-cancelled"));
    expect(capturedSignal?.aborted).toBe(true);

    const lateEntered = Promise.withResolvers<void>();
    const lateGate = Promise.withResolvers<void>();
    const fencedStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          instructions: () => [],
          turnContext: async () => {
            await lateEntered.promise;
            throw new Error("turnContext-rejects-early");
          },
        }),
        instructions: {
          dynamic: [
            dynamicInstructionsLayer({
              ...meta("instructions", "late"),
              evaluate: async () => {
                lateEntered.resolve();
                await lateGate.promise;
                return defineInstructions({ content: "Late dynamic instruction." });
              },
            }),
          ],
        },
      }),
    );
    await expect(runStep(fencedStep.ctx, fencedStep.stack)).rejects.toThrow();
    lateGate.resolve();
    await flush();
    expect(slotsOf(fencedStep.ctx, "instructions")).toEqual([]);

    const handleA = defineState("test/shared-turn-state", () => 0);
    const handleB = defineState("test/shared-turn-state", () => 0);
    const sharedStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          turnContext: async (_ctx, below) => {
            handleA.update((n) => n + 1);
            expect(handleB.get()).toBe(1);
            handleB.update((n) => n + 1);
            return await below();
          },
        }),
      }),
    );
    await runStep(sharedStep.ctx, sharedStep.stack);
    expect(contextStorage.run(sharedStep.ctx, () => handleA.get())).toBe(2);
    expect(contextStorage.run(sharedStep.ctx, () => handleB.get())).toBe(2);
  });

  it("matches exact deterministic virtual-clock critical-path makespan and formats diffs clearly", async () => {
    const weights: Readonly<Record<PipelineNode, number>> = {
      credentials: 40,
      "dynamic:conn": 25,
      "dynamic:instructions": 50,
      "dynamic:skill": 20,
      "dynamic:tool": 30,
      "harness:instructions": 45,
      "memory:compaction": 55,
      "memory:recall": 60,
      model: 10,
      "model:stream": 18,
      request: 12,
      selectTools: 15,
      "user:turnContext": 22,
      "workspace:cwd": 35,
    };
    const clock = createVirtualClock();
    const session = createInstrumentedSession((node, signal) =>
      clock.sleep(weights[node], node, signal),
    );
    expect((await clock.drive(session.send("measure"))).settledTurn?.isError).not.toBe(true);
    expect(clock.now, clock.diff(TARGET_MAKESPAN_TICKS)).toBe(TARGET_MAKESPAN_TICKS);
    expect(clock.diff(90)).toContain("expected makespan=90");
    expect(clock.diff(90)).toContain("critical path:");
  });

  it("verifies parallel contracts for t=0 launch, intervening layers, naked stacks, and stage suppression", async () => {
    await assertParallel(
      ["model", "selectTools", "harness:instructions", "memory:recall", "user:turnContext"],
      (arrive) =>
        makePlan({
          harness: defineHarness({
            instructions: async (_ctx, below) =>
              (await Promise.all([below(), arrive("harness:instructions")]))[0],
            model: async () => {
              await arrive("model");
              return "openai/gpt-5.4";
            },
            selectTools: async (_ctx, below) =>
              (await Promise.all([below(), arrive("selectTools")]))[0],
            turnContext: async (_ctx, below) =>
              (await Promise.all([below(), arrive("user:turnContext")]))[0],
          }),
          memory: [
            makeMemory("plain", async () => {
              await arrive("memory:recall");
              return { messages: [{ content: "Plain.", id: "p1" }] };
            }),
          ],
        }),
    );

    await assertParallel(["selectTools", "tool:a", "tool:b"], (arrive) =>
      makePlan({
        tools: {
          dynamic: [
            makeTool("a", "tool_a", () => arrive("tool:a")),
            {
              definition: defineHarness({
                selectTools: async (_ctx, below) =>
                  (await Promise.all([below(), arrive("selectTools")]))[0],
              }).layers[0],
              id: "intervening-select-tools",
              label: "intervening-select-tools",
            },
            makeTool("b", "tool_b", () => arrive("tool:b")),
          ],
        },
      }),
    );

    await assertParallel(["selectTools", "harness:instructions", "user:turnContext"], (arrive) => {
      const naked: HarnessMount = {
        replace: defineHarness({
          instructions: async (_ctx, below) => [
            ...(await Promise.all([below(), arrive("harness:instructions")]))[0],
            "Naked.",
          ],
          selectTools: async (_ctx, below) =>
            (await Promise.all([below(), arrive("selectTools")]))[0],
          turnContext: async (_ctx, below) =>
            (await Promise.all([below(), arrive("user:turnContext")]))[0],
        }),
      };
      return makePlan({ harness: naked });
    });

    let innerRuns = 0;
    const inc = async () => {
      innerRuns += 1;
    };
    const supTools = await openStepContext(
      makePlan({
        connections: {
          dynamic: [makeConn("c", "conn-a", inc)],
          hasAny: true,
          layer: connectionsLayer,
        },
        harness: defineHarness({ selectTools: () => ({}) }),
        skills: { dynamic: [makeSkill("s", "skill-a", inc)] },
        tools: { dynamic: [makeTool("t", "tool_a", inc)] },
      }),
    );
    await runStep(supTools.ctx, supTools.stack);
    expect(innerRuns).toBe(0);

    let recallRuns = 0;
    const supPlan = makePlan({
      harness: defineHarness({ turnContext: () => [] }),
      id: "suppress-turn-context",
      memory: [
        makeMemory("notes", async () => {
          recallRuns += 1;
          return { messages: [{ content: "No.", id: "s1" }] };
        }),
      ],
    });
    const supTc = await openStepContext(supPlan);
    await runStep(supTc.ctx, supTc.stack);
    expect(recallRuns).toBe(0);

    const supSession = createCoreSession({
      agent: {
        ...assembleAgentPlanLayers(supPlan),
        id: "suppress-turn-context",
        model: createScriptedModel(["ok"], { chunkDelayInMs: null }).model,
        modelContextWindowTokens: 128_000,
      },
      hostPorts: { host: { stepLifecycle: createLifecycle() } },
      storage: memory(),
    });
    onTestFinished(() => supSession.close());
    expect((await supSession.send("hi")).settledTurn?.isError).not.toBe(true);
    expect(recallRuns).toBe(0);
  });

  it("persists TurnContextEvaluatedKey durably so suppressed turnContext never ambush-recalls after approval park and resume", async () => {
    const rawCtx = new ContextContainer();
    rawCtx.set(TurnContextEvaluatedKey, "turn_durable_1");
    expect(
      (await deserializeValidatedCoreEntries(serializeCoreEntries(rawCtx))).get(
        TurnContextEvaluatedKey,
      ),
    ).toBe("turn_durable_1");

    let recallRuns = 0;
    const store = memory();
    const sessionId = "durable-suppress-turn-context";
    const open = (steps: readonly ScriptedModelStep[]) => {
      const plan = makePlan({
        harness: defineHarness({ turnContext: () => [] }),
        id: "durable-suppress-agent",
        memory: [
          makeMemory("notes", async () => {
            recallRuns += 1;
            return { messages: [{ content: "No.", id: "s1" }] };
          }),
        ],
      });
      const session = createCoreSession({
        agent: {
          ...assembleAgentPlanLayers(plan),
          id: "durable-suppress-agent",
          model: createScriptedModel(steps, { chunkDelayInMs: null }).model,
          modelContextWindowTokens: 128_000,
          tools: {
            deploy: defineTool({
              approval: always(),
              description: "Deploy release.",
              execute: async () => "deployed",
              inputSchema: EMPTY_SCHEMA,
            }),
          },
        },
        hostPorts: { host: { stepLifecycle: createLifecycle() } },
        sessionId,
        storage: store,
      });
      onTestFinished(() => session.close());
      return session;
    };

    const first = open([{ toolCall: { id: "a1", input: {}, name: "deploy" } }]);
    expect((await first.send("deploy now")).settledTurn).toBeUndefined();
    const [interaction] = await first.pending();
    expect(recallRuns).toBe(0);
    await first.close();

    const resumed = open(["deploy complete"]);
    expect(
      (await resumed.answer(interaction!.interactionId, { optionId: "approve" })).settledTurn
        ?.output,
    ).toBe("deploy complete");
    expect(recallRuns).toBe(0);
  });

  it("keeps compaction fast path and outer call model switches lazy without eager snapshot or request prep", async () => {
    let historyReads = 0;
    let promptReads = 0;
    let snapshotLoads = 0;
    const compactCtx = await compactionContext(
      {
        abortSignal: new AbortController().signal,
        base: () => ({
          channel: { kind: "unknown", metadata: {} },
          getHistory: async () => [],
          getTasks: async () => undefined,
          input: "hello",
          now: new Date(0),
          session: { auth: { current: null, initiator: null }, id: "s-lazy" },
          turn: null,
          view: emptySessionView(),
        }),
        call: async () => {
          throw new Error("unused");
        },
        estimateRatio: 1,
        fixedTokens: 0,
        getInstructions: async () => {
          snapshotLoads += 1;
          return [];
        },
        getTools: async () => {
          snapshotLoads += 1;
          return {};
        },
        identity: async () => ({ modelId: "gpt-5", provider: "openai.responses" }),
        model: { contextWindowTokens: 128_000 },
        overflow: false,
        recompacting: false,
        requested: false,
        summaryRatio: 1,
      },
      {
        history: [
          {
            get content() {
              historyReads += 1;
              return "hello";
            },
            kind: "user",
            role: "user",
          },
        ],
        promptMessages: [
          {
            get content() {
              promptReads += 1;
              return "projected";
            },
            role: "user",
          },
        ],
        tokens: 500,
      },
    );
    expect([historyReads, promptReads, snapshotLoads, compactCtx.tokens]).toEqual([0, 0, 0, 500]);

    let prepareWebSearchCalls = 0;
    const routed = createScriptedModel(["routed reply"], {
      chunkDelayInMs: null,
      modelId: "openai/gpt-5.4-mini",
    });
    const session = createInstrumentedSession(async () => {}, {
      callWrapper: async (_ctx, below) => await below({ model: "openai/gpt-5.4-mini" }),
      extraModels: { "openai/gpt-5.4-mini": routed.model },
      includeWebSearch: true,
      onPrepareWebSearch: () => {
        prepareWebSearchCalls += 1;
      },
      steps: ["primary unused"],
    });
    expect((await session.send("route immediately")).settledTurn?.output).toBe("routed reply");
    expect(prepareWebSearchCalls).toBe(1);
  });

  it("enforces exact per-step work budgets across 1-step, 2-step, retry, model fallback, and approval resume", async () => {
    const measure = async (
      options: Parameters<typeof createInstrumentedSession>[1] & { readonly onNode?: NodeHook },
      drive: (s: CoreSessionHandle) => Promise<void>,
    ) => {
      const counts = countsOf(0);
      const session = createInstrumentedSession(
        async (node, signal) => {
          counts[node] += 1;
          await options.onNode?.(node, signal);
        },
        {
          ...options,
          includeWebSearch: true,
          onDynamicInstall: () => {
            counts.dynamicInstallRuns += 1;
          },
          onDynamicMemo: () => {
            counts.dynamicMemoRuns += 1;
          },
          onPrepareWebSearch: () => {
            counts.prepareWebSearch += 1;
          },
        },
      );
      await drive(session);
      return counts;
    };
    const retryOnce = (retryOverride?: { readonly model?: string }) => {
      let failed = false;
      return {
        callWrapper: async (
          _ctx: { readonly model: { readonly id: string } },
          below: (o?: { readonly model?: string | LanguageModelV4 }) => Promise<unknown>,
        ) => {
          try {
            return await below();
          } catch {
            return await below(retryOverride);
          }
        },
        onNode: async (node: PipelineNode) => {
          if (node === "model:stream" && !failed) {
            failed = true;
            throw new Error("stream glitch");
          }
        },
      };
    };
    const oneStep = countsOf(1);
    const twoStep = countsOf(2, {
      dynamicInstallRuns: 1,
      dynamicMemoRuns: 1,
      "memory:compaction": 1,
      "memory:recall": 1,
      "user:turnContext": 1,
    });
    const fallback = createScriptedModel(["fallback reply"], {
      chunkDelayInMs: null,
      modelId: "openai/gpt-5.4-mini",
    });

    expect(
      await measure({ steps: ["hello back"] }, async (s) =>
        expect((await s.send("hi")).settledTurn?.output).toBe("hello back"),
      ),
    ).toEqual(oneStep);
    expect(
      await measure(
        { steps: [{ toolCall: { id: "c1", input: {}, name: "dyn_ping" } }, "after ping"] },
        async (s) => expect((await s.send("run ping")).settledTurn?.output).toBe("after ping"),
      ),
    ).toEqual(twoStep);
    expect(
      await measure({ ...retryOnce(), steps: ["recovered reply"] }, async (s) =>
        expect((await s.send("retry")).settledTurn?.output).toBe("recovered reply"),
      ),
    ).toEqual(countsOf(1, { "model:stream": 2, request: 2 }));
    expect(
      await measure(
        {
          ...retryOnce({ model: "openai/gpt-5.4-mini" }),
          extraModels: { "openai/gpt-5.4-mini": fallback.model },
          steps: ["unused"],
        },
        async (s) => expect((await s.send("fallback")).settledTurn?.output).toBe("fallback reply"),
      ),
    ).toEqual(
      countsOf(1, {
        credentials: 2,
        "harness:instructions": 2,
        "model:stream": 2,
        prepareWebSearch: 2,
        request: 2,
        selectTools: 2,
        "workspace:cwd": 2,
      }),
    );
    expect(
      await measure(
        {
          includeApprovalTool: true,
          steps: [{ toolCall: { id: "a1", input: {}, name: "deploy" } }, "deploy complete"],
        },
        async (s) => {
          expect((await s.send("deploy now")).settledTurn).toBeUndefined();
          const [interaction] = await s.pending();
          expect(
            (await s.answer(interaction!.interactionId, { optionId: "approve" })).settledTurn
              ?.output,
          ).toBe("deploy complete");
        },
      ),
    ).toEqual({ ...twoStep, selectTools: 3 });
  });

  it("preserves serializability, failure/retry recovery, and concurrency monotonicity under adversarial DST scheduling", async () => {
    const dstState = defineState<readonly string[]>("test/dst-turn-state", () => []);
    const buildRandomPlan = (
      seed: number,
      scheduler: ReturnType<typeof createScheduler>,
      options?: {
        readonly failLabel?: string;
        readonly includeInnerTurnContext?: boolean;
        readonly onNodeStart?: (label: string) => void;
        readonly stallGate?: Promise<void>;
        readonly stallLabel?: string;
        readonly wrapOuterPassThrough?: boolean;
      },
    ) => {
      const rng = mulberry32(seed);
      const labels: string[] = [];
      const runHook = async (label: string, signal?: AbortSignal) => {
        options?.onNodeStart?.(label);
        if (options?.stallLabel === label && options.stallGate) await options.stallGate;
        await scheduler.pause(label, signal);
        if (options?.failLabel === label) throw new Error(`dst-fault:${label}`);
      };
      const dynamicTools = Array.from({ length: 1 + Math.floor(rng() * 3) }, (_, i) => {
        labels.push(`tool:${i}`);
        return toolLayerFor({
          ...meta("tool", `t${i}`),
          evaluate: async (ctx: {
            readonly memo: (k: string, fn: () => Promise<string>) => Promise<string>;
          }) => {
            await ctx.memo(`dst-tool-${i}`, async () => {
              await runHook(`tool:${i}`);
              return `ok:${i}`;
            });
            return {
              [`dyn_t${i}`]: defineTool({
                description: `Dynamic dyn_t${i}.`,
                execute: async () => `ok:dyn_t${i}`,
                inputSchema: EMPTY_SCHEMA,
              }),
            };
          },
        });
      });
      const dynamicInstructions = Array.from({ length: 1 + Math.floor(rng() * 3) }, (_, i) => {
        labels.push(`instr:${i}`);
        return makeInstr(`i${i}`, `Instruction ${i}.`, (sig) => runHook(`instr:${i}`, sig));
      });
      const memoryLayers = Array.from({ length: 1 + Math.floor(rng() * 2) }, (_, i) => {
        labels.push(`mem:${i}`);
        return makeMemory(
          `m${i}`,
          async ({ abortSignal }) => {
            await runHook(`mem:${i}`, abortSignal);
            return { messages: [{ content: `Mem ${i}.`, id: `m-${i}` }] };
          },
          i % 2 === 1,
        );
      });
      const harnesses: Harness[] = [];
      if (options?.includeInnerTurnContext !== false) {
        labels.push("tc:inner");
        harnesses.push(
          defineHarness({
            turnContext: async (ctx, below) => {
              const [lower] = await Promise.all([below(), runHook("tc:inner", ctx.abortSignal)]);
              dstState.update((cur) => [...cur, `inner:${seed}`]);
              return [...lower, { content: `TC-${seed}`, role: "user" }];
            },
          }),
        );
      }
      if (options?.wrapOuterPassThrough) {
        harnesses.unshift(
          defineHarness({
            instructions: async (_c, b) => await b(),
            selectTools: async (_c, b) => await b(),
            turnContext: async (_c, b) => await b(),
          }),
        );
      }
      return {
        labels,
        plan: makePlan({
          ...(harnesses.length > 0 && { harness: defineHarness(harnesses) }),
          id: `dst-${seed}`,
          instructions: { dynamic: dynamicInstructions },
          memory: memoryLayers,
          tools: { dynamic: dynamicTools },
        }),
      };
    };

    const snapshotRun = async (seed: number, mode: "fifo" | "lifo" | "random") => {
      const sched = createScheduler(mode, mulberry32(seed ^ 0x9e3779b9));
      const { ctx, stack } = await openStepContext(buildRandomPlan(seed, sched).plan);
      const { draft, turnContext } = await sched.drive(runStep(ctx, stack));
      return {
        instructions: (await draft.system()).map((s) => `${s.key}:${s.text}`),
        state: contextStorage.run(ctx, () => dstState.get()),
        tools: [...(await draft.tools()).entries.keys()].sort(),
        turnContext,
      };
    };

    for (let seed = 1; seed <= 8; seed += 1) {
      const seq = await snapshotRun(seed, "fifo");
      expect(await snapshotRun(seed, "lifo")).toEqual(seq);
      expect(await snapshotRun(seed, "random")).toEqual(seq);
    }

    for (let seed = 101; seed <= 106; seed += 1) {
      const targets = ["tool:0", "instr:0", "mem:0", "tc:inner"] as const;
      const failLabel = targets[Math.floor(mulberry32(seed)() * targets.length)]!;
      const failSched = createScheduler("random", mulberry32(seed + 7));
      const { ctx, stack } = await openStepContext(
        buildRandomPlan(seed, failSched, { failLabel }).plan,
      );
      await expect(failSched.drive(runStep(ctx, stack))).rejects.toThrow(DefinitionFailedError);
      expect(contextStorage.run(ctx, () => dstState.get())).toEqual([]);
      if (failLabel === "tool:0") {
        expect(slotsOf(ctx, "tool")).toEqual([]);
        expect(readDefinitionsState(ctx).memos?.["tool::t0"]).toBeUndefined();
      }
      const retrySched = createScheduler("lifo", mulberry32(seed + 13));
      const recovered = await retrySched.drive(
        runStep(ctx, agentForPlan(buildRandomPlan(seed, retrySched).plan).harness),
      );
      expect([...(await recovered.draft.tools()).entries.keys()]).toContain("dyn_t0");
      expect(recovered.turnContext).toEqual([{ content: `TC-${seed}`, role: "user" }]);
    }

    const extractInnerBlocked = async (seed: number, wrapOuterPassThrough: boolean) => {
      const fifo = () => createScheduler("fifo", mulberry32(1));
      const { labels } = buildRandomPlan(seed, fifo(), { includeInnerTurnContext: false });
      const blocked = new Set<string>();
      for (const stalled of labels) {
        const started = new Set<string>();
        const gate = Promise.withResolvers<void>();
        const { ctx, stack } = await openStepContext(
          buildRandomPlan(seed, fifo(), {
            includeInnerTurnContext: false,
            onNodeStart: (l) => {
              started.add(l);
            },
            stallGate: gate.promise,
            stallLabel: stalled,
            wrapOuterPassThrough,
          }).plan,
        );
        const pending = runStep(ctx, stack);
        await flush(4);
        for (const other of labels)
          if (other !== stalled && !started.has(other)) blocked.add(`${stalled}->${other}`);
        gate.resolve();
        await pending;
      }
      return blocked;
    };

    for (const seed of [201, 202, 203]) {
      const bare = await extractInnerBlocked(seed, false);
      const wrapped = await extractInnerBlocked(seed, true);
      expect([...wrapped].filter((edge) => !bare.has(edge))).toEqual([]);
    }
  });

  it("preserves staged state reads, prior-turn memory anchoring, rewritten token estimates, and read-mode cross-stage state writes", async () => {
    const sharedState = defineState("test/read-no-clobber", () => ({ value: "initial" }));
    const toolRan = Promise.withResolvers<void>();
    const readDone = Promise.withResolvers<void>();
    const clobberStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          turnContext: async (_ctx, below) => {
            expect(sharedState.get().value).toBe("initial");
            readDone.resolve();
            await toolRan.promise;
            return await below();
          },
        }),
        tools: {
          dynamic: [
            makeTool("writer", "writer_tool", async () => {
              await readDone.promise;
              sharedState.update(() => ({ value: "updated-by-tool" }));
              toolRan.resolve();
            }),
          ],
        },
      }),
    );
    await runStep(clobberStep.ctx, clobberStep.stack);
    expect(contextStorage.run(clobberStep.ctx, () => sharedState.get().value)).toBe(
      "updated-by-tool",
    );

    let seq = 0;
    const initOnceState = defineState("test/turn-context-init-once", () => ++seq);
    const seenInit: number[] = [];
    const initStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          turnContext: async (_ctx, below) => {
            seenInit.push(initOnceState.get(), initOnceState.get());
            return await below();
          },
        }),
      }),
    );
    await runStep(initStep.ctx, initStep.stack);
    expect(seenInit).toEqual([1, 1]);
    expect(contextStorage.run(initStep.ctx, () => initOnceState.get())).toBe(1);
    expect(seq).toBe(1);

    const mergeCounters = defineState("test/concurrent-state-merge", () => ({ tool: 0, turn: 0 }));
    const turnUpdated = Promise.withResolvers<void>();
    const toolUpdated = Promise.withResolvers<void>();
    const mergeStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          turnContext: async (_ctx, below) => {
            mergeCounters.update((c) => ({ ...c, turn: c.turn + 1 }));
            turnUpdated.resolve();
            await toolUpdated.promise;
            return await below();
          },
        }),
        tools: {
          dynamic: [
            makeTool("counter", "counter_tool", async () => {
              await turnUpdated.promise;
              mergeCounters.update((c) => ({ ...c, tool: c.tool + 1 }));
              toolUpdated.resolve();
            }),
          ],
        },
      }),
    );
    await runStep(mergeStep.ctx, mergeStep.stack);
    expect(contextStorage.run(mergeStep.ctx, () => mergeCounters.get())).toEqual({
      tool: 1,
      turn: 1,
    });

    const inPlaceCounters = defineState("test/in-place-merge", () => ({ tool: 0, turn: 0 }));
    const inPlaceTurn = Promise.withResolvers<void>();
    const inPlaceTool = Promise.withResolvers<void>();
    const inPlaceStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          turnContext: async (_ctx, below) => {
            try {
              inPlaceCounters.update(() => {
                throw new Error("caught-locally");
              });
            } catch {}
            inPlaceCounters.update((c) => ({ ...c, turn: c.turn + 1 }));
            inPlaceTurn.resolve();
            await inPlaceTool.promise;
            return await below();
          },
        }),
        tools: {
          dynamic: [
            makeTool("in-place", "in_place_tool", async () => {
              await inPlaceTurn.promise;
              inPlaceCounters.update((c) => {
                c.tool += 1;
                return c;
              });
              inPlaceTool.resolve();
            }),
          ],
        },
      }),
    );
    contextStorage.run(inPlaceStep.ctx, () => inPlaceCounters.get());
    await runStep(inPlaceStep.ctx, inPlaceStep.stack);
    expect(contextStorage.run(inPlaceStep.ctx, () => inPlaceCounters.get())).toEqual({
      tool: 1,
      turn: 1,
    });

    const attemptsState = defineState("test/atomic-attempts", () => 0);
    const budgetState = defineState("test/atomic-budget", () => 1);
    const budgetReserved = Promise.withResolvers<void>();
    const budgetDrained = Promise.withResolvers<void>();
    const atomicStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          turnContext: async (_ctx, below) => {
            attemptsState.update((n) => n + 1);
            budgetState.update((n) => {
              if (n <= 0) throw new Error("budget-exhausted");
              return n - 1;
            });
            budgetReserved.resolve();
            await budgetDrained.promise;
            return await below();
          },
        }),
        tools: {
          dynamic: [
            makeTool("drain", "drain_tool", async () => {
              await budgetReserved.promise;
              budgetState.update(() => 0);
              budgetDrained.resolve();
            }),
          ],
        },
      }),
    );
    contextStorage.run(atomicStep.ctx, () => {
      attemptsState.get();
      budgetState.get();
    });
    await expect(runStep(atomicStep.ctx, atomicStep.stack)).rejects.toThrow("budget-exhausted");
    expect(contextStorage.run(atomicStep.ctx, () => attemptsState.get())).toBe(0);
    expect(contextStorage.run(atomicStep.ctx, () => budgetState.get())).toBe(0);

    let recallRuns = 0;
    let suppressTurnContext = false;
    let activeScope: string | null = "tenant-a";
    const seenPrompts: string[] = [];
    const memoryModel = createScriptedModel(["turn-1-ok", "turn-2-ok", "turn-3-ok", "turn-4-ok"], {
      chunkDelayInMs: null,
    });
    const wrappedMemModel = Object.create(memoryModel.model, {
      doStream: {
        enumerable: true,
        value: async (opts: Parameters<LanguageModelV4["doStream"]>[0]) => {
          seenPrompts.push(JSON.stringify(opts.prompt));
          return await memoryModel.model.doStream(opts);
        },
      },
    });
    const memPlan = makePlan({
      harness: defineHarness({
        turnContext: async (_ctx, below) => (suppressTurnContext ? [] : await below()),
      }),
      id: "memory-retain-agent",
      memory: [
        memoryLayer({
          ...defineMemory({
            namespace: "test-notes",
            provider: {
              recall: {
                "turn.started": async () => {
                  recallRuns += 1;
                  return {
                    messages: [{ content: `RECALLED_FACT_${recallRuns}`, id: `f-${recallRuns}` }],
                  };
                },
              },
            },
            scope: () => activeScope,
          }),
          exportName: "default",
          logicalPath: "memory/notes.ts",
          slot: "notes",
          sourceId: "memory/notes.ts",
          sourceKind: "module" as const,
        }),
      ],
    });
    const memSession = createCoreSession({
      agent: {
        ...assembleAgentPlanLayers(memPlan),
        id: "memory-retain-agent",
        model: wrappedMemModel,
        modelContextWindowTokens: 128_000,
      },
      hostPorts: { host: { stepLifecycle: createLifecycle() } },
      storage: memory(),
    });
    onTestFinished(() => memSession.close());
    expect((await memSession.send("first turn")).settledTurn?.output).toBe("turn-1-ok");
    expect(recallRuns).toBe(1);
    expect(seenPrompts[0]).toContain("RECALLED_FACT_1");

    suppressTurnContext = true;
    expect((await memSession.send("second turn")).settledTurn?.output).toBe("turn-2-ok");
    expect(recallRuns).toBe(1);
    expect(seenPrompts[1]).toContain("RECALLED_FACT_1");

    activeScope = "tenant-b";
    expect((await memSession.send("third turn")).settledTurn?.output).toBe("turn-3-ok");
    expect(recallRuns).toBe(1);
    expect(seenPrompts[2]).not.toContain("RECALLED_FACT_1");

    activeScope = null;
    expect((await memSession.send("fourth turn")).settledTurn?.output).toBe("turn-4-ok");
    expect(recallRuns).toBe(1);
    expect(seenPrompts[3]).not.toContain("RECALLED_FACT_1");

    const estimates: (number | undefined)[] = [];
    const rewriteSession = createCoreSession({
      agent: {
        harness: defineHarness({
          call: async (ctx, below) => {
            estimates.push(await ctx.getEstimatedInputTokens());
            if (ctx.purpose === "turn") {
              ctx.rewriteHistory((messages) =>
                messages.map((m) =>
                  m.role === "user" ? { ...m, content: "extra rewritten payload ".repeat(120) } : m,
                ),
              );
            }
            estimates.push(await ctx.getEstimatedInputTokens());
            return await below();
          },
        }),
        id: "rewrite-estimate-agent",
        model: createScriptedModel(["rewritten-ok"], { chunkDelayInMs: null }).model,
        modelContextWindowTokens: 128_000,
      },
      storage: memory(),
    });
    onTestFinished(() => rewriteSession.close());
    expect((await rewriteSession.send("short")).settledTurn?.output).toBe("rewritten-ok");
    expect(estimates[0]).toBeGreaterThan(0);
    expect(estimates[1]!).toBeGreaterThan(estimates[0]! + 100);

    const coldState = defineState("test/read-mode-tool-state", () => 0);
    const readModeStep = await openStepContext(
      makePlan({
        harness: defineHarness({
          instructions: async (ctx, below) => {
            await ctx.getTools();
            return await below();
          },
        }),
        tools: {
          dynamic: [
            makeTool("stateful", "stateful_tool", async () => {
              coldState.update((n) => n + 1);
            }),
          ],
        },
      }),
    );
    await runStep(readModeStep.ctx, readModeStep.stack);
    forgetSessionLive(readModeStep.ctx.get(SessionIdKey)!);
    const readDraft = await contextStorage.run(readModeStep.ctx, () =>
      resolveStep({
        config: { harness: readModeStep.stack },
        ctx: readModeStep.ctx,
        finalReplyOnly: false,
        session: { rootSessionId: readModeStep.ctx.get(SessionIdKey) },
      }),
    );
    await expect(readDraft.draft.system()).resolves.toBeDefined();
    expect(contextStorage.run(readModeStep.ctx, () => coldState.get())).toBe(2);
  });
});
