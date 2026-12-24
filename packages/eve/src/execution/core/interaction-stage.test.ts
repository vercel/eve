import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ConnectionAuthorizationRequiredError } from "#connections/errors.js";
import { mergeCoreHost, type HostPorts } from "#context/core-host.js";
import { finalizeInteractionOpening } from "#definitions/harness/stack.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { ContextContainer } from "#context/container.js";
import { AuthKey, InitiatorAuthKey } from "#context/keys.js";
import { stackOf } from "#definitions/harness/stack.js";
import {
  authContextToJson,
  MISSING_DETACHED_OWNER_AUTH_REASON,
  resolveInteractionOwnerAuth,
} from "#execution/core/continuation-auth.js";
import { initiatorAuthOf } from "#execution/core/interaction-stage.js";
import { createInteractionTimeoutHarness } from "#execution/core/interaction-timeout-harness.js";
import { admitHumanInput } from "#execution/hitl/intake.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { EMPTY_TURN_STATE, writeTurnState } from "#harness/session-machine/state.js";
import type { SessionView } from "#harness/session-machine/view.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import { relayedInteractionEvents } from "#execution/hitl/interaction-relay.js";
import { eveModelErrorsPort } from "#execution/model-port/call/gateway-errors.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { defineModel } from "#models/definition.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import {
  reduceTranscriptBlockEvents,
  type PendingApprovalBlock,
} from "#protocol/session-projection/transcript-blocks.js";
import type { AuthorizationDefinition, TokenResult } from "#shared/connection-types.js";
import { activeStagesOf, defineHarness, HARNESS_STAGE } from "#shared/harness-definition.js";
import { ALICE, BOB, coreTestSession, ofType, withAuthPorts } from "#testing/core-session.js";
import { createScriptedModel, textStreamResult } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { askQuestion } from "#tools/provided/ask-question.js";

function extractToolOutputs(
  prompt: readonly { readonly role: string; readonly content: unknown }[],
) {
  return prompt.flatMap((msg) =>
    msg.role === "tool" && Array.isArray(msg.content)
      ? msg.content.flatMap((part) =>
          part && typeof part === "object" && "type" in part && part.type === "tool-result"
            ? [part as { readonly toolName: string; readonly output: unknown }]
            : [],
        )
      : [],
  );
}

describe("defineHarness({ interaction: { open, respond } })", () => {
  it("tracks interactionOpen and interactionRespond stage bits and validates layer handlers", () => {
    const openOnly = defineHarness({ interaction: { open: async (_ctx, below) => await below() } });
    const respondOnly = defineHarness({
      interaction: { respond: async (_ctx, below) => await below() },
    });
    expect(activeStagesOf(openOnly) & HARNESS_STAGE.interactionOpen).toBeTruthy();
    expect(activeStagesOf(openOnly) & HARNESS_STAGE.interactionRespond).toBe(0);
    expect(activeStagesOf(openOnly) & HARNESS_STAGE.steerWork).toBe(0);
    expect(activeStagesOf(respondOnly) & HARNESS_STAGE.interactionRespond).toBeTruthy();
    expect(activeStagesOf(respondOnly) & HARNESS_STAGE.interactionOpen).toBe(0);

    expect(() => defineHarness({ interaction: { bad: () => ({}) } as never })).toThrow(
      'Harness layer "interaction" has no "bad" handler',
    );
    expect(() => defineHarness({ interaction: { open: "not-a-fn" as never } })).toThrow(
      'Harness layer "interaction.open" must be of type function',
    );
  });

  it("validates ISO-8601 expiresAt and clamps against an earlier future signIn.expiresAt", () => {
    const nowMs = Date.parse("2026-12-23T12:00:00.000Z");
    const clamped = finalizeInteractionOpening(
      {
        expiresAt: "2026-12-23T12:30:00.000Z",
        request: {
          kind: "sign-in",
          prompt: "Sign in",
          signIn: {
            expiresAt: "2026-12-23T12:05:00.000Z",
            name: "github",
          },
        },
      },
      nowMs,
    );
    expect(clamped.expiresAt).toBe("2026-12-23T12:05:00.000Z");

    const unclamped = finalizeInteractionOpening(
      {
        expiresAt: "2026-12-23T12:02:00.000Z",
        request: {
          kind: "sign-in",
          prompt: "Sign in",
          signIn: {
            expiresAt: "2026-12-23T12:05:00.000Z",
            name: "github",
          },
        },
      },
      nowMs,
    );
    expect(unclamped.expiresAt).toBe("2026-12-23T12:02:00.000Z");

    expect(() =>
      finalizeInteractionOpening(
        {
          expiresAt: "not-a-timestamp",
          request: { kind: "approval", prompt: "Approve?" },
        },
        nowMs,
      ),
    ).toThrow(/ISO-8601/);
  });

  it("shapes approval labels, attaches structured data, and projects into transcript-blocks and relays", async () => {
    const baseMs = Date.parse("2026-12-23T10:00:00.000Z");
    let executed = 0;
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          interaction: {
            open: async (ctx, below) => {
              const opening = await below();
              if (ctx.kind !== "approval") return opening;
              return {
                ...opening,
                data: { diff: { after: "v2", before: "v1" }, tool: ctx.toolName ?? "" },
                expiresAt: new Date(ctx.now.getTime() + 60_000).toISOString(),
                request: {
                  ...opening.request,
                  options: [
                    { id: "approve", label: "Aprovar", style: "primary" },
                    { id: "deny", label: "Recusar", style: "danger" },
                  ],
                  prompt: `Aprovar ${ctx.toolName}?`,
                },
              };
            },
          },
        }),
        tools: {
          update_record: defineTool({
            approval: { request: always() },
            description: "Update a record.",
            execute: async () => {
              executed += 1;
              return { ok: true };
            },
            inputSchema: z.object({ id: z.string() }),
          }),
        },
      },
      now: () => baseMs,
      sessionId: "interaction-open-shape",
      steps: (opts) => {
        const results = extractToolOutputs(opts.prompt);
        if (results.length > 0) return "Updated.";
        return { toolCall: { id: "call-1", input: { id: "rec-42" }, name: "update_record" } };
      },
    });

    const parked = await session.send("Update rec-42", { auth: ALICE });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(baseMs + 60_000);

    const [openRow] = await session.pending();
    expect(openRow?.request.prompt).toBe("Aprovar update_record?");
    expect(openRow?.request.options?.map((o) => o.label)).toEqual(["Aprovar", "Recusar"]);
    expect(openRow?.request.data).toEqual({
      diff: { after: "v2", before: "v1" },
      tool: "update_record",
    });
    expect(openRow?.request.expiresAt).toBe("2026-12-23T10:01:00.000Z");

    const events = await session.readEvents();
    const blockState = reduceTranscriptBlockEvents(events as readonly SessionEvent[]);
    const approvalBlock = blockState.blocks.find(
      (b): b is PendingApprovalBlock => b.kind === "pending-approval",
    );
    expect(approvalBlock?.request.data).toEqual({
      diff: { after: "v2", before: "v1" },
      tool: "update_record",
    });
    expect(approvalBlock?.request.expiresAt).toBe("2026-12-23T10:01:00.000Z");

    const openedEvent = ofType(events, "interaction.opened")[0]!;
    const relayed = relayedInteractionEvents(
      viewOfEvents(events).view,
      openedEvent as SessionEvent,
      "interaction-open-shape",
    );
    expect(relayed).toHaveLength(1);
    const relayedOpened = relayed[0]!;
    expect(relayedOpened.type).toBe("interaction.opened");
    if (relayedOpened.type === "interaction.opened") {
      expect(relayedOpened.data.request.data).toEqual({
        diff: { after: "v2", before: "v1" },
        tool: "update_record",
      });
      expect(relayedOpened.data.request.expiresAt).toBe("2026-12-23T10:01:00.000Z");
    }

    expect(executed).toBe(0);
    await session.answer(openRow!.interactionId, { optionId: "approve" }, { auth: ALICE });
    expect(executed).toBe(1);
  });

  it("blocks typed answers when acceptsTypedAnswers is false while still accepting button clicks", async () => {
    let executed = 0;
    const makeSession = (sessionId: string) =>
      coreTestSession({
        agent: {
          defaultTools: false,
          harness: defineHarness({
            interaction: {
              open: async (ctx, below) => {
                const opening = await below();
                return ctx.kind === "approval"
                  ? { ...opening, acceptsTypedAnswers: false }
                  : opening;
              },
            },
          }),
          tools: {
            send_email: defineTool({
              approval: { request: always() },
              description: "Send an email.",
              execute: async () => {
                executed += 1;
                return { sent: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        sessionId,
        steps: (opts) => {
          const results = extractToolOutputs(opts.prompt);
          if (results.length > 0) return "Done.";
          return { toolCall: { id: "call-email", input: {}, name: "send_email" } };
        },
      });

    const typedSession = makeSession("buttons-only-typed");
    expect((await typedSession.send("Send it", { auth: ALICE })).status).toBe("parked");
    const [pendingTyped] = await typedSession.pending();
    expect(pendingTyped?.request.acceptsTypedAnswers).toBe(false);

    await typedSession.send("approve", { auth: ALICE });
    expect(executed).toBe(0);
    expect(
      ofType(await typedSession.readEvents(), "interaction.settled").map((e) => e.data.outcome),
    ).toEqual(["withdrawn"]);

    const buttonSession = makeSession("buttons-only-click");
    expect((await buttonSession.send("Send it", { auth: ALICE })).status).toBe("parked");
    const [pendingClick] = await buttonSession.pending();
    await buttonSession.answer(
      pendingClick!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    expect(executed).toBe(1);
  });

  it("vetoes unauthorized responders on ask_question and leaves the question open for the initiator", async () => {
    const observed: Array<{ readonly responderId: string; readonly initiatorId?: string }> = [];
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          interaction: {
            respond: async (ctx, below) => {
              const base = await below();
              observed.push({ initiatorId: ctx.initiator?.id, responderId: ctx.responder.id });
              if (base.status === "rejected") return base;
              if (
                ctx.kind === "question" &&
                ctx.initiator !== undefined &&
                ctx.responder.id !== ctx.initiator.id
              ) {
                return {
                  reason: "Only the requester may answer this question.",
                  status: "rejected",
                };
              }
              return base;
            },
          },
        }),
        tools: { ask_question: askQuestion },
      },
      sessionId: "question-responder-policy",
      steps: (opts) => {
        const results = extractToolOutputs(opts.prompt);
        if (results.length > 0) return `Answer: ${JSON.stringify(results[0]?.output)}`;
        return {
          toolCall: {
            id: "call-ask",
            input: {
              options: [
                { description: "US East", id: "us-east", label: "US East" },
                { description: "EU West", id: "eu-west", label: "EU West" },
              ],
              question: "Which region?",
            },
            name: "ask_question",
          },
        };
      },
    });

    expect((await session.send("Deploy please", { auth: ALICE })).status).toBe("parked");
    const [question] = await session.pending();
    expect(question?.request.kind).toBe("question");

    await session.answer(question!.interactionId, { optionId: "eu-west" }, { auth: BOB });
    expect(observed).toEqual([{ initiatorId: "alice", responderId: "bob" }]);
    const eventsAfterBob = await session.readEvents();
    expect(ofType(eventsAfterBob, "response.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: "Only the requester may answer this question.",
        }),
      }),
    );
    expect(ofType(eventsAfterBob, "interaction.settled")).toEqual([]);
    expect(await session.pending()).toHaveLength(1);

    const finished = await session.answer(
      question!.interactionId,
      { optionId: "us-east" },
      { auth: ALICE },
    );
    expect(finished.status).toBe("idle");
    expect(finished.settledTurn?.output).toContain("us-east");
  });

  it("enforces monotonic safety: outer interaction.respond cannot flip core or inner rejections to allowed", async () => {
    let executed = 0;
    const permissiveOuter = defineHarness({
      interaction: {
        respond: async (_ctx, below) => {
          await below();
          return { status: "allowed" };
        },
      },
    });
    const skippingOuter = defineHarness({
      interaction: {
        respond: () => ({ status: "allowed" }),
      },
    });
    const rejectingInner = defineHarness({
      interaction: {
        respond: () => ({ reason: "Blocked by inner policy.", status: "rejected" }),
      },
    });

    for (const [label, outer] of [
      ["calls-below", permissiveOuter],
      ["skips-below", skippingOuter],
    ] as const) {
      const session = coreTestSession({
        agent: {
          defaultTools: false,
          harness: outer,
          tools: {
            danger: defineTool({
              approval: { request: always() },
              description: "Dangerous action.",
              execute: async () => {
                executed += 1;
                return { ran: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
        sessionId: `monotonic-core-${label}`,
        steps: (opts) =>
          extractToolOutputs(opts.prompt).length > 0
            ? "Done."
            : { toolCall: { id: "call-danger", input: {}, name: "danger" } },
      });
      await session.send("Run danger", { auth: ALICE });
      const [ask] = await session.pending();
      await session.answer(ask!.interactionId, { optionId: "approve" }, { auth: BOB });
      expect(executed).toBe(0);
      expect(await session.pending()).toHaveLength(1);
      expect(
        ofType(await session.readEvents(), "response.settled").some(
          (e) => e.data.outcome === "refused",
        ),
      ).toBe(true);
    }

    const customResponseSession = coreTestSession({
      agent: {
        defaultTools: false,
        harness: permissiveOuter,
        tools: {
          custom_danger: defineTool({
            approval: {
              request: always(),
              response: () => ({ reason: "Core tool authorizer denied.", status: "rejected" }),
            },
            description: "Custom danger.",
            execute: async () => {
              executed += 1;
              return { ran: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      sessionId: "monotonic-custom-response",
      steps: (opts) =>
        extractToolOutputs(opts.prompt).length > 0
          ? "Done."
          : { toolCall: { id: "call-custom", input: {}, name: "custom_danger" } },
    });
    await customResponseSession.send("Run custom", { auth: ALICE });
    const [customAsk] = await customResponseSession.pending();
    await customResponseSession.answer(
      customAsk!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    expect(executed).toBe(0);
    expect(
      ofType(await customResponseSession.readEvents(), "response.settled").some(
        (e) => e.data.outcome === "refused" && e.data.reason === "Core tool authorizer denied.",
      ),
    ).toBe(true);

    for (const [label, outer] of [
      ["calls-below", permissiveOuter],
      ["skips-below", skippingOuter],
    ] as const) {
      const layeredSession = coreTestSession({
        agent: {
          defaultTools: false,
          harness: defineHarness([outer, rejectingInner]),
          tools: { ask_question: askQuestion },
        },
        sessionId: `monotonic-layered-inner-${label}`,
        steps: (opts) =>
          extractToolOutputs(opts.prompt).length > 0
            ? "Done."
            : { toolCall: { id: "call-q", input: { question: "Proceed?" }, name: "ask_question" } },
      });
      await layeredSession.send("Ask me", { auth: ALICE });
      const [layeredQ] = await layeredSession.pending();
      await layeredSession.answer(layeredQ!.interactionId, { text: "yes" }, { auth: ALICE });
      expect(await layeredSession.pending()).toHaveLength(1);
      expect(
        ofType(await layeredSession.readEvents(), "response.settled").some(
          (e) => e.data.outcome === "refused" && e.data.reason === "Blocked by inner policy.",
        ),
      ).toBe(true);
    }
  });

  it("expires due approvals cleanly, rejects late answers, and projects expired outcome in transcript-blocks", async () => {
    let clock = Date.parse("2026-12-23T12:00:00.000Z");
    let executed = 0;
    const seenToolResults: unknown[] = [];
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: createInteractionTimeoutHarness({ approvalMs: 30_000 }),
        tools: {
          deploy: defineTool({
            approval: { request: always() },
            description: "Deploy service.",
            execute: async () => {
              executed += 1;
              return { deployed: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      now: () => clock,
      sessionId: "expire-approval",
      steps: (opts) => {
        const results = extractToolOutputs(opts.prompt);
        if (results.length > 0) {
          seenToolResults.push(...results.map((r) => r.output));
          return "Approval timed out, not deployed.";
        }
        return { toolCall: { id: "call-deploy", input: {}, name: "deploy" } };
      },
    });

    const parked = await session.send("Deploy now", { auth: ALICE });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(clock + 30_000);
    const [ask] = await session.pending();
    expect(ask?.request.expiresAt).toBe("2026-12-23T12:00:30.000Z");

    clock += 30_000;
    const resumed = await session.wake();
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn?.output).toBe("Approval timed out, not deployed.");
    expect(executed).toBe(0);
    expect(seenToolResults).toEqual([
      {
        type: "error-json",
        value: {
          approval: { interactionId: ask!.interactionId, status: "expired" },
          code: "TOOL_EXECUTION_DENIED",
          message: "Interaction timed out",
          tool: { result: "not_run" },
        },
      },
    ]);

    const events = await session.readEvents();
    expect(ofType(events, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: ask!.interactionId,
          outcome: "expired",
          reason: "Interaction timed out",
        }),
      }),
    );

    const blocks = reduceTranscriptBlockEvents(events as readonly SessionEvent[]).blocks;
    const block = blocks.find((b): b is PendingApprovalBlock => b.kind === "pending-approval");
    expect(block?.status).toBe("resolved");
    expect(block?.outcome).toBe("expired");
    expect(block?.request.expiresAt).toBe("2026-12-23T12:00:30.000Z");
  });

  it("expires due approvals before admitting a late approve answer and refuses the late delivery", async () => {
    let clock = Date.parse("2026-12-23T12:00:00.000Z");
    let executed = 0;
    const seenPrompts: unknown[] = [];
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: createInteractionTimeoutHarness({ approvalMs: 10_000 }),
        tools: {
          deploy: defineTool({
            approval: { request: always() },
            description: "Deploy service.",
            execute: async () => {
              executed += 1;
              return { deployed: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      now: () => clock,
      sessionId: "expire-before-late-answer",
      steps: (opts) => {
        if (extractToolOutputs(opts.prompt).length > 0) {
          seenPrompts.push(...opts.prompt);
          return "Handled.";
        }
        return { toolCall: { id: "call-late", input: {}, name: "deploy" } };
      },
    });

    await session.send("Deploy", { auth: ALICE });
    const [ask] = await session.pending();
    clock += 15_000;
    const settled = await session.answer(
      ask!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    expect(settled.status).toBe("idle");
    expect(executed).toBe(0);
    const events = await session.readEvents();
    expect(
      ofType(events, "interaction.settled").find((e) => e.data.interactionId === ask!.interactionId)
        ?.data.outcome,
    ).toBe("expired");
    expect(ofType(events, "response.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: "Interaction timed out",
        }),
      }),
    );
    expect(ofType(events, "delivery.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: "Interaction timed out",
        }),
      }),
    );
    expect(JSON.stringify(seenPrompts)).not.toContain("earlier interactive prompt");
  });

  it("refuses a late direct answer to an already-expired approval without opening a new turn", async () => {
    let clock = Date.parse("2026-12-23T12:00:00.000Z");
    let modelCalls = 0;
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: createInteractionTimeoutHarness({ approvalMs: 10_000 }),
        tools: {
          deploy: defineTool({
            approval: { request: always() },
            description: "Deploy service.",
            execute: async () => ({ deployed: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      now: () => clock,
      sessionId: "refuse-after-expired",
      steps: (opts) => {
        modelCalls += 1;
        return extractToolOutputs(opts.prompt).length > 0
          ? "Expired."
          : { toolCall: { id: "call-already-expired", input: {}, name: "deploy" } };
      },
    });

    await session.send("Deploy", { auth: ALICE });
    const [ask] = await session.pending();
    clock += 10_000;
    const woke = await session.wake();
    expect(woke?.status).toBe("idle");
    const callsAfterWake = modelCalls;

    clock += 5_000;
    const late = await session.answer(ask!.interactionId, { optionId: "approve" }, { auth: ALICE });
    expect(late.status).toBe("idle");
    expect(modelCalls).toBe(callsAfterWake);
    const events = await session.readEvents();
    expect(ofType(events, "response.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: "Interaction timed out",
        }),
      }),
    );
    expect(ofType(events, "delivery.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: "Interaction timed out",
        }),
      }),
    );
  });

  it("runs toolResult stage with outcome denied when an approval expires", async () => {
    let clock = Date.parse("2026-12-23T12:00:00.000Z");
    const observed: { readonly outcome: string; readonly toolName: string }[] = [];
    const seenToolResults: unknown[] = [];
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          use: [
            createInteractionTimeoutHarness({ approvalMs: 30_000 }),
            defineHarness({
              toolResult: async (ctx, below) => {
                observed.push({ outcome: ctx.outcome, toolName: ctx.toolName });
                if (ctx.outcome === "denied") {
                  return { type: "text", value: "Approval expired; ask again later." };
                }
                return await below();
              },
            }),
          ],
        }),
        tools: {
          deploy: defineTool({
            approval: { request: always() },
            description: "Deploy service.",
            execute: async () => ({ deployed: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      now: () => clock,
      sessionId: "expire-approval-tool-result",
      steps: (opts) => {
        const results = extractToolOutputs(opts.prompt);
        if (results.length > 0) {
          seenToolResults.push(...results.map((r) => r.output));
          return "Noted custom guidance.";
        }
        return { toolCall: { id: "call-tr", input: {}, name: "deploy" } };
      },
    });

    const parked = await session.send("Deploy now", { auth: ALICE });
    expect(parked.status).toBe("parked");
    clock += 30_000;
    const resumed = await session.wake();
    expect(resumed?.status).toBe("idle");
    expect(observed).toEqual([{ outcome: "denied", toolName: "deploy" }]);
    expect(seenToolResults).toEqual([
      { type: "error-text", value: "Approval expired; ask again later." },
    ]);
  });

  it("expires ask_question with AskQuestionOutput { status: 'expired' }", async () => {
    let clock = Date.parse("2026-12-23T13:00:00.000Z");
    const seenOutputs: unknown[] = [];
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: createInteractionTimeoutHarness({ questionMs: 20_000 }),
        tools: { ask_question: askQuestion },
      },
      now: () => clock,
      sessionId: "expire-ask-question",
      steps: (opts) => {
        const results = extractToolOutputs(opts.prompt);
        if (results.length > 0) {
          seenOutputs.push(results[0]?.output);
          return "Question expired, proceeding with default.";
        }
        return {
          toolCall: {
            id: "call-ask-exp",
            input: { question: "Pick a color?" },
            name: "ask_question",
          },
        };
      },
    });

    const parked = await session.send("Need input", { auth: ALICE });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(clock + 20_000);
    const [q] = await session.pending();
    expect(q?.request.expiresAt).toBe("2026-12-23T13:00:20.000Z");

    clock += 20_000;
    const resumed = await session.wake();
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn?.output).toBe("Question expired, proceeding with default.");
    expect(seenOutputs).toEqual([{ type: "json", value: { status: "expired" } }]);
    expect(ofType(await session.readEvents(), "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: q!.interactionId,
          outcome: "expired",
          reason: "Interaction timed out",
        }),
      }),
    );
  });

  it("expires a budget continuation prompt and ends the turn cleanly", async () => {
    let clock = Date.parse("2026-12-23T14:00:00.000Z");
    const scripted = createScriptedModel((_opts, n) => ({
      text: `Reply ${n}`,
      usage: { inputTokens: 25, outputTokens: 5 },
    }));
    const session = createCoreSession({
      agent: {
        harness: createInteractionTimeoutHarness({ budgetMs: 15_000 }),
        instructions: "Budgeted helper.",
        limits: { sessionUsage: ({ total }) => total.inputTokens >= 10 },
        model: scripted.model,
        name: "budget-expiry",
      },
      capabilities: { requestInput: true },
      now: () => clock,
      sessionId: "expire-budget",
      storage: memory(),
    });

    expect((await session.send("Turn 1")).settledTurn?.output).toBe("Reply 1");
    const parked = await session.send("Turn 2");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(clock + 15_000);
    const [budget] = await session.pending();
    expect(budget?.request.kind).toBe("budget");

    clock += 15_000;
    const woken = await session.wake();
    expect(woken?.status).toBe("idle");
    expect(await session.pending()).toEqual([]);
    const events: SessionStreamEvent[] = [];
    for await (const e of session.stream({ follow: false })) events.push(e);
    expect(ofType(events, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: budget!.interactionId,
          outcome: "expired",
          reason: "Interaction timed out",
        }),
      }),
    );
  });

  it("expires a model sign-in cleanly so another caller in a shared thread can immediately proceed", async () => {
    let clock = Date.parse("2026-12-23T15:00:00.000Z");
    let allowBobModel = false;
    const auth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/billing" },
      async getToken(): Promise<TokenResult> {
        throw new ConnectionAuthorizationRequiredError("billing");
      },
      async startAuthorization({ callbackUrl }) {
        return {
          challenge: {
            callbackUrl,
            displayName: "Billing",
            expiresAt: new Date(clock + 300_000).toISOString(),
            url: "https://idp.example/authorize",
          },
          state: { started: true },
        };
      },
      async completeAuthorization() {
        return { token: "unused" };
      },
    };
    const billingModel = defineModel({
      auth,
      create() {
        return markMockModel(
          new MockLanguageModelV4({ doStream: async () => textStreamResult("Signed in.") }),
        );
      },
      id: "billing/claude",
    });
    const plainModel = createScriptedModel(() => "Hello Bob!");
    const hostPorts: HostPorts = mergeCoreHost(withAuthPorts(), {
      provider: { modelErrors: eveModelErrorsPort },
    });
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness([
          createInteractionTimeoutHarness({ signInMs: 30_000 }),
          defineHarness({
            model: (ctx, below) => {
              if (ctx.purpose === "compaction") return below();
              return allowBobModel ? "plain/model" : "billing/claude";
            },
          }),
        ]),
        model: "billing/claude",
        resolveModel: (ref) =>
          (ref.id === "billing/claude" ? billingModel : plainModel.model) as never,
      },
      hostPorts,
      now: () => clock,
      sessionId: "expire-model-sign-in",
      steps: [],
    });

    const parked = await session.send("Check billing", { auth: ALICE });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(clock + 30_000);
    const [signIn] = await session.pending();
    expect(signIn?.request.kind).toBe("sign-in");
    expect(signIn?.request.expiresAt).toBe("2026-12-23T15:00:30.000Z");

    clock += 30_000;
    const expired = await session.wake();
    expect(expired?.status).toBe("idle");
    const events = await session.readEvents();
    expect(ofType(events, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: signIn!.interactionId,
          outcome: "expired",
          reason: "Interaction timed out",
        }),
      }),
    );

    allowBobModel = true;
    const bobTurn = await session.send("Hi from Bob", { auth: BOB });
    expect(bobTurn.status).toBe("idle");
    expect(bobTurn.settledTurn?.output).toBe("Hello Bob!");
  });

  it("expires a sign-in interaction when a late OAuth callback arrives after signInMs before any expiry wake", async () => {
    let clock = Date.parse("2026-12-23T15:30:00.000Z");
    let completed = 0;
    let modelCalls = 0;
    const auth: AuthorizationDefinition = {
      principalType: "user",
      vercelConnect: { connector: "oauth/billing" },
      async getToken(): Promise<TokenResult> {
        throw new ConnectionAuthorizationRequiredError("billing");
      },
      async startAuthorization({ callbackUrl }) {
        return {
          challenge: {
            callbackUrl,
            displayName: "Billing",
            expiresAt: new Date(clock + 300_000).toISOString(),
            url: "https://idp.example/authorize",
          },
          state: { started: true },
        };
      },
      async completeAuthorization() {
        completed += 1;
        return { token: "late-token" };
      },
    };
    const billingModel = defineModel({
      auth,
      create() {
        return markMockModel(
          new MockLanguageModelV4({
            doStream: async () => {
              modelCalls += 1;
              return textStreamResult("Should not resume after signInMs expiry.");
            },
          }),
        );
      },
      id: "billing/late-callback",
    });
    const hostPorts: HostPorts = mergeCoreHost(withAuthPorts(), {
      provider: { modelErrors: eveModelErrorsPort },
    });
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: createInteractionTimeoutHarness({ signInMs: 30_000 }),
        model: "billing/late-callback",
        resolveModel: () => billingModel as never,
      },
      hostPorts,
      now: () => clock,
      sessionId: "expire-late-sign-in-callback",
      steps: [],
    });

    const parked = await session.send("Check billing", { auth: ALICE });
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(clock + 30_000);
    const [signIn] = await session.pending();
    expect(signIn?.request.kind).toBe("sign-in");

    clock += 45_000;
    const late = await session.completeAuthorization([
      {
        attemptId: signIn!.interactionId,
        callback: { method: "GET", params: { code: "late-code" } },
        connectionName: signIn!.request.signIn!.name,
      },
    ]);
    expect(late.status).toBe("idle");
    expect(completed).toBe(0);
    expect(modelCalls).toBe(0);
    expect(await session.pending()).toEqual([]);
    const events = await session.readEvents();
    expect(ofType(events, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: signIn!.interactionId,
          outcome: "expired",
          reason: "Interaction timed out",
        }),
      }),
    );
  });

  it("validates createInteractionTimeoutHarness options and applies per-kind overrides", () => {
    expect(() => createInteractionTimeoutHarness({ defaultMs: 0 })).toThrow(RangeError);
    expect(() => createInteractionTimeoutHarness({ approvalMs: -10 })).toThrow(RangeError);
    expect(() => createInteractionTimeoutHarness({ questionMs: Number.NaN })).toThrow(RangeError);
    expect(() => createInteractionTimeoutHarness({ signInMs: Number.POSITIVE_INFINITY })).toThrow(
      RangeError,
    );
    expect(() => createInteractionTimeoutHarness({ budgetMs: 0 })).toThrow(RangeError);
  });

  it("resolves detached question and relayed workflow ask initiators from the owning detached snapshot instead of foreground caller", async () => {
    const aliceJson = authContextToJson(ALICE);
    const turn: SessionView["turn"] = {
      ...EMPTY_TURN_STATE,
      batches: [
        {
          assistant: [],
          key: { sequence: 1, stepIndex: 0, turnId: "turn-bg" },
          owner: "call-detached-root",
          work: {
            "call-nested-child": {
              call: { input: {}, toolName: "ask_user" },
              phase: {
                kind: "running_driver",
                driver: { kind: "resumable", onSteer: "keep", state: {}, version: 1 },
              },
            },
          },
        },
      ],
      detached: [
        {
          callId: "call-detached-root",
          canBackground: true,
          detached: true,
          kind: "resumable",
          onSteer: "keep",
          startedAtMs: 1_000,
          state: { runId: "wrun-alice-detached" },
          task: {
            authSnapshot: { current: aliceJson, initiator: aliceJson },
            holdsTurn: false,
            status: "working",
            taskId: "task-alice-1",
            taskKind: "tool",
            toolName: "ask_user",
          },
          version: 1,
        },
        {
          callId: "call-detached-no-auth",
          canBackground: true,
          detached: true,
          kind: "resumable",
          onSteer: "keep",
          startedAtMs: 1_000,
          state: {},
          task: {
            holdsTurn: false,
            status: "working",
            taskId: "task-missing-auth",
            taskKind: "tool",
            toolName: "ask_user",
          },
          version: 1,
        },
      ],
    };

    expect(
      resolveInteractionOwnerAuth({
        interaction: { subject: { callId: "call-detached-root" } },
        turn,
      }),
    ).toEqual({ auth: ALICE, kind: "resolved" });

    expect(
      resolveInteractionOwnerAuth({
        interaction: { subject: { callId: "call-nested-child" } },
        turn,
      }),
    ).toEqual({ auth: ALICE, kind: "resolved" });

    expect(
      resolveInteractionOwnerAuth({
        interaction: { subject: { turnId: "turn-bg" } },
        routeRunId: "wrun-alice-detached",
        turn,
      }),
    ).toEqual({ auth: ALICE, kind: "resolved" });

    expect(
      resolveInteractionOwnerAuth({
        interaction: { subject: { callId: "call-detached-no-auth" } },
        turn,
      }),
    ).toEqual({ kind: "missing-detached-auth" });

    const steeredCtx = new ContextContainer();
    steeredCtx.set(AuthKey, BOB);
    steeredCtx.set(InitiatorAuthKey, ALICE);
    expect(initiatorAuthOf(steeredCtx)).toEqual(ALICE);

    const observed: { readonly initiator?: string; readonly responder: string }[] = [];
    const initiatorOnly = stackOf([
      {
        harness: defineHarness({
          interaction: {
            respond(ctx, below) {
              observed.push({ initiator: ctx.initiator?.id, responder: ctx.responder.id });
              if (ctx.initiator?.id !== ctx.responder.id) {
                return { reason: "Only the task initiator may answer", status: "rejected" };
              }
              return below();
            },
          },
        }),
        label: "initiator-only",
      },
    ]);

    const bobForegroundCtx = new ContextContainer();
    bobForegroundCtx.set(AuthKey, BOB);
    bobForegroundCtx.set(InitiatorAuthKey, BOB);

    const view = emptySessionView();
    const openQuestion = {
      interactionId: "int-alice-q",
      introducedAt: 1,
      request: { kind: "question" as const, prompt: "Which env?" },
      startedAt: "2026-12-23T00:00:00.000Z",
      status: "open" as const,
      subject: { callId: "call-nested-child" },
    };
    const openMissingAuthQuestion = {
      interactionId: "int-no-auth-q",
      introducedAt: 2,
      request: { kind: "question" as const, prompt: "Orphan?" },
      startedAt: "2026-12-23T00:00:00.000Z",
      status: "open" as const,
      subject: { callId: "call-detached-no-auth" },
    };
    const projectionView = {
      ...view,
      interactions: {
        [openQuestion.interactionId]: openQuestion,
        [openMissingAuthQuestion.interactionId]: openMissingAuthQuestion,
      },
    };
    const applied: {
      readonly events?: readonly { readonly data?: unknown; readonly type: string }[];
    }[] = [];
    const builtView = sessionView(
      { counters: { changes: 0, runs: 0 }, view: projectionView },
      writeTurnState({ state: {} }, turn).state,
    );
    const store = {
      apply: async (t: {
        readonly events?: readonly { readonly data?: unknown; readonly type: string }[];
      }) => {
        applied.push(t);
      },
      session: () => ({ history: [], outputSchema: undefined, sessionId: "ses-detached-auth" }),
      view: () => builtView,
    };
    const runtime = {
      config: { harness: initiatorOnly },
      consumeDeferCallerSteeredClear: () => false,
      ctx: bobForegroundCtx,
      finalReplyOnly: false,
      now: () => 2_000,
    };

    await admitHumanInput(
      runtime as never,
      store as never,
      {
        answers: [
          {
            deliveryId: "del-bob-1",
            interactionId: "int-alice-q",
            responseId: "resp-bob",
            responder: BOB,
            text: "prod",
          },
          {
            deliveryId: "del-bob-2",
            interactionId: "int-no-auth-q",
            responseId: "resp-no-auth",
            responder: BOB,
            text: "prod",
          },
        ],
        auth: BOB,
        message: "",
      },
      { takeQueued: false },
    );
    const bobEvents = applied.flatMap((t) => t.events ?? []);
    expect(bobEvents.filter((e) => e.type === "response.admitted")).toEqual([]);
    expect(bobEvents.filter((e) => e.type === "response.settled")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: "Only the task initiator may answer",
          responseId: "resp-bob",
        }),
      }),
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: MISSING_DETACHED_OWNER_AUTH_REASON,
          responseId: "resp-no-auth",
        }),
      }),
    ]);
    expect(observed).toEqual([{ initiator: "alice", responder: "bob" }]);

    applied.length = 0;
    await admitHumanInput(
      runtime as never,
      store as never,
      {
        answers: [
          {
            deliveryId: "del-alice-1",
            interactionId: "int-alice-q",
            responseId: "resp-alice",
            responder: ALICE,
            text: "prod",
          },
        ],
        auth: ALICE,
        message: "",
      },
      { takeQueued: false },
    );
    const aliceEvents = applied.flatMap((t) => t.events ?? []);
    expect(aliceEvents.filter((e) => e.type === "response.settled")).toEqual([]);
    expect(aliceEvents.filter((e) => e.type === "response.admitted")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          responseId: "resp-alice",
        }),
      }),
    ]);
  });
});
