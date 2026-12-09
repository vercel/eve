import { defineState } from "eve/context";
import { defineHarness } from "eve/experimental/harness";
import { defineDurableTool, type WorldAgent } from "eve/experimental/world";
import { defineTool } from "eve/tools";
import { z } from "zod";

import { exampleModel } from "./model.ts";

// Durable per-session state: it rides in the session checkpoint on the World.
const notes = defineState("example.notes", (): string[] => []);

export const agent: WorldAgent = {
  name: "release-assistant",
  instructions: "You help a team ship releases. Keep answers short.",
  model: exampleModel("assistant"),
  modelContextWindowTokens: 128_000,
  harness: defineHarness({
    instructions: async (_ctx, below) => [
      ...(await below()),
      "Ask for approval before shipping anything.",
    ],
  }),
  tools: {
    remember: defineTool({
      description: "Save a note the team wants kept across turns.",
      inputSchema: z.object({ note: z.string() }),
      execute: async ({ note }) => {
        notes.update((current) => [...current, note]);
        return { notes: notes.get() };
      },
    }),
    ship: defineTool({
      description: "Ship the current release to an environment.",
      inputSchema: z.object({ target: z.string() }),
      // Pauses the turn until someone approves; the answer resumes it.
      approval: () => "user-approval",
      execute: async ({ target }) => ({ shipped: target }),
    }),
    nap: defineDurableTool({
      description: "Wait durably before continuing.",
      inputSchema: z.object({ ms: z.number().int().positive() }),
      // ctx.sleep() parks the session; a delayed queue message wakes it, even in a new process.
      run: async ({ ms }: { readonly ms: number }, ctx) => {
        await ctx.sleep(ms);
        return { sleptMs: ms };
      },
    }),
  },
  subagents: {
    researcher: {
      description: "Answers research questions.",
      instructions: "Answer in one sentence.",
      model: exampleModel("researcher"),
      modelContextWindowTokens: 128_000,
    },
  },
};
