import { expect, it } from "vitest";
import { z } from "zod";
import { createCoreSession, memory } from "#embed/core-session.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { createBlobSpillStorage } from "#hosts/storage/blob-spill-storage.js";
import { createChunkedKvBlobStore } from "#hosts/storage/blobs.js";
import { createWaveTracker } from "#testing/perf-invariants.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function countRounds() {
  const inner = memory();
  const tracker = createWaveTracker();
  const run = <T>(op: string, key: string, perform: () => Promise<T>) =>
    tracker.record(`${op} ${key.split(":", 1)[0]}`, perform);
  const storage: SessionStorage = {
    cas: (key, version, value) => run("cas", key, () => inner.cas(key, version, value)),
    delete: (key) => run("delete", key, () => inner.delete(key)),
    deletePrefix: (key) => run("deletePrefix", key, () => inner.deletePrefix!(key)),
    get: (key) => run("get", key, () => inner.get(key)),
    list: (key) => run("list", key, () => inner.list(key)),
  };
  return { tracker, storage: createBlobSpillStorage(storage, createChunkedKvBlobStore(storage)) };
}

it.each([
  { calls: 0, budget: 11 },
  { calls: 1, budget: 19 },
])(
  "bounds sequential storage rounds for a spill-wrapped turn with $calls tool calls",
  async ({ calls, budget }) => {
    const { storage, tracker } = countRounds();
    let executions = 0;
    const session = createCoreSession({
      storage,
      agent: {
        model: createScriptedModel(
          calls ? [{ toolCall: { name: "echo", input: { value: 7 } } }, "ok"] : ["ok"],
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        tools: {
          echo: defineTool({
            description: "Echo a value.",
            inputSchema: z.object({ value: z.number() }),
            execute(input) {
              executions++;
              return input.value;
            },
          }),
        },
      },
    });
    try {
      expect((await session.send("hello")).settledTurn?.output).toBe("ok");
      expect(executions).toBe(calls);
      expect(tracker.waves.length, tracker.formatTrace()).toBeLessThanOrEqual(budget);
    } finally {
      session.close();
    }
  },
);

it("coalesces beforeToolStart checkpoints across parallel inline tool calls without relaxing intent-before-effect", async () => {
  const { storage, tracker } = countRounds();
  const order: string[] = [];
  let executions = 0;
  const session = createCoreSession({
    storage: {
      ...storage,
      async cas(key, version, value) {
        if (key.startsWith("session:")) order.push("cas:session");
        return await storage.cas(key, version, value);
      },
    },
    agent: {
      model: createScriptedModel(
        [
          {
            toolCalls: [
              { id: "c1", input: { value: 1 }, name: "echo" },
              { id: "c2", input: { value: 2 }, name: "echo" },
              { id: "c3", input: { value: 3 }, name: "echo" },
            ],
          },
          "done",
        ],
        { chunkDelayInMs: null },
      ).model,
      modelContextWindowTokens: 128_000,
      tools: {
        echo: defineTool({
          description: "Echo a value.",
          inputSchema: z.object({ value: z.number() }),
          execute(input) {
            executions++;
            order.push(`exec:${input.value}`);
            return input.value;
          },
        }),
      },
    },
  });
  try {
    expect((await session.send("run 3")).settledTurn?.output).toBe("done");
    expect(executions).toBe(3);
    const firstExec = order.findIndex((e) => e.startsWith("exec:"));
    const sessionCasBeforeExec = order.slice(0, firstExec).filter((e) => e === "cas:session");
    const sessionCasBetweenExecs = order
      .slice(firstExec, order.findLastIndex((e) => e.startsWith("exec:")) + 1)
      .filter((e) => e === "cas:session");
    expect(sessionCasBeforeExec.length).toBeGreaterThanOrEqual(2);
    expect(sessionCasBetweenExecs).toEqual([]);
    expect(tracker.waves.length, tracker.formatTrace()).toBeLessThanOrEqual(20);
  } finally {
    session.close();
  }
});
