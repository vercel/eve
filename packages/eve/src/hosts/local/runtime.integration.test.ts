// @linux-only: in-process session attributes are OS-independent
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { readInProcessRun } from "#execution/hosts.js";
import { SESSION_ADDRESS_ATTRIBUTE } from "#execution/session-members.js";
import { createFencedChannelRuntime as createLocalRuntime } from "#hosts/runtime/fenced-channel-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";

function addressOf(sessionId: string): string | undefined {
  return readInProcessRun(sessionId)?.attributes[SESSION_ADDRESS_ATTRIBUTE];
}

async function agent() {
  return await createAgent({
    model: markMockModel(new MockLanguageModelV4()),
    name: "local-address",
  });
}

afterEach(() => resetTestRealm());

describe("local runtime session attributes", () => {
  it("records the continuation token a session starts under", async () => {
    const runtime = createLocalRuntime({ agent: await agent() });
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        continuationToken: "board:b1:a1:thread:t1",
        input: {},
      });
      expect(addressOf(handle.sessionId)).toBe("board:b1:a1:thread:t1");
    } finally {
      await runtime.dispose();
    }
  });

  it("records no address for a subagent root session", async () => {
    const runtime = createLocalRuntime({ agent: await agent() });
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "subagent" },
        auth: null,
        continuationToken: "subagent:parent-session:call-1",
        input: { message: "research this" },
        parent: {
          callId: "call-1",
          rootSessionId: "root-session",
          sessionId: "parent-session",
          turn: { id: "turn-1", sequence: 1 },
        },
      });
      expect(addressOf(handle.sessionId)).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });
});
