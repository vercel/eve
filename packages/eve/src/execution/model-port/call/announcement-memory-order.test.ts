import { describe, expect, it } from "vitest";

import { mockModel } from "#evals/mock-model.js";
import { createAgent } from "#public/experimental/agent/index.js";
import { defineMemory, defineMemoryProvider } from "#public/memory/index.js";
import { defineTool } from "#tools/definition.js";

describe("announcements and recalled memory", () => {
  it("keeps the first request's messages as the prefix of later requests", async () => {
    const requests: string[][] = [];
    const label = (text: string) =>
      text.includes("recalled_memory")
        ? "MEMORY"
        : text.includes("eve__search")
          ? "TOOLS-NOTE"
          : text;
    const agent = createAgent({
      instructions: "Answer.",
      model: mockModel(({ messages }) => {
        requests.push(messages.filter((m) => m.role === "user").map((m) => label(m.text)));
        return "ok";
      }),
      tools: {
        rare: defineTool({
          deferred: true,
          description: "Rare.",
          inputSchema: { type: "object", properties: {} },
          execute: async () => "x",
        }),
      },
      memory: {
        notes: defineMemory({
          namespace: "n",
          scope: () => "s",
          provider: defineMemoryProvider({
            recall: {
              "turn.started": async () => ({
                messages: [{ id: "m1", content: "Likes short answers." }],
              }),
            },
          }),
        }),
      },
    });
    const session = await agent.session("s1");
    for (const text of ["first", "second", "third"]) await (await session.send(text)).result();

    expect(requests).toHaveLength(3);
    expect(requests[1]!.slice(0, requests[0]!.length)).toEqual(requests[0]);
    expect(requests[2]!.slice(0, requests[1]!.length)).toEqual(requests[1]);
  });
});
