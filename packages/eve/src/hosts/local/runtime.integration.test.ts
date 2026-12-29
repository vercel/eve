// @linux-only: in-process session attributes are OS-independent
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { createAgent } from "#embed/create-agent.js";
import { readInProcessRun } from "#execution/hosts.js";
import { SESSION_ADDRESS_ATTRIBUTE } from "#execution/session-members.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { createInstrumentationHooks } from "#instrumentation/lifecycle.js";
import {
  getInstrumentationRuntime,
  registerInstrumentationRuntime,
} from "#instrumentation/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { isRunExpired } from "#shared/run-errors.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { textStreamResult } from "#testing/scripted-model.js";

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

  it("expires metadata-only in-memory session history after ending while retaining full-capture sessions", async () => {
    const key = Symbol.for("eve.instrumentation-runtime");
    const globalStore = globalThis as Record<symbol, unknown>;
    const previous = getInstrumentationRuntime();
    registerInstrumentationRuntime({
      forceFlush: async () => {},
      hooks: createInstrumentationHooks([]),
      otelSettings: {
        traceChannelRequests: false,
        tracePolicy: ({ principalType }) => ({
          emit: true,
          recordInputs: principalType !== "metadata-only",
          recordOutputs: principalType !== "metadata-only",
        }),
      },
      runInContext: (_context, fn) => fn(),
      shutdown: async () => {},
    });

    const retentionAgent = await createAgent({
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => textStreamResult("Hello Alice."),
          modelId: "local-retention-scripted",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "local-retention",
      sandbox: JustBashSandbox.environment(),
    });
    const runtime = createLocalRuntime({ agent: retentionAgent });
    try {
      const fullAuth = {
        attributes: {},
        authenticator: "test",
        issuer: "test",
        principalId: "alice",
        principalType: "user" as const,
      };
      const metadataOnlyAuth = {
        attributes: {},
        authenticator: "test",
        issuer: "test",
        principalId: "alice",
        principalType: "metadata-only" as const,
      };

      const fullAddress = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "http",
        continuationToken: "retention:full",
        runtime,
      });
      const fullTurn = await (await fullAddress.send("Full message.", { auth: fullAuth })).result();
      await runtime.dispatchSession({
        command: { deliveryId: "end-full", kind: "reset" },
        sessionId: fullTurn.sessionId,
      });

      const metaAddress = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "http",
        continuationToken: "retention:metadata-only",
        runtime,
      });
      const metaTurn = await (
        await metaAddress.send("Metadata-only message.", { auth: metadataOnlyAuth })
      ).result();
      await runtime.dispatchSession({
        command: { deliveryId: "end-meta", kind: "reset" },
        sessionId: metaTurn.sessionId,
      });

      await new Promise((resolve) => setTimeout(resolve, 120));

      const retainedLines: unknown[] = [];
      for await (const line of await runtime.getLineStream(fullTurn.sessionId, { follow: false })) {
        retainedLines.push(line);
      }
      expect(JSON.stringify(retainedLines)).toContain("Full message.");

      let expiredError: unknown;
      try {
        await runtime.getLineStream(metaTurn.sessionId, { follow: false });
      } catch (error) {
        expiredError = error;
      }
      expect(isRunExpired(expiredError)).toBe(true);
    } finally {
      await runtime.dispose();
      if (previous === undefined) delete globalStore[key];
      else globalStore[key] = previous;
    }
  });
});
