import { describe, expect, it } from "vitest";
import { z } from "zod";

import { buildDirectoryHarness, catalogFloorLayerFor } from "#compiler/stack/catalog.js";
import { memory } from "#embed/core-session.js";
import { codeModeHarness } from "#execution/code-mode/harness.js";
import {
  batchFingerprint,
  BUILTIN_DURABLE_CONTINUATION_KIND,
  durableChildCallId,
  durableContinuationRecoveryHooks,
  matchesBatchFingerprint,
  readDurableState,
} from "#execution/durable/continuation.js";
import { SEARCH_TOOL_NAME } from "#protocol/catalog-tools.js";
import { defineHarness } from "#shared/harness-definition.js";
import { sessionView } from "#harness/session-machine/commit.js";
import {
  interruptStartedCalls,
  saveContinuations,
  suspendStep,
} from "#harness/session-machine/transitions.js";
import { sessionStorageKey } from "#hosts/fenced/session-record.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { SESSION_STATE_KEYS } from "#kernel/session-state.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { coreTestSession, ofType, type CoreTestSession } from "#testing/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxModule(workflowSandboxModule);

async function requestedCallIds(session: CoreTestSession): Promise<string[]> {
  return ofType(await session.readEvents(), "call.requested").map((event) => event.data.callId);
}

function programToolResult(calls: ReturnType<typeof createScriptedModel>["calls"]): unknown {
  return (calls.at(-1)?.prompt ?? [])
    .flatMap((m) => (m.role === "tool" ? m.content : []))
    .find((p) => p.type === "tool-result")?.output;
}

function createCrashingStorage(
  disk: SessionStorage,
  sessionId: string,
  shouldCrash: (value: string) => boolean,
): SessionStorage {
  let crashed = false;
  const crash = (): never => {
    crashed = true;
    throw new Error("process crashed");
  };
  const alive = <T>(run: () => Promise<T>): Promise<T> => (crashed ? crash() : run());
  return {
    cas: (key, version, value) =>
      alive(async () => {
        if (key === sessionStorageKey(sessionId) && shouldCrash(value)) crash();
        return await disk.cas(key, version, value);
      }),
    delete: (key) => alive(() => disk.delete(key)),
    get: (key) => alive(() => disk.get(key)),
    list: (prefix) => alive(() => disk.list(prefix)),
  };
}

function setupRecoveryProgram(input: {
  readonly crashOn: string;
  readonly js: string;
  readonly sessionId: string;
  readonly tools: readonly { readonly gated?: true; readonly name: string }[];
}) {
  const disk = memory();
  const ran: string[] = [];
  let clock = 1_000;
  const scripted = createScriptedModel([
    { toolCall: { id: "program", input: { js: input.js }, name: "workflow" } },
    "Recovered.",
  ]);
  const agent = {
    harness: codeModeHarness(),
    model: scripted.model,
    name: input.sessionId,
    tools: Object.fromEntries(
      input.tools.map(({ gated, name }) => [
        name,
        defineTool({
          ...(gated && { approval: always() }),
          description: `Run ${name}.`,
          execute: async () => {
            ran.push(name);
            return { done: name };
          },
          inputSchema: z.object({}),
        }),
      ]),
    ),
  };
  const open = (storage: SessionStorage) =>
    coreTestSession({
      agent,
      now: () => clock,
      sessionId: input.sessionId,
      storage,
    });
  return {
    advanceLease: () => {
      clock += 30_001;
    },
    first: () =>
      open(createCrashingStorage(disk, input.sessionId, (v) => v.includes(input.crashOn))),
    ran,
    scripted,
    successor: () => open(disk),
  };
}

describe("program step crash recovery", () => {
  it("replays settled calls from an interrupted program step without running them twice", async () => {
    const scenario = setupRecoveryProgram({
      crashOn: '"done":"third"',
      js: `
        const a = await tools.first({});
        const b = await tools.second({});
        const [c] = await Promise.allSettled([tools.third({})]);
        return [a.done, b.done, c.status === "rejected" ? c.reason.message : c.value.done];
      `,
      sessionId: "program-replay",
      tools: [{ name: "first" }, { name: "second" }, { name: "third" }],
    });

    await expect(scenario.first().send("Run the program.")).rejects.toThrow("process crashed");
    expect(scenario.ran).toEqual(["first", "second", "third"]);

    scenario.advanceLease();
    const successor = scenario.successor();
    const resumed = await successor.wake();
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn?.output).toBe("Recovered.");

    expect(scenario.scripted.callCount()).toBe(2);
    expect(scenario.ran).toEqual(["first", "second", "third"]);
    expect(await requestedCallIds(successor)).toEqual([
      "program",
      durableChildCallId("program", "batch:0", "1"),
      durableChildCallId("program", "batch:1", "2"),
      durableChildCallId("program", "batch:2", "3"),
    ]);
    expect(programToolResult(scenario.scripted.calls)).toEqual({
      type: "json",
      value: {
        calls: { abandoned: 1, completed: 2 },
        notCompleted: [{ input: "{}", outcome: "abandoned", tool: "third" }],
        result: [
          "first",
          "second",
          "The step running this call was interrupted. The call may or may not have taken effect.",
        ],
      },
    });
  });

  it("rejects a call the interrupted attempt started and runs an unstarted call under the same id", async () => {
    const scenario = setupRecoveryProgram({
      crashOn: '"done":"second"',
      js: `
        const a = await tools.first({});
        const [b, c] = await Promise.allSettled([tools.second({}), tools.gated({})]);
        return [a.done, b.status === "rejected" ? b.reason.message : b.value.done, c.value.done];
      `,
      sessionId: "program-partial",
      tools: [{ name: "first" }, { name: "second" }, { gated: true, name: "gated" }],
    });

    await expect(scenario.first().send("Run the program.")).rejects.toThrow("process crashed");
    expect(scenario.ran).toEqual(["first", "second"]);

    scenario.advanceLease();
    const successor = scenario.successor();
    expect((await successor.wake())?.status).toBe("parked");

    const pending = await successor.pending();
    expect(pending.map((row) => row.subject)).toEqual([
      { callId: durableChildCallId("program", "batch:1", "3") },
    ]);

    const settled = await successor.answer(pending[0]!.interactionId, { optionId: "approve" });
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe("Recovered.");

    expect(scenario.ran).toEqual(["first", "second", "gated"]);
    expect(await requestedCallIds(successor)).toEqual([
      "program",
      durableChildCallId("program", "batch:0", "1"),
      durableChildCallId("program", "batch:1", "2"),
      durableChildCallId("program", "batch:1", "3"),
    ]);
    expect(programToolResult(scenario.scripted.calls)).toEqual({
      type: "json",
      value: {
        calls: { abandoned: 1, completed: 2 },
        notCompleted: [{ input: "{}", outcome: "abandoned", tool: "second" }],
        result: [
          "first",
          "The step running this call was interrupted. The call may or may not have taken effect.",
          "gated",
        ],
      },
    });
  });

  it("recovers settled-only child calls from full projection idempotently", () => {
    const projection = initialSessionProjection();
    const fold = (type: string, data: unknown) =>
      foldReceivedEvent(projection.view, { data, type } as SessionStreamEvent);
    fold("session.started", {});
    fold("turn.started", { cause: { policy: "system" }, follows: null, turnId: "turn_0" });
    fold("call.requested", {
      callId: "program",
      capability: { kind: "tool", name: "workflow" },
      input: { js: "return 1;" },
      owner: { turnId: "turn_0" },
    });
    fold("call.started", { callId: "program", clearedBy: { policy: "auto" } });
    for (const [index, name] of [
      [1, "first"],
      [2, "second"],
    ] as const) {
      const callId = durableChildCallId("program", "batch:0", String(index));
      fold("call.requested", {
        callId,
        capability: { kind: "tool", name },
        input: {},
        owner: { callId: "program" },
      });
      fold("call.started", { callId, clearedBy: { policy: "auto" } });
      fold("call.settled", { callId, outcome: "completed", output: { done: name } });
    }

    const base = sessionView(projection, undefined);
    const coords = { sequence: 1, stepIndex: 0, turnId: "turn_0" };
    const suspended = suspendStep(base, {
      event: coords,
      messages: [
        {
          content: [
            {
              input: { js: "return 1;" },
              toolCallId: "program",
              toolName: "workflow",
              type: "tool-call",
            },
          ],
          role: "assistant",
        },
      ],
      tasks: [],
    });
    const saved = saveContinuations({ ...base, turn: suspended.turn }, [
      {
        callId: "program",
        kind: BUILTIN_DURABLE_CONTINUATION_KIND,
        onSteer: "cancel",
        state: {
          answers: {},
          completedSteps: {},
          event: coords,
          input: { js: "return 1;" },
          sleepWakeAtByIndex: {},
          toolName: "workflow",
          turnId: coords.turnId,
        },
        version: 1,
      },
    ]);
    const withDriver = { ...base, turn: saved.turn };

    const firstRecovery = interruptStartedCalls(withDriver, [durableContinuationRecoveryHooks]);
    expect(firstRecovery).toBeDefined();
    const recoveredPhase = firstRecovery!.turn.batches[0]?.work.program?.phase;
    expect(recoveredPhase?.kind).toBe("running_driver");
    if (recoveredPhase?.kind === "running_driver") {
      expect(readDurableState({ callId: "program", ...recoveredPhase.driver })?.recovered).toEqual({
        [durableChildCallId("program", "batch:0", "1")]: {
          name: "first",
          outcome: "completed",
          output: { done: "first" },
          started: true,
        },
        [durableChildCallId("program", "batch:0", "2")]: {
          name: "second",
          outcome: "completed",
          output: { done: "second" },
          started: true,
        },
      });
    }
    expect(
      interruptStartedCalls({ ...base, turn: firstRecovery!.turn }, [
        durableContinuationRecoveryHooks,
      ]),
    ).toBeUndefined();
  });

  it("resumes a legacy persisted kind='search' parked code-mode batch without replay mismatch", async () => {
    const legacyRequest = {
      id: "1",
      input: { query: "secret" },
      kind: "search" as const,
    };
    const normalizedRequest = {
      id: "1",
      input: { query: "secret" },
      kind: "call" as const,
      name: SEARCH_TOOL_NAME,
    };
    const legacyFp = batchFingerprint([legacyRequest]);
    expect(legacyFp).toBe('[["1","search",{"query":"secret"}]]');
    expect(matchesBatchFingerprint(legacyFp, [normalizedRequest])).toBe(true);
    expect(
      matchesBatchFingerprint(batchFingerprint([normalizedRequest]), [normalizedRequest]),
    ).toBe(true);
    expect(
      matchesBatchFingerprint(legacyFp, [
        { id: "1", input: { query: "other" }, kind: "call", name: SEARCH_TOOL_NAME },
      ]),
    ).toBe(false);

    const disk = memory();
    const sessionId = "program-legacy-search-replay";
    const scripted = createScriptedModel([
      {
        toolCall: {
          id: "program",
          input: {
            js: `
              const found = await search({ query: "secret" });
              return found.results.map((r) => r.tool);
            `,
          },
          name: "workflow",
        },
      },
      "Resumed search.",
    ]);
    const agent = {
      approval: ({ toolName }: { readonly toolName: string }) =>
        toolName === SEARCH_TOOL_NAME ? ("user-approval" as const) : undefined,
      harness: defineHarness([buildDirectoryHarness(), codeModeHarness()]),
      model: scripted.model,
      name: sessionId,
      postLayers: [catalogFloorLayerFor()],
      tools: {
        secret_billing: defineTool({
          deferred: true,
          description: "Run secret billing adjustment.",
          execute: async () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
      },
    };

    const first = coreTestSession({ agent, sessionId, storage: disk });
    const parked = await first.send("Find secret billing tool.");
    expect(parked.status).toBe("parked");

    const storageKey = sessionStorageKey(sessionId);
    const saved = await disk.get(storageKey);
    expect(saved).toBeDefined();
    const record = JSON.parse(saved!.value) as {
      state?: Record<
        string,
        {
          batches?: {
            work: Record<
              string,
              {
                phase: {
                  kind: string;
                  driver?: {
                    state?: {
                      cursor?: {
                        vm?: {
                          pending?: Record<string, unknown>[];
                        };
                      };
                      pendingBatch?: {
                        fingerprint?: string;
                      };
                    };
                  };
                };
              }
            >;
          }[];
        }
      >;
    };
    const driverState =
      record.state?.[SESSION_STATE_KEYS.turnState]?.batches?.[0]?.work.program?.phase.driver?.state;
    expect(driverState?.cursor?.vm?.pending).toHaveLength(1);
    const pendingItem = driverState!.cursor!.vm!.pending![0]!;
    delete pendingItem.name;
    pendingItem.kind = "search";
    driverState!.pendingBatch!.fingerprint = legacyFp;
    const swapped = await disk.cas(storageKey, saved!.version, JSON.stringify(record));
    expect(swapped.ok).toBe(true);

    const resumedSession = coreTestSession({ agent, sessionId, storage: disk });
    const pending = await resumedSession.pending();
    expect(pending).toHaveLength(1);
    const approved = await resumedSession.answer(pending[0]!.interactionId, {
      optionId: "approve",
    });
    expect(approved.status).toBe("idle");
    expect(approved.settledTurn?.output).toBe("Resumed search.");
    expect(programToolResult(scripted.calls)).toMatchObject({
      value: {
        result: ["secret_billing"],
      },
    });
  });
});
