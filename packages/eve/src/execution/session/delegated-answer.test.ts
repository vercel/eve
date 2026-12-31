import { describe, expect, it } from "vitest";

import { ResponseSegment } from "#client/session-utils.js";
import { createAgent } from "#embed/create-agent.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { createAgent as createEmbeddedAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { filterEventsByType } from "#testing/events.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

async function nextTurn(reader: ReadableStreamDefaultReader<SessionStreamEvent>) {
  const segment = new ResponseSegment();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    events.push(next.value);
    if (segment.observe(next.value)) return events;
  }
  throw new Error("Session stream closed before turn settled.");
}

describe("delegated agent approval answers", () => {
  it("does not accept a parent agent message as an approval response", async () => {
    const executions: string[] = [];
    const scripted = createScriptedModel([
      { toolCall: { id: "call-approve", input: {}, name: "approve_change" } },
      "Done.",
    ]);
    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      defaultTools: false,
      model: markMockModel(scripted.model),
      modelContextWindowTokens: 200_000,
      name: "delegated-answer",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: {
        approve_change: defineTool({
          approval: always(),
          description: "Apply a change after it is approved.",
          execute: () => {
            executions.push("approve_change");
            return { applied: true };
          },
          inputSchema: {},
        }),
      },
    });
    const childContinuationToken = "subagent:parent-session:call-1";
    const embedded = createEmbeddedAgent(agent.config!);
    const runtime = createEmbeddedRuntime(embedded);
    try {
      const child = await runtime.createSession({
        adapter: {
          kind: "subagent",
          state: {
            callId: "call-1",
            parentContinuationToken: sessionInboxHookToken(childContinuationToken),
            parentSessionId: "parent-session",
            subagentName: "researcher",
          },
        },
        auth: ALICE,
        capabilities: { requestInput: true },
        continuationToken: childContinuationToken,
        input: { message: "Use the approve_change tool exactly once." },
      });
      const reader = child.events.getReader();
      try {
        const held = await nextTurn(reader);
        const approval = filterEventsByType(held, "interaction.opened").find(
          ({ data }) => data.request.kind === "approval",
        );
        expect(approval).toBeDefined();
        expect(filterEventsByType(held, "turn.paused")).toMatchObject([
          {
            data: { awaiting: [{ interactionId: approval!.data.interactionId }] },
            type: "turn.paused",
          },
        ]);

        await expect(
          runtime.dispatchSession({
            command: {
              auth: ALICE,
              caller: {
                callId: "call-1",
                replyTo: { kind: "hook", token: sessionInboxHookToken(childContinuationToken) },
                subagentName: "researcher",
              },
              kind: "send",
              payload: { message: "approve" },
            },
            sessionId: child.sessionId,
          }),
        ).resolves.toMatchObject({ sessionId: child.sessionId, status: "accepted" });

        const resumed = await nextTurn(reader);
        const outcomes = filterEventsByType(resumed, "interaction.settled")
          .filter(({ data }) => data.interactionId === approval!.data.interactionId)
          .map(({ data }) => data.outcome);
        expect({ executions, outcomes }).toEqual({ executions: [], outcomes: ["withdrawn"] });
      } finally {
        reader.releaseLock();
      }
    } finally {
      await embedded.close();
    }
  });
});
