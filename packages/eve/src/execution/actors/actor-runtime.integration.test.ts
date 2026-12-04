// @linux-only: actor host semantics match on every OS; the Workflow comparison uses the local world
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createActorRuntime, type ActorSessionHost } from "#execution/actors/actor-runtime.js";
import {
  createMemorySessionStorage,
  historyChunkStoreFromStorage,
  type SessionStorage,
} from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import { worldSessions } from "#execution/actors/world-sessions.js";
import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { registerCodeWorkflow } from "#execution/in-process/code-workflows.js";
import { TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import { promoteToTask } from "#tools/task-handoff.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkflowRuntime } from "#execution/workflow-runtime.js";
import { textStreamResult, toolCallsStreamResult } from "#internal/testing/approval-resume.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { defineAgent } from "#public/definitions/agent.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { defineTool } from "#tools/definition.js";

const address = (runtime: Runtime, continuationToken: string) =>
  createChannelAddress({
    adapter: { kind: "http" },
    channelName: "http",
    continuationToken,
    runtime,
  });

function actorHost(storage: SessionStorage, overrides: Partial<ActorSessionHost> = {}) {
  return {
    actors: storeActors(storage, { pollIntervalMs: 5 }),
    chunks: historyChunkStoreFromStorage(storage),
    deploymentId: "self-hosted",
    ...overrides,
  } satisfies ActorSessionHost;
}

async function recorded(runtime: Runtime, sessionId: string): Promise<SessionStreamEvent[]> {
  const reader = (await runtime.getEventStream(sessionId, { follow: false })).getReader();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read())
    events.push(next.value);
  return events;
}

async function violations(runtime: Runtime, sessionId: string): Promise<Violation[]> {
  const checker = createStreamChecker({ validate: schemaViolation });
  const found: Violation[] = [];
  let position = 0;
  for await (const record of await runtime.getLineStream(sessionId, { follow: false })) {
    if (!isStoredLine(record)) throw new Error(`Line ${position} isn't a stored line.`);
    found.push(...checker.check(record, position++));
  }
  return found;
}

function shape(events: readonly SessionStreamEvent[]) {
  const ids = new Map<string, string>();
  const rename = (value: unknown, key = ""): unknown => {
    if (typeof value === "string") {
      if (/(?:Id|Token)$/.test(key) || key === "id") {
        if (!ids.has(value)) ids.set(value, `<${ids.size}>`);
        return ids.get(value);
      }
      return /^\d{4}-\d{2}-\d{2}T/.test(value) ? "<time>" : value;
    }
    if (Array.isArray(value)) return value.map((entry) => rename(entry, key));
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .filter(([field]) => field !== "meta" && field !== "runtime")
          .map(([field, entry]) => [field, rename(entry, field)]),
      );
    return value;
  };
  return events.map((event) => rename({ data: event.data, type: event.type }));
}

async function parked(storage: SessionStorage, sessionId: string): Promise<void> {
  const actors = storeActors(storage);
  while ((await actors.readState(`session:${sessionId}`))?.alarm?.token === "lease") {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function send(runtime: Runtime, token: string, message: string) {
  return await (await address(runtime, token).send(message, { auth: null })).result();
}

describe("the actor session runtime", () => {
  it("runs a session's turns as a Workflow session does", async () => {
    const test = await createTestRuntime({ agent: { name: "actor-parity" } });
    await test.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const actors = createActorRuntime(
        { compiledArtifactsSource },
        actorHost(createMemorySessionStorage()),
      );
      const workflow = createWorkflowRuntime({ compiledArtifactsSource });
      const messages = [
        "Alice asks for the weekly summary.",
        "Bob asks whether the standup moved.",
      ];
      const here = [];
      const deployed = [];
      for (const message of messages) {
        here.push(await send(actors, "alice-actors", message));
        deployed.push(await send(workflow, "alice-workflow", message));
      }

      expect(here.map(({ reply, status }) => ({ reply, status }))).toEqual(
        deployed.map(({ reply, status }) => ({ reply, status })),
      );
      expect(here[0]?.sessionId).toBe(here[1]?.sessionId);
      expect(shape(await recorded(actors, here[0]!.sessionId))).toEqual(
        shape(await recorded(workflow, deployed[0]!.sessionId)),
      );
      expect(await violations(actors, here[0]!.sessionId)).toEqual([]);
    });
  });

  it("continues a session's history on a new process over the same store", async () => {
    const test = await createTestRuntime({ agent: { name: "actor-restart" } });
    await test.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const storage = createMemorySessionStorage();
      const first = createActorRuntime({ compiledArtifactsSource }, actorHost(storage));
      const before = await send(first, "alice-restart", "Alice files the incident report.");
      await parked(storage, before.sessionId);

      const second = createActorRuntime({ compiledArtifactsSource }, actorHost(storage));
      const after = await send(second, "alice-restart", "Bob reviews the incident report.");

      expect(after.sessionId).toBe(before.sessionId);
      expect(after.status).toBe(before.status);
      const turns = (await recorded(second, after.sessionId)).filter(
        (event) => event.type === "turn.settled",
      );
      expect(turns).toHaveLength(2);
      expect(await violations(second, after.sessionId)).toEqual([]);
    });
  });

  it("runs and continues a session on a local world directory across processes", async () => {
    const test = await createTestRuntime({ agent: { name: "actor-local-world" } });
    await test.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const dataDir = mkdtempSync(join(tmpdir(), "eve-local-world-"));
      const onDisk = () => {
        const sessions = worldSessions(async () => createWorld({ dataDir }), {
          deploymentId: "local",
        });
        return { ...sessions, deploymentId: "local" } satisfies ActorSessionHost;
      };
      const first = createActorRuntime({ compiledArtifactsSource }, onDisk());
      const before = await send(first, "alice-local", "Alice drafts the release notes.");
      const second = createActorRuntime({ compiledArtifactsSource }, onDisk());
      await new Promise((resolve) => setTimeout(resolve, 50));
      const after = await send(second, "alice-local", "Bob proofreads the release notes.");

      expect(after.sessionId).toBe(before.sessionId);
      const turns = (await recorded(second, after.sessionId)).filter(
        (event) => event.type === "turn.settled",
      );
      expect(turns).toHaveLength(2);
      expect(await violations(second, after.sessionId)).toEqual([]);
    });
  });

  it("resumes an open turn on another process after its owner stops renewing the lease", async () => {
    let calls = 0;
    let releaseStuck!: () => void;
    const stuck = new Promise<void>((resolve) => (releaseStuck = resolve));
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) =>
          prompt.some((message) => message.role === "tool")
            ? textStreamResult("The audit finished.")
            : toolCallsStreamResult([
                { input: "{}", toolCallId: "call-audit", toolName: "run_audit" },
              ]),
        modelId: "actor-recovery",
        provider: "eve-test",
      }),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "actor-recovery",
      },
      modules: [
        {
          loadNamespace: async () => ({
            default: defineTool({
              description: "Run the audit.",
              execute: async () => {
                calls += 1;
                if (calls === 1) await stuck;
                return { audited: true };
              },
              inputSchema: {},
            }),
          }),
          logicalPath: "tools/run_audit.ts",
        },
      ],
    });
    await test.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const storage = createMemorySessionStorage();
      let partitioned = false;
      const failing: SessionStorage = {
        ...storage,
        put: async (key, value) => {
          if (partitioned) throw new Error("network partition");
          await storage.put(key, value);
        },
        compareAndSet: async (key, expected, next) => {
          if (partitioned) throw new Error("network partition");
          return await storage.compareAndSet!(key, expected, next);
        },
      };
      const owner = createActorRuntime(
        { compiledArtifactsSource },
        actorHost(failing, { leaseMs: 300, scanIntervalMs: 60_000 }),
      );
      const delivery = await address(owner, "alice-recovery").send("Alice asks for an audit.", {
        auth: null,
      });
      while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      partitioned = true;

      const rescuer = createActorRuntime(
        { compiledArtifactsSource },
        actorHost(storage, { leaseMs: 300, scanIntervalMs: 50 }),
      );
      const events = await rescuer.getEventStream(delivery.sessionId);
      const reader = events.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        if (next.value.type === "turn.settled") break;
      }
      await reader.cancel();
      releaseStuck();

      expect(calls).toBe(2);
      const replies = (await recorded(rescuer, delivery.sessionId)).filter(
        (event) => event.type === "turn.settled",
      );
      expect(replies).toHaveLength(1);
    });
  });

  it("runs a promoted task workflow and returns its result to the session", async () => {
    const workflowId = "workflow//test//actorPromotedJob";
    let ran = 0;
    registerCodeWorkflow(workflowId, async (handoff) => {
      ran += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { summary: `built ${(handoff as { readonly job: string }).job}` };
    });
    let step = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          step += 1;
          if (step === 1)
            return toolCallsStreamResult([
              { input: "{}", toolCallId: "call_build", toolName: "build_release" },
            ]);
          if (step === 2)
            return toolCallsStreamResult([
              { input: "{}", toolCallId: "call_wait", toolName: TASK_WAIT_TOOL_NAME },
            ]);
          return textStreamResult(
            JSON.stringify(prompt).includes("built release-7")
              ? "Release built."
              : "Missing result.",
          );
        },
        modelId: "actor-task",
        provider: "eve-test",
      }),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "actor-task",
      },
      modules: [
        {
          loadNamespace: async () => ({
            default: defineTool({
              description: "Build the release as a background task.",
              execute: async () =>
                await promoteToTask<{ readonly summary: string }>({
                  handoff: { job: "release-7" },
                  workflowId,
                }),
              inputSchema: {},
            }),
          }),
          logicalPath: "tools/build_release.ts",
        },
      ],
    });
    await test.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const runtime = createActorRuntime(
        { compiledArtifactsSource },
        actorHost(createMemorySessionStorage()),
      );
      const done = await send(runtime, "alice-task", "Alice asks Bob to build the release.");

      expect(ran).toBe(1);
      expect(done).toMatchObject({ reply: "Release built.", status: "completed" });
      expect(await violations(runtime, done.sessionId)).toEqual([]);
    });
  });
});
