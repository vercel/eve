// @linux-only: full-lifecycle SQLite CAS failpoint sweep (send + wake + answer); send() sweep covers Windows SQLite crash atomicity
import { describe, expect, it } from "vitest";

import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import {
  assertCleanStream,
  createFailpointCounters,
  createFailpointSession,
  driveFailpointSession,
  withCrashFailpoint,
  withFailpointDatabase,
} from "#testing/sqlite-failpoints-harness.js";

const AGENT_NAME = "sqlite-lifecycle-failpoint-agent";
const SESSION_ID = "sqlite-crash-full";
const CRASH_MODES = ["before-cas", "after-cas"] as const;

async function measureReference() {
  return await withFailpointDatabase("eve-sqlite-full-ref-", async (dbPath) => {
    let refClock = 5_000;
    const refCounters = createFailpointCounters();
    const counted = withCrashFailpoint(dbPath, undefined, "before-cas");
    const refSession = createFailpointSession({
      agentName: AGENT_NAME,
      counters: refCounters,
      now: () => refClock,
      sessionId: SESSION_ID,
      storage: counted.storage,
    });

    try {
      await driveFailpointSession(
        refSession,
        (ms) => {
          refClock += ms;
        },
        SESSION_ID,
      );
      const totalCasWrites = counted.casWrites();
      const referenceHistory = await refSession.history();
      expect(JSON.stringify(referenceHistory)).toContain("SQLite recovery finished for 42.");
      expect(totalCasWrites).toBeGreaterThan(10);
      await assertCleanStream(counted.storage, SESSION_ID);
      return { referenceHistory, totalCasWrites };
    } finally {
      refSession.close();
    }
  });
}

const { referenceHistory, totalCasWrites } = await measureReference();
const crashAtWrites = Array.from({ length: totalCasWrites }, (_, index) => index + 1);

describe("FencedActor SQLite full-lifecycle exhaustive CAS failpoint sweep", () => {
  for (const mode of CRASH_MODES) {
    describe(mode, () => {
      it.each(crashAtWrites)(
        "recovers cleanly after a simulated crash at CAS write %i",
        async (crashAtWrite) => {
          captureConsoleOutput();
          let clock = 5_000;
          const counters = createFailpointCounters();

          await withFailpointDatabase("eve-sqlite-full-fail-", async (dbPath) => {
            const faulted = withCrashFailpoint(dbPath, crashAtWrite, mode);
            const first = createFailpointSession({
              agentName: AGENT_NAME,
              counters,
              now: () => clock,
              sessionId: SESSION_ID,
              storage: faulted.storage,
            });
            try {
              await driveFailpointSession(
                first,
                (ms) => {
                  clock += ms;
                },
                SESSION_ID,
              );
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
            const recovered = createFailpointSession({
              agentName: AGENT_NAME,
              counters,
              now: () => clock,
              sessionId: SESSION_ID,
              storage: recoveredStorage,
            });

            try {
              await driveFailpointSession(
                recovered,
                (ms) => {
                  clock += ms;
                },
                SESSION_ID,
              );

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
              await assertCleanStream(recoveredStorage, SESSION_ID);
            } finally {
              await recovered.close();
              await recoveredStorage.close?.();
            }
          });
        },
      );
    });
  }
});
