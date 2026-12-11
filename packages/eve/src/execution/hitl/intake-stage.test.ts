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
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import { defineHarness, defineInternalHarness, type Harness } from "#shared/harness-definition.js";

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
  readonly harness?: Harness;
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
  ctx.set(SessionAgentKey, core.agent);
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
      resolveModel: core.resolveModel,
      ...(options.sessionUsageLimit !== undefined && {
        sessionUsageLimit: options.sessionUsageLimit,
      }),
      tools: core.tools,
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

describe("intake stage and HITL security boundary", () => {
  it("parses free-text approvals under defaultEveHarness and skips parsing when eve/text-answers is disabled", async () => {
    const input: HarnessStepInput = {
      deliveries: [{ deliveryId: "d-text", parts: [{ kind: "text", text: "approve" }] }],
      message: "approve",
    };

    const withDefault = await createIntakeHarness({ askApproval: true });
    const admittedDefault = await withDefault.admit(input);
    expect(admittedDefault.kind).toBe("run");
    if (admittedDefault.kind === "run") {
      expect(admittedDefault.consumedMessage).toBe(true);
    }

    const withDisabled = await createIntakeHarness({
      askApproval: true,
      harness: defineHarness({ disable: ["eve/text-answers"] }),
    });
    const admittedDisabled = await withDisabled.admit(input);
    expect(admittedDisabled.kind).toBe("run");
    if (admittedDisabled.kind === "run") {
      expect(admittedDisabled.consumedMessage).toBe(false);
      expect(admittedDisabled.message).toBe("approve");
    }
  });

  it("converts stale answers under defaultEveHarness and skips conversion when eve/stale-answers is disabled", async () => {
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

    const withDefault = await createIntakeHarness({ askApproval: false });
    const defaultResult = await withDefault.admit(staleInput);
    expect(defaultResult.kind).toBe("run");
    if (defaultResult.kind === "run") {
      expect(defaultResult.message).toBeDefined();
    }

    const withDisabled = await createIntakeHarness({
      askApproval: false,
      harness: defineHarness({ disable: ["eve/stale-answers"] }),
    });
    const disabledResult = await withDisabled.admit(staleInput);
    expect(disabledResult.kind).toBe("run");
    if (disabledResult.kind === "run") {
      expect(disabledResult.message).toBeUndefined();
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
    const makeWithSpend = async (harness?: Harness, reached = true) => {
      const setup = await createIntakeHarness({
        harness,
        sessionUsageLimit: () => reached,
      });
      await setup.store.publish(
        recordLateSpend([usageOf({ inputTokens: 1000, outputTokens: 100 })]),
      );
      return setup;
    };

    for (const harness of [
      undefined,
      defineHarness({ extends: false }),
      defineInternalHarness({
        extends: false,
        intake: async () => ({ budget: { kind: "within" } }) as never,
      }),
    ]) {
      const setup = await makeWithSpend(harness);
      expect(await enforceBudget(setup.runtime, setup.store, [])).toBeDefined();
    }

    const uncapped = await makeWithSpend(defineHarness({ extends: false }), false);
    expect(await enforceBudget(uncapped.runtime, uncapped.store, [])).toBeUndefined();
  });

  it("keeps responder authorization unconditionally enforced even under extends: false", async () => {
    const setup = await createIntakeHarness({
      askApproval: true,
      harness: defineHarness({ extends: false }),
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
});
