import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession } from "#embed/core-session.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

export type SqliteCrashMode = "after-cas" | "before-cas";

export interface SqliteFailpointHandle {
  readonly storage: SessionStorage;
  casWrites(): number;
  crashed(): boolean;
}

export interface FailpointScenarioCounters {
  approveRuns: number;
  stepCommitted: boolean;
  stepRuns: number;
}

export interface FailpointSessionInput {
  readonly agentName: string;
  readonly counters: FailpointScenarioCounters;
  readonly now: () => number;
  readonly sessionId: string;
  readonly storage: SessionStorage;
}

export type FailpointSession = ReturnType<typeof createCoreSession>;

export function createFailpointCounters(): FailpointScenarioCounters {
  return { approveRuns: 0, stepCommitted: false, stepRuns: 0 };
}

const openFailpointClosers = new Map<string, Set<() => void>>();

export function withCrashFailpoint(
  dbPath: string,
  crashAtWrite: number | undefined,
  mode: SqliteCrashMode,
): SqliteFailpointHandle {
  const inner = createSqliteStorage(dbPath);
  let writes = 0;
  let didCrash = false;
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    openFailpointClosers.get(dbPath)?.delete(closeOnce);
    inner.close?.();
  };
  let closers = openFailpointClosers.get(dbPath);
  if (closers === undefined) openFailpointClosers.set(dbPath, (closers = new Set()));
  closers.add(closeOnce);

  const crashError = (detail: string) => new Error(`simulated SQLite crash (${detail})`);

  const storage: SessionStorage = {
    async cas(key, expectedVersion, value) {
      if (closed) throw crashError("connection closed");
      const writeNumber = (writes += 1);
      if (
        crashAtWrite !== undefined &&
        !didCrash &&
        mode === "before-cas" &&
        writeNumber === crashAtWrite
      ) {
        didCrash = true;
        closeOnce();
        throw crashError(`before cas #${writeNumber}`);
      }
      const result = await inner.cas(key, expectedVersion, value);
      if (
        crashAtWrite !== undefined &&
        !didCrash &&
        mode === "after-cas" &&
        writeNumber === crashAtWrite
      ) {
        didCrash = true;
        closeOnce();
        throw crashError(`after cas #${writeNumber}`);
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

export async function withFailpointDatabase<T>(
  prefix: string,
  run: (dbPath: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, "sessions.sqlite");
  try {
    return await run(dbPath);
  } finally {
    const closers = openFailpointClosers.get(dbPath);
    if (closers !== undefined) {
      for (const close of closers) close();
      openFailpointClosers.delete(dbPath);
    }
    rmSync(dir, { force: true, recursive: true });
  }
}

export function createFailpointAgent(counters: FailpointScenarioCounters, name: string) {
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
    name,
    tools: {
      durable_job: defineResumableTool<{ readonly id: string }, { readonly token: string }>({
        description: "Runs one memoized step then sleeps.",
        inputSchema: z.object({ id: z.string() }),
        onSteer: "keep",
        resume: ({ token }) => ({ done: { token } }),
        start: (input, ctx) => {
          counters.stepRuns += 1;
          return { state: { token: `tok-${input.id}` }, wait: { wakeAt: ctx.now() + 1_000 } };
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

export function createFailpointSession(input: FailpointSessionInput): FailpointSession {
  const trackedStorage: SessionStorage = {
    async cas(key, version, value) {
      const ok = await input.storage.cas(key, version, value);
      if (ok && value.includes('"token":"tok-')) input.counters.stepCommitted = true;
      return ok;
    },
    ...(input.storage.close && { close: () => input.storage.close!() }),
    delete: (key) => input.storage.delete(key),
    get: (key) => input.storage.get(key),
    list: (prefix) => input.storage.list(prefix),
  };
  return createCoreSession({
    agent: createFailpointAgent(input.counters, input.agentName),
    leaseMs: 5_000,
    now: input.now,
    sessionId: input.sessionId,
    storage: trackedStorage,
  });
}

export async function driveFailpointRounds(
  session: FailpointSession,
  advanceClock: (ms: number) => void,
): Promise<void> {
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

export async function driveFailpointSession(
  session: FailpointSession,
  advanceClock: (ms: number) => void,
  sessionId: string,
): Promise<void> {
  const initialHistory = await session.history();
  if (initialHistory.length === 0 && (await session.runtime.getRecord(sessionId)) === undefined) {
    await session.send("Start job 42");
  } else {
    await session.wake();
  }
  await driveFailpointRounds(session, advanceClock);
}

export async function assertCleanStream(storage: SessionStorage, sessionId: string): Promise<void> {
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
