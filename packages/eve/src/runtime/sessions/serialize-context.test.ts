import { describe, expect, it } from "vitest";

import { contextStorage } from "#context/container.js";
import { SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { STATE_LAYOUT_KEY, STATE_LAYOUT_VERSION } from "#context/serialize.js";
import { defineState, type StateHandle } from "#definitions/authoring/state.js";
import { EMPTY_STACK } from "#definitions/harness/stack.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { holdSessionAgent } from "#runtime/sessions/session-agent.js";
import { deserializeContext } from "#runtime/sessions/serialize-context.js";

describe("deserializeContext", () => {
  it("keeps state whose key the session agent's harness registers, in a process that has not built it yet", async () => {
    const keyName = "test.cold-harness.recall";
    let handle: StateHandle<{ batches: readonly string[] }> | undefined;
    const agent = createSessionAgent({
      adapters: {} as never,
      connections: () => undefined,
      delegates: () => ({}),
      harness: async () => {
        handle = defineState(keyName, () => ({ batches: [] as readonly string[] }));
        return EMPTY_STACK;
      },
      id: () => "cold-harness-agent",
      reference: () => ({ id: "cold-harness-agent", kind: "runtime" }),
      revision: async () => "rev-1",
      roster: () => ({ local: [], remote: [] }) as never,
      sandbox: async () => undefined,
      settings: () => ({}) as never,
    });
    const release = holdSessionAgent(agent);
    try {
      const restored = await deserializeContext({
        [SESSION_AGENT_CONTEXT_KEY_NAME]: { id: "cold-harness-agent", kind: "runtime" },
        [STATE_LAYOUT_KEY]: STATE_LAYOUT_VERSION,
        [keyName]: { batches: ["t0"] },
      });
      await agent.harness();

      expect(contextStorage.run(restored, () => handle!.get())).toEqual({ batches: ["t0"] });
    } finally {
      release();
    }
  });
});
