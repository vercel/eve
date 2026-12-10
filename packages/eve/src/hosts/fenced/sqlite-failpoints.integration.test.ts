import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession } from "#embed/core-session.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

type CrashMode = "after-cas" | "before-cas";

interface FailpointStorageHandle {
  readonly storage: SessionStorage;
  casWrites(): number;
  crashed(): boolean;
}

function withCrashFailpoint(
  dbPath: string,
  crashAtWrite: number | undefined,
  mode: CrashMode,
): FailpointStorageHandle {
  const inner = createSqliteStorage(dbPath);
  let writes = 0;
  let didCrash = false;
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    inner.close?.();
  };

  const crashError = (detail: string) => new Error(`simulated SQLite crash (${detail})`);

  const storage: SessionStorage = {
    async cas(key, expectedVersion, value) {
      if (closed) throw crashError("connection closed");
      writes += 1;
      if (
        crashAtWrite !== undefined &&
        !didCrash &&
        mode === "before-cas" &&
        writes === crashAtWrite
      ) {
        didCrash = true;
        closeOnce();
        throw crashError(`before cas #${writes}`);
      }
      const result = await inner.cas(key, expectedVersion, value);
      if (
        crashAtWrite !== undefined &&
        !didCrash &&
        mode === "after-cas" &&
        writes === crashAtWrite
      ) {
        didCrash = true;
        closeOnce();
        throw crashError(`after cas #${writes}`);
      }
      return result;
    },
    close: closeOnce,
    delete: (key) => (closed ? Promise.reject(crashError("connection closed")) : inner.delete(key)),
    deletePrefix: (prefix) =>
      closed
        ? Promise.reject(crashError("connection closed"))
        : (inner.deletePrefix?.(prefix) ?? Promise.resolve()),
    get: (key) => (closed ? Promise.reject(crashError("connection closed")) : inner.get(key)),
    list: (prefix) =>
      closed ? Promise.reject(crashError("connection closed")) : inner.list(prefix),
  };

  return {
    casWrites: () => writes,
    crashed: () => didCrash,
    storage,
  };
}

interface ScenarioCounters {
  approveRuns: number;
  stepCommitted: boolean;
  stepRuns: number;
}

function makeFailpointAgent(counters: ScenarioCounters) {
  return {
    instructions: "Run durable job then release.",
    model: createScriptedModel(
      (opts) => {
        const text = JSON.stringify(opts.prompt);
        if (!text.includes('"toolCallId":"dur-1"')) {
          return { toolCall: { id: "dur-1", input: { id: "42" }, name: "durable_job" } };
        }
        if (!text.includes('"toolCallId":"rel-1"')) {
          return { toolCall: { id: "rel-1", input: { id: "42" }, name: "release" } };
        }
        return "SQLite recovery finished for 42.";
      },
      { chunkDelayInMs: null },
    ).model,
    modelContextWindowTokens: 128_000,
    name: "sqlite-failpoint-agent",
    tools: {
      durable_job: defineBuiltinDurableTool({
        description: "Runs one memoized step then sleeps.",
        inputSchema: z.object({ id: z.string() }),
        run: async (input: { readonly id: string }, ctx) => {
          const token = await ctx.step("compute", async () => {
            counters.stepRuns += 1;
            return `tok-${input.id}`;
          });
          counters.stepCommitted = true;
          await ctx.sleep(1_000);
          return { token };
        },
      }),
      release: defineTool({
        approval: () => "user-approval",
        description: "Release after approval.",
        execute: async ({ id }) => {
          counters.approveRuns += 1;
          return { released: id };
        },
        inputSchema: z.object({ id: z.string() }),
      }),
    },
  };
}

async function driveToCompletion(
  session: ReturnType<typeof createCoreSession>,
  advanceClock: (ms: number) => void,
): Promise<void> {
  const initialHistory = await session.history();
  if (
    initialHistory.length === 0 &&
    (await session.runtime.getRecord("sqlite-crash-1")) === undefined
  ) {
    await session.send("Start job 42");
  } else {
    await session.wake();
  }

  for (let round = 0; round < 8; round += 1) {
    const open = await session.pending();
    if (open.length > 0) {
      await session.answer(open[0]!.interactionId, { optionId: "approve" });
      continue;
    }
    advanceClock(5_000);
    const woke = await session.wake();
    if (woke?.status === "idle") break;
  }
}

async function assertCleanStream(storage: SessionStorage, sessionId: string): Promise<void> {
  const store = createStoredLineStore(storage);
  const keys = [...(await storage.list(`lines:${sessionId}/c/`))].sort();
  expect(keys.length).toBeGreaterThan(0);
  for (let index = 0; index < keys.length; index += 1) {
    expect(keys[index]).toBe(`lines:${sessionId}/c/${String(index).padStart(12, "0")}`);
  }
  const checker = createStreamChecker({ validate: schemaViolation });
  const decoder = new TextDecoder();
  let seq = 0;
  for await (const chunk of store.readable(sessionId)) {
    const line: unknown = JSON.parse(decoder.decode(chunk));
    expect(isStoredLine(line)).toBe(true);
    if (isStoredLine(line)) {
      expect(checker.check(line, seq)).toEqual([]);
    }
    seq += 1;
  }
}

async function measureReferenceScenario(): Promise<{
  readonly sendCasWrites: number;
  readonly referenceHistory: Awaited<ReturnType<ReturnType<typeof createCoreSession>["history"]>>;
}> {
  const dir = mkdtempSync(join(tmpdir(), "eve-sqlite-ref-"));
  const dbPath = join(dir, "sessions.sqlite");
  let clock = 5_000;
  const counters: ScenarioCounters = { approveRuns: 0, stepCommitted: false, stepRuns: 0 };
  const counted = withCrashFailpoint(dbPath, undefined, "before-cas");
  const session = createCoreSession({
    agent: makeFailpointAgent(counters),
    leaseMs: 5_000,
    now: () => clock,
    sessionId: "sqlite-crash-1",
    storage: counted.storage,
  });

  try {
    await session.send("Start job 42");
    const sendCasWrites = counted.casWrites();
    for (let round = 0; round < 8; round += 1) {
      const open = await session.pending();
      if (open.length > 0) {
        await session.answer(open[0]!.interactionId, { optionId: "approve" });
        continue;
      }
      clock += 5_000;
      const woke = await session.wake();
      if (woke?.status === "idle") break;
    }
    const referenceHistory = await session.history();
    expect(JSON.stringify(referenceHistory)).toContain("SQLite recovery finished for 42.");
    expect(counters.stepRuns).toBe(1);
    expect(counters.approveRuns).toBe(1);
    await assertCleanStream(counted.storage, "sqlite-crash-1");
    return { referenceHistory, sendCasWrites };
  } finally {
    session.close();
    rmSync(dir, { force: true, recursive: true });
  }
}

describe("FencedActor SQLite exhaustive every-CAS-write failpoint recovery", () => {
  it("recovers cleanly from a simulated crash before and after every CAS write 1..N during send()", async () => {
    captureConsoleOutput();
    const { referenceHistory, sendCasWrites } = await measureReferenceScenario();
    expect(sendCasWrites).toBeGreaterThanOrEqual(10);

    const crashWrites =
      process.platform === "win32"
        ? [...new Set([1, 3, 6, 10, sendCasWrites].filter((n) => n <= sendCasWrites))]
        : Array.from({ length: sendCasWrites }, (_unused, index) => index + 1);

    for (const mode of ["before-cas", "after-cas"] as const) {
      for (const crashAtWrite of crashWrites) {
        const dir = mkdtempSync(join(tmpdir(), "eve-sqlite-failpoint-"));
        const dbPath = join(dir, "sessions.sqlite");
        let clock = 5_000;
        const counters: ScenarioCounters = { approveRuns: 0, stepCommitted: false, stepRuns: 0 };

        try {
          const faulted = withCrashFailpoint(dbPath, crashAtWrite, mode);
          const first = createCoreSession({
            agent: makeFailpointAgent(counters),
            leaseMs: 5_000,
            now: () => clock,
            sessionId: "sqlite-crash-1",
            storage: faulted.storage,
          });
          try {
            await first.send("Start job 42");
          } catch (error) {
            expect(String(error), `${mode} #${crashAtWrite}`).toContain("simulated SQLite crash");
          } finally {
            first.close();
          }
          expect(faulted.crashed(), `${mode} #${crashAtWrite} must trigger crash`).toBe(true);
          const committedBeforeCrash = counters.stepCommitted;
          const stepRunsBeforeRecovery = counters.stepRuns;

          clock += 10_000;
          const recoveredStorage = createSqliteStorage(dbPath);
          const recovered = createCoreSession({
            agent: makeFailpointAgent(counters),
            leaseMs: 5_000,
            now: () => clock,
            sessionId: "sqlite-crash-1",
            storage: recoveredStorage,
          });

          try {
            await driveToCompletion(recovered, (ms) => {
              clock += ms;
            });

            const finalHistory = await recovered.history();
            expect(finalHistory, `${mode} #${crashAtWrite} history`).toEqual(referenceHistory);
            if (committedBeforeCrash) {
              expect(counters.stepRuns, `${mode} #${crashAtWrite} memoized step`).toBe(
                stepRunsBeforeRecovery,
              );
            } else {
              expect(
                counters.stepRuns,
                `${mode} #${crashAtWrite} step runs`,
              ).toBeGreaterThanOrEqual(1);
              expect(counters.stepRuns, `${mode} #${crashAtWrite} step runs`).toBeLessThanOrEqual(
                2,
              );
            }
            expect(counters.approveRuns, `${mode} #${crashAtWrite} approve runs`).toBe(1);
            await assertCleanStream(recoveredStorage, "sqlite-crash-1");
          } finally {
            recovered.close();
          }
        } finally {
          rmSync(dir, { force: true, recursive: true });
        }
      }
    }
  });
});
