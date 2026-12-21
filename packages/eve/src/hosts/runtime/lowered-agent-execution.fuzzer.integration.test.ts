// @linux-only: lowered AgentConfig execution fuzzer over fenced-channel-runtime and JustBashSandbox
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { defineState } from "#definitions/authoring/state.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { mockModel, type MockModelRequest, type MockModelResponse } from "#evals/mock-model.js";
import { deriveRunFacts } from "#evals/runner/derive-run-facts.js";
import { createFencedChannelRuntime } from "#hosts/runtime/fenced-channel-runtime.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { createStreamChecker } from "#protocol/stream-checker.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { defineHook } from "#public/hooks/index.js";
import { defineParentSandbox } from "#definitions/authoring/sandbox.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { inheritParentModel } from "#subagents/inherit-parent-model.js";
import { defineTool, disableTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";
import { sleep as builtinSleepTool } from "#tools/provided/sleep.js";
import { resolveInlineScheduleCollections } from "#schedules/tools/layers.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import {
  readScheduleCollectionSource,
  stampScheduleCollectionSource,
} from "#shared/schedule-collection-definition.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineChannel } from "#definitions/authoring/channel.js";

interface Rng {
  next(): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
}

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    bool: (probability = 0.5) => next() < probability,
    next,
    pick: (items) => items[Math.floor(next() * items.length)]!,
  };
}

interface SeedFeatures {
  readonly defaultTools: boolean;
  readonly disableAgentTool: boolean;
  readonly hasDescription: boolean;
  readonly hasDualExtensions: boolean;
  readonly hasDynamicInheritSubagent: boolean;
  readonly hasHooks: boolean;
  readonly hasParentSandboxChild: boolean;
  readonly hasSandbox: boolean;
  readonly hasSchedules: boolean;
  readonly hasSleepTool: boolean;
  readonly hasStaticSubagent: boolean;
  readonly hasWorkflowSelfCall: boolean;
  readonly retention: number | undefined;
  readonly toolExposure: "default" | "deferred" | false;
}

function generateFeatures(seed: number): SeedFeatures {
  const rng = mulberry32(seed);
  const hasSandbox = rng.bool(0.5);
  return {
    defaultTools: rng.bool(0.75),
    disableAgentTool: rng.bool(0.35),
    hasDescription: rng.bool(0.5),
    hasDualExtensions: rng.bool(0.5),
    hasDynamicInheritSubagent: rng.bool(0.5),
    hasHooks: rng.bool(0.65),
    hasParentSandboxChild: hasSandbox && rng.bool(0.65),
    hasSandbox,
    hasSchedules: rng.bool(0.4),
    hasSleepTool: rng.bool(0.35),
    hasStaticSubagent: rng.bool(0.7),
    hasWorkflowSelfCall: rng.bool(0.35),
    retention: rng.bool(0.35) ? 0 : undefined,
    toolExposure: rng.pick(["default", "default", "deferred", false] as const),
  };
}

function buildExtension(label: string) {
  return {
    skills: {
      guide: Object.assign(
        defineSkill({
          content: `STATIC_GUIDE_BODY_${label}`,
          description: `Static guide for ${label}.`,
        }),
        { name: "shared-guide" },
      ),
      playbooks: defineDynamic(() => ({
        guide: defineSkill({
          content: `PLAYBOOK_BODY_${label}`,
          description: `Dynamic playbook for ${label}.`,
        }),
      })),
    },
    tools: {
      ping: defineDynamic(() =>
        defineTool({
          description: `Ping tool for ${label}.`,
          execute: async () => ({ pong: label }),
          inputSchema: z.object({}),
        }),
      ),
    },
  };
}

function extractTaskResultBody(request: MockModelRequest, toolName: string): string | undefined {
  const pattern = new RegExp(
    `<task_result [^>]*tool="${toolName}"[^>]*>([\\s\\S]*?)</task_result>`,
    "g",
  );
  for (const message of [...request.messages].reverse()) {
    if (message.role !== "user") continue;
    const bodies = [...message.text.matchAll(pattern)].map((match) => match[1]!);
    if (bodies.length > 0) return bodies.at(-1);
  }
  return undefined;
}

async function drainUntilTurnSettled(
  runtime: ReturnType<typeof createFencedChannelRuntime>,
  sessionId: string,
  timeoutMs = 2_500,
): Promise<readonly SessionStreamEvent[]> {
  const ac = new AbortController();
  const stream = await runtime.getEventStream(sessionId, { follow: true, signal: ac.signal });
  const reader = stream.getReader();
  const events: SessionStreamEvent[] = [];
  const deadline = new Promise<"timeout">((resolve) =>
    setTimeout(() => resolve("timeout"), timeoutMs),
  );
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === "timeout") {
        ac.abort();
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for turn.settled; saw=[${events.map((e) => e.type).join(",")}]`,
        );
      }
      if (next.done) break;
      events.push(next.value);
      if (next.value.type === "turn.settled" || next.value.type === "session.ended") break;
    }
  } finally {
    ac.abort();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return events;
}

async function checkStreamContract(
  runtime: ReturnType<typeof createFencedChannelRuntime>,
  sessionId: string,
): Promise<readonly unknown[]> {
  const stream = await runtime.getLineStream(sessionId, { follow: false });
  const reader = stream.getReader();
  const checker = createStreamChecker();
  const violations: unknown[] = [];
  let position = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (isStoredLine(value)) {
        violations.push(...checker.check(value, position));
        position += 1;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return violations;
}

async function runLoweredSeed(seed: number, features: SeedFeatures): Promise<void> {
  const hookEvents: string[] = [];
  const calledExtTools: string[] = [];
  const expectedSubagents: string[] = [];
  const expectedSkills: string[] = [];

  if (features.toolExposure !== false && features.hasStaticSubagent) {
    expectedSubagents.push("worker");
  }
  if (features.toolExposure !== false && features.hasDynamicInheritSubagent) {
    expectedSubagents.push("dyn_worker");
  }
  if (features.toolExposure !== false && features.hasParentSandboxChild) {
    expectedSubagents.push("parent_worker");
  }
  if (features.hasDualExtensions) {
    expectedSkills.push("extA__guide", "extB__guide");
    calledExtTools.push("extA__ping", "extB__ping");
  }

  let workerSeenTaskWait = false;
  let dynProbeCalled = false;

  const rootModel = mockModel({
    modelId: `fuzz-root-${seed}`,
    respond(request: MockModelRequest): MockModelResponse | string {
      if (request.lastUserMessage?.startsWith("WF_SELF_PROBE_")) {
        return `WF_SELF_OK:${request.lastUserMessage}`;
      }
      if (request.lastUserMessage?.startsWith("RUN_dyn_worker_")) {
        if (!request.toolResults.some((r) => r.name === "dyn_probe")) {
          if (!request.tools.some((t) => t.name === "dyn_probe")) {
            throw new Error(
              `Seed ${seed}: dynamic subagent dyn_worker lost sibling tool dyn_probe`,
            );
          }
          return { toolCalls: [{ input: {}, name: "dyn_probe" }] };
        }
        return `DYN_WORKER_OK:${request.lastUserMessage}`;
      }
      const offeredNames = new Set(request.tools.map((t) => t.name));

      if (features.disableAgentTool && offeredNames.has("agent")) {
        throw new Error(`Seed ${seed}: disableTool() agent tool was exposed to the model`);
      }

      if (features.toolExposure === false) {
        for (const forbidden of ["agent", "worker", "dyn_worker", "parent_worker"]) {
          if (offeredNames.has(forbidden)) {
            throw new Error(`Seed ${seed}: hidden tool "${forbidden}" was exposed when tool:false`);
          }
        }
      }

      const calledTools = new Set(request.toolResults.map((r) => r.name));
      if (features.hasSleepTool && !calledTools.has("sleep")) {
        return { toolCalls: [{ input: { seconds: 0.01 }, name: "sleep" }] };
      }
      if (features.hasWorkflowSelfCall && !calledTools.has("wf_self_call")) {
        return { toolCalls: [{ input: {}, name: "wf_self_call" }] };
      }
      const loadedSkills = new Set(
        request.toolResults
          .filter((r) => r.name === SKILL_TOOL_NAME && typeof r.output === "string")
          .map((r) => {
            const match = /PLAYBOOK_BODY_(ext[AB])/.exec(r.output as string);
            return match ? `${match[1]}__guide` : "";
          }),
      );

      for (const extTool of calledExtTools) {
        if (!calledTools.has(extTool)) {
          return { toolCalls: [{ input: {}, name: extTool }] };
        }
      }

      for (const skillName of expectedSkills) {
        if (!loadedSkills.has(skillName)) {
          return { toolCalls: [{ input: { name: skillName }, name: SKILL_TOOL_NAME }] };
        }
      }

      for (const subName of expectedSubagents) {
        if (!calledTools.has(subName)) {
          return {
            toolCalls: [{ input: { message: `RUN_${subName}_${seed}` }, name: subName }],
          };
        }
        const taskBody = extractTaskResultBody(request, subName);
        if (taskBody === undefined) {
          if (!offeredNames.has(TASK_WAIT_TOOL_NAME)) {
            throw new Error(
              `Seed ${seed}: detached subagent "${subName}" did not offer ${TASK_WAIT_TOOL_NAME}`,
            );
          }
          workerSeenTaskWait = true;
          return { toolCalls: [{ input: {}, name: TASK_WAIT_TOOL_NAME }] };
        }
      }

      return `SEED_${seed}_OK`;
    },
  });

  const workerModel = mockModel({
    modelId: `fuzz-worker-${seed}`,
    respond: (req) => `WORKER_OK:${req.lastUserMessage ?? ""}`,
  });

  const parentChildModel = mockModel({
    modelId: `fuzz-parent-child-${seed}`,
    respond: (req) => {
      if (req.toolResults.some((r) => r.name === "bash")) {
        return `PARENT_SANDBOX_OK:${seed}`;
      }
      return { toolCalls: [{ input: { command: `printf PARENT_CHILD_${seed}` }, name: "bash" }] };
    },
  });

  const dynWorkerModel = mockModel({
    modelId: `fuzz-dyn-worker-${seed}`,
    respond: (req) => `DYN_WORKER_OK:${req.lastUserMessage ?? ""}`,
  });

  const subagents: Record<string, unknown> = {};
  if (features.hasStaticSubagent) {
    subagents.worker = {
      description: "Static worker subagent.",
      model: workerModel,
    };
  }
  if (features.hasDynamicInheritSubagent) {
    subagents.dyn_worker = Object.assign(
      defineDynamic((ctx) =>
        inheritParentModel(
          defineAgent({
            description: "Dynamic inherited-model worker.",
            model: ctx.model.id || "openai/gpt-5.4",
            modelContextWindowTokens: 128_000,
          }),
        ),
      ),
      {
        ...(features.hasSandbox && { sandbox: JustBashSandbox.environment() }),
        tools: {
          dyn_probe: defineTool({
            description: "Sibling probe tool on dynamic subagent.",
            execute: async (_input, ctx) => {
              if (features.hasSandbox) {
                const sb = await ctx.getSandbox();
                if (!sb) throw new Error(`Seed ${seed}: dyn_probe failed to get sandbox`);
              }
              dynProbeCalled = true;
              return { probed: seed };
            },
            inputSchema: z.object({}),
          }),
        },
      },
    );
  }
  if (features.hasParentSandboxChild) {
    subagents.parent_worker = {
      description: "Subagent inheriting parent sandbox.",
      model: parentChildModel,
      sandbox: defineParentSandbox(),
    };
  }

  const scheduleCollection = features.hasSchedules
    ? defineDynamicSchedules({
        auth: () => null,
        description: "Fuzz dynamic schedule collection.",
        inputSchema: z.object({ tag: z.string() }),
        run: () => {},
        scope: () => "fuzz",
      })
    : undefined;

  const extraTools: Record<string, unknown> = {
    ...(features.disableAgentTool && { agent: disableTool() }),
    ...(features.hasSleepTool && { sleep: builtinSleepTool }),
    ...(features.hasWorkflowSelfCall && {
      wf_self_call: defineWorkflowTool({
        description: "Calls ctx.agent('agent') from inside a workflow tool.",
        execute: async (_input, ctx) => {
          const agentKeys = Object.keys(ctx.agents);
          if (!agentKeys.includes("agent")) {
            throw new Error(
              `Seed ${seed}: ctx.agents missing root "agent": ${agentKeys.join(",")}`,
            );
          }
          const response = await ctx.agent("agent").send(`WF_SELF_PROBE_${seed}`);
          const result = await response.result();
          return { reply: result.reply ?? null };
        },
        inputSchema: z.object({}),
      }),
    }),
  };

  const config: RuntimeAgentDefinition = {
    defaultTools: features.defaultTools,
    ...(features.hasDescription && { description: `Fuzz root agent ${seed}.` }),
    ...(features.hasDualExtensions && {
      extensions: {
        extA: buildExtension("extA"),
        extB: buildExtension("extB"),
      } as never,
    }),
    ...(features.hasHooks && {
      hooks: {
        observer: defineHook({
          events: {
            "child.opened"(event) {
              hookEvents.push(`child.opened:${event.data.name}`);
            },
            "turn.started"() {
              hookEvents.push("turn.started");
            },
          },
        }),
      } as never,
    }),
    instructions: `Fuzz agent seed ${seed}.`,
    model: rootModel as never,
    name: `fuzz-agent-${seed}`,
    ...(features.hasSandbox && { sandbox: JustBashSandbox.environment() }),
    ...(scheduleCollection !== undefined && {
      schedules: { reminders: scheduleCollection } as never,
    }),
    ...(Object.keys(subagents).length > 0 && { subagents: subagents as never }),
    ...(features.toolExposure !== "default" && { tool: features.toolExposure }),
    ...(Object.keys(extraTools).length > 0 && { tools: extraTools as never }),
  };

  const sessionAgent = sessionAgentFromConfig(config, {
    id: `fuzz:${seed}`,
    name: `fuzz-agent-${seed}`,
  });
  const routedAgent = {
    ...sessionAgent,
    resolveModel: async (ref: { readonly id: string }) => {
      if (ref.id === `fuzz-root-${seed}`) return rootModel;
      if (ref.id === `fuzz-worker-${seed}`) return workerModel;
      if (ref.id === `fuzz-parent-child-${seed}`) return parentChildModel;
      return dynWorkerModel;
    },
  };

  if (features.hasParentSandboxChild) {
    const graphNode = sessionAgent.roster({}).graph?.nodesByNodeId.get("subagents/parent_worker");
    expect(
      graphNode?.sandboxRegistry.sandbox?.definition.kind,
      `Seed ${seed}: parent_worker must carry kind="parent" in roster.graph`,
    ).toBe("parent");
  }

  const runtime = createFencedChannelRuntime({
    agent: routedAgent,
  });

  try {
    const created = await runtime.createSession({
      adapter: { kind: "http", state: {} },
      auth: null,
      channelName: "http",
      continuationToken: `http:fuzz-session-${seed}`,
      input: { message: `Start ${seed}` },
      ...(features.retention !== undefined && { retention: features.retention }),
    });
    const events = await drainUntilTurnSettled(runtime, created.sessionId);
    const violations = await checkStreamContract(runtime, created.sessionId);
    expect(violations, `Seed ${seed}: stream contract violations`).toEqual([]);

    const facts = deriveRunFacts(events);
    expect(facts.failureCode, `Seed ${seed}: turn failed`).toBeUndefined();
    for (const call of facts.toolCalls) {
      const settledEv = events.find(
        (e) => e.type === "call.settled" && e.data.callId === call.callId,
      );
      expect(
        call.status,
        `Seed ${seed}: tool "${call.name}" failed: ${JSON.stringify(settledEv?.type === "call.settled" ? settledEv.data : call.output)}`,
      ).toBe("completed");
    }

    for (const skill of expectedSkills) {
      expect(
        facts.skillLoads.some((s) => s.skill === skill && s.status === "completed"),
        `Seed ${seed}: expected skill "${skill}" to load`,
      ).toBe(true);
    }

    for (const subName of expectedSubagents) {
      expect(
        facts.subagentCalls.some((c) => c.name === subName && c.status === "completed"),
        `Seed ${seed}: expected deriveRunFacts().subagentCalls to include "${subName}"`,
      ).toBe(true);

      const taskStarted = events.find(
        (e) => e.type === "task.started" && e.data.kind === "agent" && e.data.name === subName,
      );
      expect(taskStarted, `Seed ${seed}: missing task.started for "${subName}"`).toBeDefined();

      const childOpened = events.find(
        (e) =>
          e.type === "child.opened" &&
          taskStarted?.type === "task.started" &&
          e.scope?.taskId === taskStarted.data.taskId,
      );
      expect(
        childOpened,
        `Seed ${seed}: child.opened for "${subName}" missing scope.taskId=${taskStarted?.type === "task.started" ? taskStarted.data.taskId : "?"}`,
      ).toBeDefined();
    }

    if (expectedSubagents.length > 0) {
      expect(
        workerSeenTaskWait,
        `Seed ${seed}: detached subagent never yielded to ${TASK_WAIT_TOOL_NAME}`,
      ).toBe(true);
    }

    if (expectedSubagents.includes("dyn_worker")) {
      expect(dynProbeCalled, `Seed ${seed}: dyn_worker sibling tool dyn_probe never ran`).toBe(
        true,
      );
    }

    if (scheduleCollection !== undefined) {
      expect(
        readScheduleCollectionSource(scheduleCollection, `fuzz-agent-${seed}`),
        `Seed ${seed}: scheduleCollection must be stamped with source identity`,
      ).toMatchObject({ application: `fuzz-agent-${seed}`, collection: "reminders" });
      resolveInlineScheduleCollections({ reminders: scheduleCollection }, `fuzz-other-${seed}`);
      expect(
        readScheduleCollectionSource(scheduleCollection, `fuzz-other-${seed}`),
        `Seed ${seed}: shared scheduleCollection must get distinct application identity`,
      ).toMatchObject({ application: `fuzz-other-${seed}`, collection: "reminders" });
      expect(() =>
        stampScheduleCollectionSource(scheduleCollection, {
          application: `fuzz-agent-${seed}`,
          collection: "reminders",
          logicalPath: "schedules/reminders.ts",
          sourceId: "schedules/reminders.ts",
        }),
      ).not.toThrow();
    }

    if (features.hasHooks) {
      expect(hookEvents, `Seed ${seed}: hook did not observe turn.started`).toContain(
        "turn.started",
      );
      for (const subName of expectedSubagents) {
        expect(hookEvents, `Seed ${seed}: hook did not observe child.opened:${subName}`).toContain(
          `child.opened:${subName}`,
        );
      }
    }
  } finally {
    await runtime.dispose();
  }
}

describe("lowered AgentConfig execution fuzzer", () => {
  const SEED_COUNT = Number(process.env.FUZZ_SEEDS ?? 24);

  it(`preserves stream, subagent, hook, extension, sandbox, and visibility contracts across ${SEED_COUNT} seeds`, async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= SEED_COUNT; seed += 1) {
      try {
        await runLoweredSeed(seed, generateFeatures(seed));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        failures.push(`seed=${seed} (${JSON.stringify(generateFeatures(seed))}): ${msg}`);
      }
    }
    expect(failures, failures.join("\n")).toEqual([]);
  });

  it("preserves channel adapter userState across IGNORED deliveries, emit-data, unknown cancel, and stream cancel", async () => {
    const noteState = defineState("fuzz.adapter.notes", () => [] as string[]);
    const observedNotes: string[][] = [];

    const channel = defineChannel({
      deliver: async (payload) => {
        const text = typeof payload.message === "string" ? payload.message : "";
        const next = [...noteState.get(), text];
        noteState.update(() => next);
        observedNotes.push(next);
        if (text.startsWith("IGNORE:")) {
          return { status: "ignored" };
        }
        return { message: text, status: "deliver" };
      },
      routes: [],
    });

    const agent = await createAgent({
      channels: { fuzz: channel },
      model: mockModel((req) => `ECHO:${req.lastUserMessage ?? ""}`),
      name: "fuzz-channel-agent",
    });

    const runtime = createFencedChannelRuntime({ agent });

    try {
      const unknownCancel = await runtime.dispatchSession({
        command: { deliveryId: "cancel-unknown", kind: "cancel" },
        sessionId: "nonexistent-session",
      });
      expect(unknownCancel).toMatchObject({ status: "no_active_turn" });

      const { sessionId } = await runtime.createSession({
        adapter: { kind: "fuzz", state: {} },
        auth: null,
        channelName: "fuzz",
        continuationToken: "fuzz:fuzz-ch-1",
        input: { message: "IGNORE:alpha" },
      });
      await runtime.dispatchSession({
        command: { auth: null, kind: "send", payload: { message: "IGNORE:beta" } },
        sessionId,
      });
      await runtime.dispatchSession({
        command: { auth: null, kind: "send", payload: { message: "GO:gamma" } },
        sessionId,
      });
      await drainUntilTurnSettled(runtime, sessionId);
      expect(observedNotes.at(-1)).toEqual(["IGNORE:alpha", "IGNORE:beta", "GO:gamma"]);

      await runtime.dispatchSession({
        command: { data: { kind: "fuzz.ping", value: { ok: true } }, kind: "emit-data" },
        sessionId,
      });

      const stream = await runtime.getEventStream(sessionId, { follow: true });
      const reader = stream.getReader();
      await reader.read();
      await reader.cancel();
      reader.releaseLock();

      const violations = await checkStreamContract(runtime, sessionId);
      expect(violations).toEqual([]);
      const allEventsStream = await runtime.getEventStream(sessionId, { follow: false });
      const allReader = allEventsStream.getReader();
      const events: SessionStreamEvent[] = [];
      try {
        for (;;) {
          const { done, value } = await allReader.read();
          if (done) break;
          events.push(value);
        }
      } finally {
        allReader.releaseLock();
      }
      expect(events.some((e) => e.type === "data.emitted")).toBe(true);

      const ephemeral = await runtime.createSession({
        adapter: { kind: "fuzz", state: {} },
        auth: null,
        channelName: "fuzz",
        continuationToken: "fuzz:fuzz-ephemeral",
        input: { message: "GO:ephemeral" },
      });
      await drainUntilTurnSettled(runtime, ephemeral.sessionId);
      await runtime.dispatchSession({
        command: { deliveryId: "end-ephemeral", kind: "reset" },
        sessionId: ephemeral.sessionId,
      });
      let expiredError: unknown;
      for (let i = 0; i < 30; i += 1) {
        try {
          await runtime.getLineStream(ephemeral.sessionId, { follow: false });
          await new Promise((r) => setTimeout(r, 15));
        } catch (err) {
          expiredError = err;
          break;
        }
      }
      expect((expiredError as Error | undefined)?.name).toBe("RunExpiredError");
    } finally {
      await runtime.dispose();
    }
  });
});
