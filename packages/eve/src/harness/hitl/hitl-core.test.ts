import {
  REQUESTER_ONLY_QUESTION_FEEDBACK,
  UNAUTHENTICATED_QUESTION_FEEDBACK,
} from "#approval/requester-only.js";
import { DEFAULT_ASK_QUESTION } from "#tools/core-default-tools.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import type { Approval } from "#approval/definition.js";
import type { CoreAgentInput } from "#embed/core-agent.js";
import { defineHarness } from "#shared/harness-definition.js";
import { coreTestSession, testUser } from "#testing/core-session.js";
import type { ScriptedModelStep } from "#testing/scripted-model.js";
import { always, once } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const DYNAMIC_GUARDED_TOKEN = "dynamic-guarded-echo-ok-L8R6";
const SLOW_ECHO_TOKEN = "guarded-slow-echo-ok-V7K2";

const fixtureUser = (principalId: string) =>
  testUser(principalId, {
    attributes: { fixture: "authorized-response" },
    authenticator: "e2e-fixture",
    issuer: "e2e",
    subject: principalId,
  });

const markerGateTool = (approval: Approval, ran: string[], prefix = "") =>
  defineTool({
    approval,
    description: "Approval-gated tool.",
    execute: async ({ marker }) => {
      ran.push(`${prefix}${marker}`);
      return { executed: true, marker };
    },
    inputSchema: z.object({ marker: z.string() }),
  });

const openSession = (
  sessionId: string,
  steps: ScriptedModelStep[],
  extra: Partial<CoreAgentInput> = {},
) =>
  coreTestSession({
    agent: { defaultTools: false, ...extra },
    sessionId,
    steps,
  });

describe("core HITL approvals, responder authorization, and ask_question", () => {
  it("runs an authorized-response tool after an authorized responder approves", async () => {
    const approver = fixtureUser("e2e-approval-responder");
    const ran: string[] = [];
    const session = openSession(
      "hitl-authorized-response",
      [
        { toolCall: { id: "auth-1", input: { marker: "auth-ok" }, name: "authorized_gate" } },
        "Authorized gate done.",
      ],
      {
        tools: {
          authorized_gate: markerGateTool(
            {
              request: always(),
              response: ({ response }) =>
                response.decision === "approve" &&
                response.principal.principalId === "e2e-approval-responder"
                  ? { status: "allowed" }
                  : { reason: "Unexpected eval responder.", status: "rejected" },
            },
            ran,
          ),
        },
      },
    );

    expect((await session.send("Call authorized_gate.", { auth: approver })).status).toBe("parked");
    const [req] = await session.pending();
    const approved = await session.answer(
      req!.interactionId,
      { optionId: "approve" },
      { auth: approver },
    );
    expect(approved.status).toBe("idle");
    expect(approved.settledTurn?.output).toBe("Authorized gate done.");
    expect(ran).toEqual(["auth-ok"]);
  });

  it("leaves approval open after a rejected responder, then settles via authorized responder and text approve", async () => {
    const [alice, bob, approver] = [
      fixtureUser("alice"),
      fixtureUser("bob"),
      fixtureUser("e2e-approval-responder"),
    ];
    const ran: string[] = [];
    const session = openSession(
      "hitl-rejected-and-text-approve",
      [
        { toolCall: { id: "resp-1", input: { marker: "responder-ok" }, name: "responder_gate" } },
        "Responder gate done.",
        { toolCall: { id: "plain-1", input: { marker: "always-gate" }, name: "gate" } },
        "Plain gate done.",
      ],
      {
        tools: {
          gate: markerGateTool(always(), ran, "gate:"),
          responder_gate: markerGateTool(
            {
              request: always(),
              response: ({ response }) =>
                response.principal.principalId === "e2e-approval-responder"
                  ? { status: "allowed" }
                  : { reason: "This responder is not authorized.", status: "rejected" },
            },
            ran,
            "responder:",
          ),
        },
      },
    );

    await session.send("Call responder_gate.", { auth: alice });
    const [req] = await session.pending();
    expect(
      (await session.answer(req!.interactionId, { optionId: "approve" }, { auth: bob })).status,
    ).toBe("parked");
    expect(ran).toEqual([]);
    expect(
      (await session.readEvents()).some(
        (event) => event.type === "response.settled" && event.data.outcome === "refused",
      ),
    ).toBe(true);

    expect(
      (await session.answer(req!.interactionId, { optionId: "approve" }, { auth: approver }))
        .status,
    ).toBe("idle");
    expect(ran).toEqual(["responder:responder-ok"]);

    expect((await session.send("Call gate.", { auth: alice })).status).toBe("parked");
    expect((await session.send("approve", { auth: alice })).status).toBe("idle");
    expect(ran).toEqual(["responder:responder-ok", "gate:always-gate"]);
  });

  it("supports always() approve, button deny rejection, and unrelated follow-up steering", async () => {
    const makeGate = (id: string) => {
      const ran: string[] = [];
      const session = openSession(
        id,
        [
          { toolCall: { id: "g-1", input: { marker: "always-gate" }, name: "gate" } },
          ({ prompt }) => `Reply: ${JSON.stringify(prompt.at(-1))}`,
        ],
        { tools: { gate: markerGateTool(always(), ran) } },
      );
      return { ran, session };
    };

    const s1 = makeGate("hitl-always-ok");
    await s1.session.send("Call gate.");
    const [r1] = await s1.session.pending();
    expect((await s1.session.answer(r1!.interactionId, { optionId: "approve" })).status).toBe(
      "idle",
    );
    expect(s1.ran).toEqual(["always-gate"]);

    const s2 = makeGate("hitl-always-deny");
    await s2.session.send("Call gate.");
    const [r2] = await s2.session.pending();
    expect((await s2.session.answer(r2!.interactionId, { optionId: "deny" })).status).toBe("idle");
    expect(s2.ran).toEqual([]);
    expect(
      (await s2.session.readEvents()).some(
        (event) =>
          event.type === "call.settled" &&
          event.data.callId === "g-1" &&
          event.data.outcome === "rejected",
      ),
    ).toBe(true);

    const s3 = makeGate("hitl-always-steer");
    await s3.session.send("Call gate.");
    const steered = await s3.session.send("Skip that, just say hi.");
    expect(steered.status).toBe("idle");
    expect(s3.ran).toEqual([]);
    expect(String(steered.settledTurn?.output)).toContain("Skip that, just say hi.");
  });

  it("remembers a slow once() approval so the second call runs without re-gating", async () => {
    const outputs: unknown[] = [];
    const session = openSession(
      "hitl-once-replay",
      [
        { toolCall: { id: "slow-1", input: { note: "one" }, name: "guarded_slow_echo" } },
        "First done.",
        { toolCall: { id: "slow-2", input: { note: "two" }, name: "guarded_slow_echo" } },
        "Second done.",
      ],
      {
        tools: {
          guarded_slow_echo: defineTool({
            approval: once(),
            description: "Slow once-gated echo tool.",
            execute: async ({ note }) => {
              await new Promise((resolve) => setTimeout(resolve, 10));
              const value = { echoed: note ?? null, token: SLOW_ECHO_TOKEN };
              outputs.push(value);
              return value;
            },
            inputSchema: z.object({ note: z.string().optional() }),
          }),
        },
      },
    );

    await session.send("Run one.");
    const [req] = await session.pending();
    expect((await session.answer(req!.interactionId, { optionId: "approve" })).status).toBe("idle");
    expect(outputs).toEqual([{ echoed: "one", token: SLOW_ECHO_TOKEN }]);

    const before = (await session.readEvents()).length;
    expect((await session.send("Run two.")).status).toBe("idle");
    expect(outputs).toEqual([
      { echoed: "one", token: SLOW_ECHO_TOKEN },
      { echoed: "two", token: SLOW_ECHO_TOKEN },
    ]);
    expect(
      (await session.readEvents()).slice(before).some((e) => e.type === "interaction.opened"),
    ).toBe(false);
  });

  it("preserves harness-provided dynamic tool approval across follow-up turns and re-gates later calls", async () => {
    const outputs: unknown[] = [];
    const session = openSession(
      "hitl-dynamic-guarded",
      [
        { toolCall: { id: "dyn-1", input: { note: "alpha" }, name: "dynamic_guarded_echo" } },
        "Alpha done.",
        "Follow-up check.",
        { toolCall: { id: "dyn-2", input: { note: "beta" }, name: "dynamic_guarded_echo" } },
        "Beta done.",
      ],
      {
        harness: defineHarness({
          tools: {
            dynamic_guarded_echo: defineTool({
              approval: () => "user-approval",
              description: "Dynamic guarded echo.",
              execute: async ({ note }) => {
                const value = { echoed: note ?? null, token: DYNAMIC_GUARDED_TOKEN };
                outputs.push(value);
                return value;
              },
              inputSchema: z.object({ note: z.string().optional() }),
            }),
          },
        }),
      },
    );

    await session.send("Run alpha.");
    const [req1] = await session.pending();
    expect((await session.answer(req1!.interactionId, { optionId: "approve" })).status).toBe(
      "idle",
    );

    const followUp = await session.send("Follow-up check.");
    expect(followUp.settledTurn?.output).toBe("Follow-up check.");

    await session.send("Run beta.");
    const [req2] = await session.pending();
    expect((await session.answer(req2!.interactionId, { optionId: "approve" })).status).toBe(
      "idle",
    );
    expect(outputs).toEqual([
      { echoed: "alpha", token: DYNAMIC_GUARDED_TOKEN },
      { echoed: "beta", token: DYNAMIC_GUARDED_TOKEN },
    ]);
  });

  it("parks on built-in ask_question, accepts option selection, and resumes with the chosen label", async () => {
    const session = openSession(
      "hitl-ask-question",
      [
        {
          toolCall: {
            id: "ask-1",
            input: {
              options: [
                { description: "Ship to staging.", label: "Staging" },
                { description: "Ship to production.", label: "Production" },
              ],
              question: "Which environment?",
            },
            name: "ask_question",
          },
        },
        ({ prompt }) => {
          const toolResult = prompt
            .flatMap((msg) => (msg.role === "tool" ? msg.content : []))
            .find((part) => part.type === "tool-result" && part.toolCallId === "ask-1");
          const answer =
            toolResult?.type === "tool-result" &&
            toolResult.output.type === "json" &&
            typeof toolResult.output.value === "object" &&
            toolResult.output.value !== null &&
            "answer" in toolResult.output.value &&
            typeof toolResult.output.value.answer === "string"
              ? toolResult.output.value.answer
              : undefined;
          return answer !== undefined ? `Chosen: ${answer}` : "Missing label";
        },
      ],
      { tools: { ask_question: DEFAULT_ASK_QUESTION } },
    );

    expect((await session.send("Ask which environment.")).status).toBe("parked");
    const [req] = await session.pending();
    const staging = req?.request.options?.find((option) => option.label === "Staging");
    expect(staging).toBeDefined();

    const answered = await session.answer(req!.interactionId, { optionId: staging!.id });
    expect(answered.status).toBe("idle");
    expect(answered.settledTurn?.output).toBe("Chosen: Staging");
  });

  it("uses optional option ids for built-in ask_question options and returned answers", async () => {
    const session = openSession(
      "hitl-ask-question-option-id",
      [
        {
          toolCall: {
            id: "ask-2",
            input: {
              options: [
                { description: "Ship to staging.", id: "env_staging", label: "Staging" },
                { description: "Ship to production.", id: "env_prod", label: "Production" },
              ],
              question: "Which environment?",
            },
            name: "ask_question",
          },
        },
        ({ prompt }) => {
          const toolResult = prompt
            .flatMap((msg) => (msg.role === "tool" ? msg.content : []))
            .find((part) => part.type === "tool-result" && part.toolCallId === "ask-2");
          const answer =
            toolResult?.type === "tool-result" &&
            toolResult.output.type === "json" &&
            typeof toolResult.output.value === "object" &&
            toolResult.output.value !== null &&
            "answer" in toolResult.output.value &&
            typeof toolResult.output.value.answer === "string"
              ? toolResult.output.value.answer
              : undefined;
          return answer !== undefined ? `Chosen: ${answer}` : "Missing id";
        },
      ],
      { tools: { ask_question: DEFAULT_ASK_QUESTION } },
    );

    expect((await session.send("Ask which environment.")).status).toBe("parked");
    const [req] = await session.pending();
    const staging = req?.request.options?.find((option) => option.label === "Staging");
    expect(staging?.id).toBe("env_staging");

    const answered = await session.answer(req!.interactionId, { optionId: "env_staging" });
    expect(answered.status).toBe("idle");
    expect(answered.settledTurn?.output).toBe("Chosen: env_staging");
  });

  it("enforces requester-only responders on ask_question in shared sessions", async () => {
    const [alice, bob] = [fixtureUser("alice"), fixtureUser("bob")];
    const session = openSession(
      "hitl-ask-question-requester-only",
      [
        {
          toolCall: {
            id: "ask-shared-1",
            input: {
              options: [
                { description: "Ship to staging.", label: "Staging" },
                { description: "Ship to production.", label: "Production" },
              ],
              question: "Which environment?",
            },
            name: "ask_question",
          },
        },
        ({ prompt }) => {
          const toolResult = prompt
            .flatMap((msg) => (msg.role === "tool" ? msg.content : []))
            .find((part) => part.type === "tool-result" && part.toolCallId === "ask-shared-1");
          const answer =
            toolResult?.type === "tool-result" &&
            toolResult.output.type === "json" &&
            typeof toolResult.output.value === "object" &&
            toolResult.output.value !== null &&
            "answer" in toolResult.output.value &&
            typeof toolResult.output.value.answer === "string"
              ? toolResult.output.value.answer
              : undefined;
          return answer !== undefined ? `Chosen: ${answer}` : "Missing label";
        },
      ],
      { tools: { ask_question: DEFAULT_ASK_QUESTION } },
    );

    expect((await session.send("Ask which environment.", { auth: alice })).status).toBe("parked");
    const [req] = await session.pending();
    expect(req?.request.kind).toBe("question");

    const refusedBob = await session.answer(
      req!.interactionId,
      { optionId: "Production" },
      { auth: bob },
    );
    expect(refusedBob.status).toBe("parked");
    expect((await session.pending()).map((row) => row.interactionId)).toEqual([req!.interactionId]);

    const refusedAnon = await session.answer(
      req!.interactionId,
      { optionId: "Production" },
      { auth: null },
    );
    expect(refusedAnon.status).toBe("parked");

    const events = await session.readEvents();
    expect(
      events.some(
        (event) =>
          event.type === "response.settled" &&
          event.data.outcome === "refused" &&
          event.data.reason === REQUESTER_ONLY_QUESTION_FEEDBACK,
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "response.settled" &&
          event.data.outcome === "refused" &&
          event.data.reason === UNAUTHENTICATED_QUESTION_FEEDBACK,
      ),
    ).toBe(true);

    const answered = await session.answer(
      req!.interactionId,
      { optionId: "Staging" },
      { auth: alice },
    );
    expect(answered.status).toBe("idle");
    expect(answered.settledTurn?.output).toBe("Chosen: Staging");
  });
});
