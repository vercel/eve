import { describe, expect, it } from "vitest";

import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { captureConsoleOutput } from "#testing/log-records.js";
import {
  assertCleanStream,
  createFailpointCounters,
  createFailpointSession,
  driveFailpointRounds,
  driveFailpointSession,
  type FailpointSession,
  withCrashFailpoint,
  withFailpointDatabase,
} from "#testing/sqlite-failpoints-harness.js";

const AGENT_NAME = "sqlite-failpoint-agent";
const SESSION_ID = "sqlite-crash-1";

async function measureReferenceScenario(): Promise<{
  readonly sendCasWrites: number;
  readonly referenceHistory: Awaited<ReturnType<FailpointSession["history"]>>;
}> {
  return await withFailpointDatabase("eve-sqlite-ref-", async (dbPath) => {
    let clock = 5_000;
    const counters = createFailpointCounters();
    const counted = withCrashFailpoint(dbPath, undefined, "before-cas");
    const session = createFailpointSession({
      agentName: AGENT_NAME,
      counters,
      now: () => clock,
      sessionId: SESSION_ID,
      storage: counted.storage,
    });

    try {
      await session.send("Start job 42");
      const sendCasWrites = counted.casWrites();
      await driveFailpointRounds(session, (ms) => {
        clock += ms;
      });
      const referenceHistory = await session.history();
      expect(JSON.stringify(referenceHistory)).toContain("SQLite recovery finished for 42.");
      expect(counters.stepRuns).toBe(1);
      expect(counters.approveRuns).toBe(1);
      await assertCleanStream(counted.storage, SESSION_ID);
      return { referenceHistory, sendCasWrites };
    } finally {
      session.close();
    }
  });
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
        let clock = 5_000;
        const counters = createFailpointCounters();

        await withFailpointDatabase("eve-sqlite-failpoint-", async (dbPath) => {
          const faulted = withCrashFailpoint(dbPath, crashAtWrite, mode);
          const first = createFailpointSession({
            agentName: AGENT_NAME,
            counters,
            now: () => clock,
            sessionId: SESSION_ID,
            storage: faulted.storage,
          });
          try {
            await first.send("Start job 42");
          } catch (error) {
            expect(String(error), `${mode} #${crashAtWrite}`).toContain("simulated SQLite crash");
          } finally {
            await first.close();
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
            await assertCleanStream(recoveredStorage, SESSION_ID);
          } finally {
            await recovered.close();
            await recoveredStorage.close?.();
          }
        });
      }
    }
  }, 120_000);
});
