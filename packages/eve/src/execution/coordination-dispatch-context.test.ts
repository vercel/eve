import { expect, it } from "vitest";
import { ContextContainer } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { captureAgentSessionContextFromContainer } from "#execution/agent-sessions/context.js";
import { readDurableSession } from "#execution/durable-session-store.js";
import { hydrateDurableSession } from "#execution/session.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { createTestSessionState } from "#testing/session-state.js";
import { withPublished } from "#testing/session-machine.js";
import { DefinitionsStateKey } from "#definitions/cached-slot.js";
import { fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { ChannelKey, SessionAgentKey } from "#execution/session/runtime-context-keys.js";

it("binds dynamic remote credentials to the dispatch checkpoint's parent view", () => {
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, "parent-session");
  ctx.set(ChannelKey, { kind: "http", state: {} } as never);
  ctx.set(
    SessionAgentKey,
    fromCompiledBundle({
      resolvedAgent: { config: {} },
      turnAgent: { id: "parent", tools: [], system: "Help Alice.", model: { id: "test/model" } },
      subagentRegistry: { subagentsByName: new Map() },
    } as never),
  );
  ctx.set(DefinitionsStateKey, {
    latest: {},
    slots: {
      "subagent:subagents/reviewer": {
        digest: "reviewer",
        since: 0,
        value: {
          kind: "remote",
          prepared: { name: "reviewer" },
          remoteAgent: { description: "Review Alice's report.", credentials: true },
        },
      },
    },
  } as never);
  const checkpoint = createTestSessionState(
    { sessionId: "parent-session" },
    { sequence: 0, turnId: "turn_0" },
  );
  const scope = { runId: "model_0", turnId: "turn_0" };
  const session = hydrateDurableSession(readDurableSession(checkpoint));
  const requested = withPublished({ ...session, history: [] }, [
    { type: "model.requested", data: { runId: "model_0", owner: { turnId: "turn_0" } }, scope },
  ]);
  const started = withPublished(requested, [
    { type: "model.started", data: { runId: "model_0", modelId: "test/model", attempt: 0 }, scope },
  ]);
  enterSessionProjection(ctx, started.state);
  const result = captureAgentSessionContextFromContainer({
    callId: "call_1",
    ctx,
    sequence: 0,
    session: started,
    turnId: "turn_0",
  });
  expect(result.dynamicSelections["subagents/reviewer"]).toMatchObject({
    binding: { position: 2, session: { id: "parent-session" } },
  });
  expect(result.agents.reviewer?.description).toBe("Review Alice's report.");
});
