import { expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import { createBlobSpillStorage } from "#hosts/storage/blob-spill-storage.js";
import { createChunkedKvBlobStore } from "#hosts/storage/blobs.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function countRounds() {
  const inner = memory();
  const rounds: string[][] = [];
  let gate: Promise<void> | undefined;
  async function run<T>(op: string, key: string, perform: () => Promise<T>) {
    if (gate === undefined) {
      rounds.push([]);
      gate = new Promise<void>((resolve) => {
        setImmediate(() => {
          gate = undefined;
          resolve();
        });
      });
    }
    rounds.at(-1)!.push(`${op} ${key.split(":", 1)[0]}`);
    await gate;
    return perform();
  }
  const storage: SessionStorage = {
    cas: (key, version, value) => run("cas", key, () => inner.cas(key, version, value)),
    delete: (key) => run("delete", key, () => inner.delete(key)),
    deletePrefix: (key) => run("deletePrefix", key, () => inner.deletePrefix!(key)),
    get: (key) => run("get", key, () => inner.get(key)),
    list: (key) => run("list", key, () => inner.list(key)),
  };
  return { rounds, storage: createBlobSpillStorage(storage, createChunkedKvBlobStore(storage)) };
}

it.each([
  { calls: 0, budget: 11 },
  { calls: 1, budget: 19 },
])(
  "bounds sequential storage rounds for a spill-wrapped turn with $calls tool calls",
  async ({ calls, budget }) => {
    const { storage, rounds } = countRounds();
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
      const trace = rounds.map((ops, i) => `${i + 1}: ${ops.join(", ")}`).join("\n");
      expect(rounds.length, trace).toBeLessThanOrEqual(budget);
    } finally {
      session.close();
    }
  },
);
