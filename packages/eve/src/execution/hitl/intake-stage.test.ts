import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { admitHumanInput, enforceBudget } from "#execution/hitl/intake.js";
import { createStepRuntimeAndStore } from "#execution/core/step-session.js";
import { usageOf } from "#harness/facts.js";
import { createSessionLimitContinuationRequest } from "#harness/hitl/budget-request.js";
import { askApprovals, queueInput, requestLimit } from "#harness/hitl/index.js";
import { interactionOpened, interactionSettled } from "#harness/interaction-facts.js";
import { requestCalls } from "#harness/session-machine/calls.js";
import { applyTransition, commitOf, sessionView } from "#harness/session-machine/commit.js";
import {
  enterSessionProjection,
  foldPublication,
  stepProjection,
} from "#harness/session-machine/current.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import { recordLateSpend } from "#harness/session-machine/runs.js";
import { receive } from "#harness/session-machine/transitions.js";
import type { HarnessSession, HarnessStepInput, SessionPublication } from "#harness/types.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import type { HarnessMount } from "#shared/harness-definition.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "user" as const,
};

const BOB = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "user" as const,
};

async function createIntakeHarness(options: {
  readonly harness?: HarnessMount;
  readonly sessionUsageLimit?: () => boolean;
  readonly requester?: typeof ALICE;
  readonly responder?: typeof ALICE;
  readonly askApproval?: boolean;
  readonly typedAnswers?: boolean;
}) {
  const ctx = new ContextContainer();
  const core = createCoreAgent({
    ...(options.harness !== undefined && { harness: options.harness }),
    model: "openai/gpt-5.4",
  });
  ctx.set(SessionIdKey, "sess-intake");
  ctx.set(AuthKey, options.responder ?? ALICE);
  ctx.set(SessionKey, {
    auth: { current: options.responder ?? ALICE, initiator: options.requester ?? ALICE },
    sessionId: "sess-intake",
  } as never);

  let session: HarnessSession = {
    compaction: {},
    continuationToken: "tok",
    history: [],
    sessionId: "sess-intake",
  };
  enterSessionProjection(ctx, session.state);
  const live = stepProjection(ctx, session.state);
  const publish = async (publication: SessionPublication) => {
    foldPublication(ctx, publication);
  };
  const open = receive(sessionView(live.read(), session.state), {
    deliveries: [{ deliveryId: "d-open", parts: [{ kind: "text", text: "deploy" }] }],
  });
  await publish(admitDeliveries([{ deliveryId: "d-open" }]));
  session = await applyTransition(session, open, publish);
  const turnId = sessionView(live.read(), session.state).projection.view.session.latestTurnId!;

  if (options.askApproval === true) {
    await publish(
      requestCalls([
        {
          action: {
            callId: "call-1",
            input: { env: "prod" },
            kind: "tool-call",
            toolName: "deploy",
          },
          owner: { turnId },
        },
      ]),
    );
    const ask = askApprovals(sessionView(live.read(), session.state), {
      event: { sequence: 1, stepIndex: 0, turnId },
      messages: [],
      requester: options.requester ?? ALICE,
      requests: [
        {
          call: { callId: "call-1", input: { env: "prod" }, toolName: "deploy" },
          interactionId: "req-approve-1",
          request: {
            kind: "approval",
            options: [
              { id: "approve", label: "Approve" },
              { id: "deny", label: "Deny" },
            ],
            prompt: "Approve deploy?",
          },
        },
      ],
      responseAuthRequiredRequestIds: [],
      tasks: [],
    });
    session = await applyTransition(session, ask, publish);
  }

  const { runtime, store } = createStepRuntimeAndStore({
    config: {
      capabilities: { requestInput: false },
      ctx,
      harness: core.harness,
      resolveModel: core.resolveModel,
      ...(options.sessionUsageLimit !== undefined && {
        sessionUsageLimit: options.sessionUsageLimit,
      }),
      typedAnswers: options.typedAnswers,
    },
    ctx,
    emit: undefined,
    instrumentation: undefined,
    isFrameworkTool: () => false,
    live,
    publish,
    session,
    setFrameworkTools: () => {},
  });
  return {
    admit: async (input: HarnessStepInput) => {
      const deliveries = input.deliveries ?? [];
      if (deliveries.length > 0) {
        await store.publish(admitDeliveries(deliveries.map(({ deliveryId }) => ({ deliveryId }))));
      }
      return await admitHumanInput(runtime, store, input, { takeQueued: true });
    },
    ctx,
    runtime,
    store,
  };
}

describe("HITL intake and security boundary below extends: false", () => {
  it("parses free-text approvals when typedAnswers is enabled (even under extends: false) and skips when typedAnswers is false", async () => {
    const input: HarnessStepInput = {
      deliveries: [{ deliveryId: "d-text", parts: [{ kind: "text", text: "approve" }] }],
      message: "approve",
    };

    for (const harness of [undefined, false as const]) {
      const setup = await createIntakeHarness({ askApproval: true, harness });
      const admitted = await setup.admit(input);
      expect(admitted.kind).toBe("run");
      if (admitted.kind === "run") {
        expect(admitted.consumedMessage).toBe(true);
      }
    }

    const withDisabled = await createIntakeHarness({
      askApproval: true,
      typedAnswers: false,
    });
    const admittedDisabled = await withDisabled.admit(input);
    expect(admittedDisabled.kind).toBe("run");
    if (admittedDisabled.kind === "run") {
      expect(admittedDisabled.consumedMessage).toBe(false);
      expect(admittedDisabled.message).toBe("approve");
    }
  });

  it("converts stale answers to user messages below extends: false", async () => {
    const staleInput: HarnessStepInput = {
      answers: [
        {
          deliveryId: "d-stale",
          interactionId: "req-already-closed",
          optionId: "approve",
          responseId: "resp-stale",
        },
      ],
      deliveries: [{ deliveryId: "d-stale", parts: [] }],
    };

    for (const harness of [undefined, false as const]) {
      const setup = await createIntakeHarness({ askApproval: false, harness });
      const result = await setup.admit(staleInput);
      expect(result.kind).toBe("run");
      if (result.kind === "run") {
        expect(result.message).toBeDefined();
      }
    }
  });

  it.each([true, false])(
    "keeps queued user text separate from a budget answer with typed answers %s",
    async (typedAnswers) => {
      const { admit, store } = await createIntakeHarness({ typedAnswers });
      const ask = createSessionLimitContinuationRequest({
        sessionId: store.session().sessionId,
        turnSequence: 1,
        windowIndex: 0,
      });
      await store.apply(requestLimit(store.view(), ask));
      await store.apply(queueInput(store.view(), { message: "Also check the changelog." }));

      const result = await admit({
        deliveries: [{ deliveryId: "d-budget", parts: [{ kind: "text", text: "approve" }] }],
        message: "approve",
      });

      const responses = Object.values(store.view().projection.view.responses);
      if (typedAnswers) {
        expect(responses).toMatchObject([
          { interactionId: ask.interactionId, value: { optionId: "approve" } },
        ]);
        expect(result).toMatchObject({
          kind: "run",
          input: { message: "Also check the changelog." },
        });
      } else {
        expect(responses).toHaveLength(0);
        expect(result).toMatchObject({
          kind: "run",
          input: { message: expect.stringContaining("approve") },
        });
      }
    },
  );

  it("ignores a repeated settled answer while another prompt is open and preserves queued context", async () => {
    const { admit, store } = await createIntakeHarness({ askApproval: true });
    await store.publish(
      commitOf([
        interactionOpened({
          interactionId: "ask-settled",
          request: { kind: "approval", prompt: "Deploy?" },
          subject: { turnId: store.position().turnId },
        }),
        interactionSettled("ask-settled", "accepted"),
      ]),
    );
    await store.apply(
      queueInput(
        store.view(),
        attachClientContext(
          {
            context: ["queued context"],
            outputSchema: { type: "object" },
          },
          ["context from approval policy"],
        ),
      ),
    );

    const result = await admit({
      answers: [
        {
          deliveryId: "d-repeat",
          interactionId: "ask-settled",
          optionId: "approve",
          responseId: "r-repeat",
        },
      ],
      deliveries: [{ deliveryId: "d-repeat", parts: [] }],
    });

    const tables = store.view().projection.view;
    expect(tables.deliveries["d-repeat"]?.outcome).toBe("ignored");
    expect(tables.interactions["req-approve-1"]?.status).toBe("open");
    expect(result.kind).toBe("run");
    if (result.kind === "run") {
      expect(result.message).toBeUndefined();
      expect(result.input).toMatchObject({
        context: ["queued context"],
        outputSchema: { type: "object" },
      });
      expect(readClientContext(result.input)).toEqual(["context from approval policy"]);
    }
  });

  it("enforces the session budget below every harness layer, even one that answers within budget", async () => {
    const makeWithSpend = async (harness?: HarnessMount, reached = true) => {
      const setup = await createIntakeHarness({
        harness,
        sessionUsageLimit: () => reached,
      });
      await setup.store.publish(
        recordLateSpend([usageOf({ inputTokens: 1000, outputTokens: 100 })]),
      );
      return setup;
    };

    for (const harness of [undefined, false as const]) {
      const setup = await makeWithSpend(harness);
      expect(await enforceBudget(setup.runtime, setup.store, [])).toBeDefined();
    }

    const uncapped = await makeWithSpend(false, false);
    expect(await enforceBudget(uncapped.runtime, uncapped.store, [])).toBeUndefined();
  });

  it("keeps responder authorization unconditionally enforced even under harness: false", async () => {
    const setup = await createIntakeHarness({
      askApproval: true,
      harness: false,
      requester: ALICE,
      responder: BOB,
    });

    const input: HarnessStepInput = {
      answers: [
        {
          deliveryId: "d-bob",
          interactionId: "req-approve-1",
          optionId: "approve",
          responder: BOB,
          responseId: "resp-bob",
        },
      ],
      deliveries: [{ deliveryId: "d-bob", parts: [] }],
    };

    const result = await setup.admit(input);
    expect(result.kind).toBe("run");
    const responseRow = setup.store.view().projection.view.responses["resp-bob"];
    expect(responseRow?.outcome).toBe("refused");
    expect(responseRow?.reason).toContain("Only the person who requested");
    const interaction = setup.store.view().projection.view.interactions["req-approve-1"];
    expect(interaction?.status).toBe("open");
  });

  it("queues context-only delivery without steering or withdrawing an open approval, and opens a turn when idle", async () => {
    const { z } = await import("zod");
    const { createCoreSession, memory } = await import("#embed/core-session.js");
    const { createScriptedModel } = await import("#testing/scripted-model.js");
    const { defineTool } = await import("#tools/definition.js");
    const { openInteractions } = await import("#protocol/session-projection/selectors.js");
    const { storedProjection } = await import("#harness/session-machine/view.js");

    let executedCount = 0;
    const seenRequests: unknown[] = [];
    const scripted = createScriptedModel((call) => {
      seenRequests.push(call.prompt);
      if (seenRequests.length === 1) {
        return {
          toolCall: { id: "call_send_draft", input: { body: "hello" }, name: "send_draft" },
        };
      }
      if (seenRequests.length === 2) {
        return { text: "Draft sent and OAuth noted." };
      }
      return { text: "Handled idle context notice." };
    });

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          send_draft: defineTool({
            approval: () => true,
            description: "Send a draft email.",
            execute: async () => {
              executedCount += 1;
              return "sent";
            },
            inputSchema: z.object({ body: z.string() }),
          }),
        },
      },
      sessionId: "sess-context-only",
      storage: memory(),
    });

    const parked = await session.send("Send the draft.", { auth: ALICE });
    expect(parked.status).toBe("parked");
    const openBefore = openInteractions(
      storedProjection((await session.runtime.getRecord("sess-context-only"))?.state).view,
    );
    expect(openBefore).toHaveLength(1);

    const duringApproval = await session.runtime.deliver("sess-context-only", {
      auth: ALICE,
      context: ["OAuth account connected in browser."],
      deliveries: [{ deliveryId: "d-ctx-1", parts: [] }],
    });
    expect(duringApproval.status).toBe("parked");
    const openAfterContext = openInteractions(
      storedProjection((await session.runtime.getRecord("sess-context-only"))?.state).view,
    );
    expect(openAfterContext).toHaveLength(1);
    expect(openAfterContext[0]?.interactionId).toBe(openBefore[0]?.interactionId);
    expect(executedCount).toBe(0);

    const approved = await session.send("approve", { auth: ALICE });
    expect(approved.status).toBe("idle");
    expect(executedCount).toBe(1);
    expect(JSON.stringify(seenRequests[1])).toContain("OAuth account connected in browser.");

    const idleContext = await session.runtime.deliver("sess-context-only", {
      auth: ALICE,
      context: ["Webhook sync finished while idle."],
      deliveries: [{ deliveryId: "d-ctx-2", parts: [] }],
    });
    expect(idleContext.status).toBe("idle");
    expect(idleContext.settledTurn?.output).toBe("Handled idle context notice.");
    expect(JSON.stringify(seenRequests[2])).toContain("Webhook sync finished while idle.");
  });
});
