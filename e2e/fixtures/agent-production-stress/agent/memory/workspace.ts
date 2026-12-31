import { defineMemory, defineMemoryProvider } from "eve/memory";
import { inMemory } from "eve/memory/file";

import { ASYNC_SIMULATED_DELAY_MS, SCENARIO_MEMORY, sleepMs } from "../lib/scenarios";

const captureBackend = inMemory();

export default defineMemory({
  description: "Append-mode workspace memory with deterministic recall and completed-turn capture.",
  provider: defineMemoryProvider({
    capture: {
      async "turn.completed"(ctx) {
        const serialized = JSON.stringify(ctx.messages);
        if (!serialized.includes(`[SCENARIO:${SCENARIO_MEMORY}]`)) return;
        const current = await captureBackend.read({
          key: ctx.memory.scope.key,
          signal: ctx.abortSignal,
        });
        const previousCount =
          current === null
            ? 0
            : ((JSON.parse(current.content) as { readonly count?: number }).count ?? 0);
        await captureBackend.write({
          content: JSON.stringify({
            count: previousCount + 1,
            sawAssistant: ctx.messages.some((message) => message.role === "assistant"),
          }),
          expectedVersion: current?.version ?? null,
          key: ctx.memory.scope.key,
          signal: ctx.abortSignal,
        });
      },
    },
    recall: {
      async "turn.started"(ctx) {
        const input = JSON.stringify(ctx.turn.input);
        if (!input.includes(`[SCENARIO:${SCENARIO_MEMORY}]`)) return null;
        await sleepMs(ASYNC_SIMULATED_DELAY_MS, ctx.abortSignal);
        const match = /WORKSPACE_SHIFT=([A-Z0-9_-]+)/u.exec(input);
        if (match?.[1] === undefined) return null;
        return {
          messages: [{ content: `MEMORY_ANCHOR=${match[1]}`, id: "workspace-shift" }],
        };
      },
    },
  }),
  scope: ({ session }) => session.id,
  supersede: "append",
});
