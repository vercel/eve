// @linux-only: full-lifecycle SQLite CAS failpoint sweep (send + wake + answer); send() sweep covers Windows SQLite crash atomicity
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

function withCrashFailpoint(
  dbPath: string,
  crashAtWrite: number | undefined,
  mode: CrashMode,
): { readonly storage: SessionStorage; casWrites(): number; crashed(): boolean } {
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

  return { casWrites: () => writes, crashed: () => didCrash, storage };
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
    name: "sqlite-lifecycle-failpoint-agent",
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

async function runFullLifecycle(
  session: ReturnType<typeof createCoreSession>,
  advanceClock: (ms: number) => void,
): Promise<void> {
  const initialHistory = await session.history();
  if (
    initialHistory.length === 0 &&
    (await session.runtime.getRecord("sqlite-crash-full")) === undefined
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

describe("FencedActor SQLite full-lifecycle exhaustive CAS failpoint sweep", () => {
  it("recovers cleanly from a simulated crash before and after every CAS write 1..N across send, wake, and answer", async () => {
    captureConsoleOutput();
    const refDir = mkdtempSync(join(tmpdir(), "eve-sqlite-full-ref-"));
    const refDb = join(refDir, "sessions.sqlite");
    let refClock = 5_000;
    const refCounters: ScenarioCounters = {
      approveRuns: 0,
      stepCommitted: false,
      stepRuns: 0,
    };
    const counted = withCrashFailpoint(refDb, undefined, "before-cas");
    const refSession = createCoreSession({
      agent: makeFailpointAgent(refCounters),
      leaseMs: 5_000,
      now: () => refClock,
      sessionId: "sqlite-crash-full",
      storage: counted.storage,
    });

    let totalCasWrites = 0;
    let referenceHistory: Awaited<ReturnType<typeof refSession.history>>;
    try {
      await runFullLifecycle(refSession, (ms) => {
        refClock += ms;
      });
      totalCasWrites = counted.casWrites();
      referenceHistory = await refSession.history();
      expect(JSON.stringify(referenceHistory)).toContain("SQLite recovery finished for 42.");
      expect(totalCasWrites).toBeGreaterThan(10);
      await assertCleanStream(counted.storage, "sqlite-crash-full");
    } finally {
      refSession.close();
      rmSync(refDir, { force: true, recursive: true });
    }

    for (const mode of ["before-cas", "after-cas"] as const) {
      for (let crashAtWrite = 1; crashAtWrite <= totalCasWrites; crashAtWrite += 1) {
        const dir = mkdtempSync(join(tmpdir(), "eve-sqlite-full-fail-"));
        const dbPath = join(dir, "sessions.sqlite");
        let clock = 5_000;
        const counters: ScenarioCounters = {
          approveRuns: 0,
          stepCommitted: false,
          stepRuns: 0,
        };

        try {
          const faulted = withCrashFailpoint(dbPath, crashAtWrite, mode);
          const first = createCoreSession({
            agent: makeFailpointAgent(counters),
            leaseMs: 5_000,
            now: () => clock,
            sessionId: "sqlite-crash-full",
            storage: faulted.storage,
          });
          try {
            await runFullLifecycle(first, (ms) => {
              clock += ms;
            });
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
            sessionId: "sqlite-crash-full",
            storage: recoveredStorage,
          });

          try {
            await runFullLifecycle(recovered, (ms) => {
              clock += ms;
            });

            const finalHistory = await recovered.history();
            const serialized = JSON.stringify(finalHistory);
            expect(serialized, `${mode} #${crashAtWrite} reply`).toContain(
              "SQLite recovery finished for 42.",
            );
            const matchedReference = serialized === JSON.stringify(referenceHistory);
            const recordedInterrupt = serialized.includes(
              "The step running this call was interrupted. The call may or may not have taken effect.",
            );
            expect(
              matchedReference || recordedInterrupt,
              `${mode} #${crashAtWrite} history must match reference or record interrupted non-durable tool`,
            ).toBe(true);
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
            if (matchedReference) {
              expect(counters.approveRuns, `${mode} #${crashAtWrite} approve runs`).toBe(1);
            } else {
              expect(
                counters.approveRuns,
                `${mode} #${crashAtWrite} at-most-once non-durable tool`,
              ).toBeLessThanOrEqual(1);
            }
            await assertCleanStream(recoveredStorage, "sqlite-crash-full");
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
