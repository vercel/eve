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
import { captureConsoleOutput } from "#testing/log-records.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function withCrashFailpoint(
  dbPath: string,
  crashAtWrite: number,
  mode: "before-cas" | "after-cas",
): { readonly storage: SessionStorage; crashed: () => boolean } {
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
      if (!didCrash && mode === "before-cas" && writes === crashAtWrite) {
        didCrash = true;
        closeOnce();
        throw crashError(`before cas #${writes}`);
      }
      const result = await inner.cas(key, expectedVersion, value);
      if (!didCrash && mode === "after-cas" && writes === crashAtWrite) {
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

  return { crashed: () => didCrash, storage };
}

describe("FencedActor SQLite crash-atomic failpoint recovery", () => {
  it.each([
    ["before-cas", 1],
    ["before-cas", 3],
    ["before-cas", 6],
    ["before-cas", 10],
    ["after-cas", 1],
    ["after-cas", 3],
    ["after-cas", 6],
    ["after-cas", 10],
  ] as const)(
    "recovers cleanly from a simulated process crash %s #%i with zero replayed ctx.step or stream gaps",
    async (mode, crashAtWrite) => {
      captureConsoleOutput();
      const dir = mkdtempSync(join(tmpdir(), "eve-sqlite-failpoint-"));
      const dbPath = join(dir, "sessions.sqlite");
      let clock = 5_000;
      let stepRuns = 0;
      let stepCommitted = false;
      let approveRuns = 0;

      const makeAgent = () => ({
        instructions: "Run durable job then release.",
        model: createScriptedModel((opts) => {
          const text = JSON.stringify(opts.prompt);
          if (!text.includes('"toolCallId":"dur-1"')) {
            return { toolCall: { id: "dur-1", input: { id: "42" }, name: "durable_job" } };
          }
          if (!text.includes('"toolCallId":"rel-1"')) {
            return { toolCall: { id: "rel-1", input: { id: "42" }, name: "release" } };
          }
          return "SQLite recovery finished for 42.";
        }).model,
        modelContextWindowTokens: 128_000,
        name: "sqlite-failpoint-agent",
        tools: {
          durable_job: defineBuiltinDurableTool({
            description: "Runs one memoized step then sleeps.",
            inputSchema: z.object({ id: z.string() }),
            run: async (input: { readonly id: string }, ctx) => {
              const token = await ctx.step("compute", async () => {
                stepRuns += 1;
                return `tok-${input.id}`;
              });
              stepCommitted = true;
              await ctx.sleep(1_000);
              return { token };
            },
          }),
          release: defineTool({
            approval: () => "user-approval",
            description: "Release after approval.",
            execute: async ({ id }) => {
              approveRuns += 1;
              return { released: id };
            },
            inputSchema: z.object({ id: z.string() }),
          }),
        },
      });

      try {
        const faulted = withCrashFailpoint(dbPath, crashAtWrite, mode);
        const first = createCoreSession({
          agent: makeAgent(),
          leaseMs: 5_000,
          now: () => clock,
          sessionId: "sqlite-crash-1",
          storage: faulted.storage,
        });
        try {
          await first.send("Start job 42");
        } catch (error) {
          expect(String(error)).toContain("simulated SQLite crash");
        } finally {
          first.close();
        }
        expect(faulted.crashed()).toBe(true);
        const committedBeforeCrash = stepCommitted;
        const stepRunsBeforeRecovery = stepRuns;

        clock += 10_000;
        const recoveredStorage = createSqliteStorage(dbPath);
        const recovered = createCoreSession({
          agent: makeAgent(),
          leaseMs: 5_000,
          now: () => clock,
          sessionId: "sqlite-crash-1",
          storage: recoveredStorage,
        });

        try {
          const initialHistory = await recovered.history();
          if (
            initialHistory.length === 0 &&
            (await recovered.runtime.getRecord("sqlite-crash-1")) === undefined
          ) {
            await recovered.send("Start job 42");
          } else {
            await recovered.wake();
          }

          for (let round = 0; round < 6; round += 1) {
            const open = await recovered.pending();
            if (open.length > 0) {
              await recovered.answer(open[0]!.interactionId, { optionId: "approve" });
              continue;
            }
            clock += 5_000;
            const woke = await recovered.wake();
            if (woke?.status === "idle") break;
          }

          const finalHistory = await recovered.history();
          expect(JSON.stringify(finalHistory)).toContain("SQLite recovery finished for 42.");
          if (committedBeforeCrash) {
            expect(stepRuns).toBe(stepRunsBeforeRecovery);
          } else {
            expect(stepRuns).toBeGreaterThanOrEqual(1);
            expect(stepRuns).toBeLessThanOrEqual(2);
          }
          expect(approveRuns).toBe(1);

          const store = createStoredLineStore(recoveredStorage);
          const keys = [...(await recoveredStorage.list("lines:sqlite-crash-1/c/"))].sort();
          expect(keys.length).toBeGreaterThan(0);
          for (let i = 0; i < keys.length; i += 1) {
            expect(keys[i]).toBe(`lines:sqlite-crash-1/c/${String(i).padStart(12, "0")}`);
          }
          const checker = createStreamChecker();
          const decoder = new TextDecoder();
          let seq = 0;
          for await (const chunk of store.readable("sqlite-crash-1")) {
            const line: unknown = JSON.parse(decoder.decode(chunk));
            expect(isStoredLine(line)).toBe(true);
            if (isStoredLine(line)) {
              expect(checker.check(line, seq)).toEqual([]);
            }
            seq += 1;
          }
        } finally {
          recovered.close();
        }
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );
});
