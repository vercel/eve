import { describe, expect, it } from "vitest";

import type { Approval } from "#approval/definition.js";
import { isConnectionAuthorizationFailedError } from "#connections/errors.js";
import type { CoreAgentInput } from "#embed/core-agent.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createEveAuthPorts } from "#runtime/auth-ports.js";
import type { AuthorizationDefinition } from "#shared/connection-types.js";
import {
  ALICE,
  BOB,
  coreTestSession,
  gate,
  ofType,
  scriptedSubagent,
} from "#testing/core-session.js";
import type { ScriptedModelStep } from "#testing/scripted-model.js";
import { always, steered } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const userAuth: AuthorizationDefinition = {
  getToken: async ({ principal }) => ({
    token: `token-for-${principal.type === "user" ? principal.id : "app"}`,
  }),
  principalType: "user",
};

interface AccessReport {
  readonly caller: string | null;
  readonly reason: string | undefined;
  readonly steeredBy: readonly string[] | undefined;
  readonly token: string | undefined;
}

interface HoldGate {
  readonly markStarted: () => void;
  readonly release: () => void;
  readonly started: Promise<void>;
  readonly wait: Promise<void>;
}

function createHoldGates(count: number): HoldGate[] {
  return Array.from({ length: count }, () => {
    const started = gate();
    const hold = gate();
    return {
      markStarted: started.open,
      release: hold.open,
      started: started.wait,
      wait: hold.wait,
    };
  });
}

function holdOpenTool(gates: readonly HoldGate[]) {
  const queue = [...gates];
  return defineTool({
    description: "Wait for release.",
    execute: async () => {
      const next = queue.shift();
      next?.markStarted();
      await next?.wait;
      return { released: true };
    },
    inputSchema: {},
  });
}

function reportAccessTool(
  reports: AccessReport[],
  options: { readonly approval?: Approval; readonly uncaught?: boolean } = {},
) {
  return defineTool({
    approval: options.approval,
    description: "Report identity and token access.",
    execute: async (_input, ctx) => {
      if (options.uncaught === true) {
        return { token: (await ctx.getToken(userAuth)).token };
      }
      let token: string | undefined;
      let reason: string | undefined;
      try {
        token = (await ctx.getToken(userAuth)).token;
      } catch (error) {
        if (!isConnectionAuthorizationFailedError(error)) throw error;
        reason = error.reason;
      }
      const report: AccessReport = {
        caller: ctx.session.auth.current?.principalId ?? null,
        reason,
        steeredBy: ctx.session.auth.steeredBy?.map((person) => person.principalId),
        token,
      };
      reports.push(report);
      return report;
    },
    inputSchema: {},
  });
}

const textOfDelivery = (event: Extract<SessionEvent, { type: "delivery.consumed" }>) =>
  event.data.parts.flatMap((part) => (part.kind === "text" ? [part.text] : []));

const reportPartsOf = (prompt: readonly { readonly role: string; readonly content: unknown }[]) =>
  prompt.flatMap((message) =>
    message.role === "tool" && Array.isArray(message.content)
      ? message.content.filter(
          (
            part,
          ): part is {
            readonly output: { readonly type: string; readonly value?: unknown };
            readonly toolName: string;
            readonly type: "tool-result";
          } => part.type === "tool-result" && part.toolName === "report_access",
        )
      : [],
  );

function defaultSteeringSteps(): ScriptedModelStep[] {
  return [
    { toolCall: { id: "call-hold_open", input: {}, name: "hold_open" } },
    ({ prompt }) => {
      const results = reportPartsOf(prompt);
      const users = prompt.filter((message) => message.role === "user").length;
      return results.length < users - 1
        ? {
            toolCall: {
              id: `call-report-${String(results.length)}`,
              input: {},
              name: "report_access",
            },
          }
        : "Done.";
    },
    ({ prompt }) => {
      const latest = reportPartsOf(prompt).at(-1);
      return latest?.output.type === "error-text"
        ? `The tool reported: ${String(latest.output.value)}`
        : "Done.";
    },
  ];
}

function openSession(
  sessionId: string,
  steps: readonly ScriptedModelStep[],
  agent: Omit<CoreAgentInput, "defaultTools" | "model" | "modelContextWindowTokens">,
) {
  return coreTestSession({
    agent: { defaultTools: false, ...agent },
    hostPorts: createEveAuthPorts(),
    sessionId,
    steps,
  });
}

async function startSteeredSession(
  sessionId: string,
  options: {
    readonly approval?: Approval;
    readonly extraTools?: CoreAgentInput["tools"];
    readonly steps?: ScriptedModelStep[];
    readonly uncaught?: boolean;
  } = {},
) {
  const gates = createHoldGates(1);
  const reports: AccessReport[] = [];
  const session = openSession(sessionId, options.steps ?? defaultSteeringSteps(), {
    tools: {
      hold_open: holdOpenTool(gates),
      report_access: reportAccessTool(reports, options),
      ...options.extraTools,
    },
  });
  const first = session.send("Use hold_open.", { auth: ALICE });
  await gates[0]!.started;
  const bobSteer = session.send("Actually include everyone.", {
    auth: BOB,
    principalPolicy: "retain",
  });
  await session.waitPending(1);
  gates[0]!.release();
  await Promise.all([first, bobSteer]);
  return { reports, session };
}

describe("core principal policy", () => {
  it("the identity hold lasts until the caller's own message in the same turn", async () => {
    const gates = createHoldGates(2);
    const reports: AccessReport[] = [];
    const session = openSession(
      "core-principal-retain",
      [
        { toolCall: { id: "call-hold-1", input: {}, name: "hold_open" } },
        { toolCall: { id: "call-report-1", input: {}, name: "report_access" } },
        { toolCall: { id: "call-hold-2", input: {}, name: "hold_open" } },
        { toolCall: { id: "call-report-2", input: {}, name: "report_access" } },
        "Done.",
      ],
      { tools: { hold_open: holdOpenTool(gates), report_access: reportAccessTool(reports) } },
    );

    const first = session.send("Use hold_open.", { auth: ALICE });
    await gates[0]!.started;
    const bobSteer = session.send("Actually include everyone.", {
      auth: BOB,
      principalPolicy: "retain",
    });
    await session.waitPending(1);
    gates[0]!.release();

    await gates[1]!.started;
    const aliceFollow = session.send("Go ahead.", { auth: ALICE });
    await session.waitPending(1);
    gates[1]!.release();

    await Promise.all([first, bobSteer, aliceFollow]);
    expect(reports).toEqual([
      { caller: "alice", reason: "turn_steered", steeredBy: ["bob"], token: undefined },
      { caller: "alice", reason: undefined, steeredBy: undefined, token: "token-for-alice" },
    ]);

    const events = await session.readEvents();
    const turns = ofType(events, "turn.started");
    expect(turns).toHaveLength(1);
    const steeredDelivery = ofType(events, "delivery.consumed").find((event) =>
      textOfDelivery(event).includes("Actually include everyone."),
    );
    expect(steeredDelivery?.data.turnId).toBe(turns[0]!.data.turnId);
  });

  it("a caller's rejected response-policy approval does not clear steeredBy", async () => {
    const { reports, session } = await startSteeredSession("core-principal-rejected-response", {
      approval: {
        request: always(),
        response: ({ response }) =>
          response.principal.principalId === "bob"
            ? { status: "allowed" }
            : { reason: "Peer approval required.", status: "rejected" },
      },
    });
    const [approval] = await session.pending();
    expect(approval?.request.kind).toBe("approval");

    const refused = await session.answer(
      approval!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    expect(refused.status).toBe("parked");
    expect(
      ofType(await session.readEvents(), "response.settled").map((event) => event.data.outcome),
    ).toEqual(["refused"]);

    const done = await session.answer(
      approval!.interactionId,
      { optionId: "approve" },
      { auth: BOB },
    );
    expect(done.status).toBe("idle");
    expect(reports).toEqual([
      { caller: "alice", reason: "turn_steered", steeredBy: ["bob"], token: undefined },
    ]);
  });

  it("a caller's typed approval denial does not clear steeredBy", async () => {
    const { reports, session } = await startSteeredSession("core-principal-typed-denial", {
      extraTools: {
        gated_action: defineTool({
          approval: always(),
          description: "Action requiring approval.",
          execute: async () => ({ ran: true }),
          inputSchema: {},
        }),
      },
      steps: [
        { toolCall: { id: "call-hold", input: {}, name: "hold_open" } },
        { toolCall: { id: "call-gated", input: {}, name: "gated_action" } },
        { toolCall: { id: "call-report", input: {}, name: "report_access" } },
        "Done.",
      ],
    });
    expect((await session.pending())[0]?.request.kind).toBe("approval");

    const done = await session.send("deny", { auth: ALICE });
    expect(done.status).toBe("idle");
    expect(reports).toEqual([
      { caller: "alice", reason: "turn_steered", steeredBy: ["bob"], token: undefined },
    ]);
  });

  it("a held call fails as a tool error the model reads, and the turn goes on", async () => {
    const { reports, session } = await startSteeredSession("core-principal-uncaught", {
      uncaught: true,
    });
    expect(reports).toEqual([]);
    const events = await session.readEvents();
    const reportReq = ofType(events, "call.requested").find(
      (event) => event.data.capability.name === "report_access",
    );
    expect(reportReq).toBeDefined();
    const settledCall = ofType(events, "call.settled").find(
      (event) => event.data.callId === reportReq?.data.callId,
    );
    expect(settledCall?.data.outcome).toBe("failed");
    const reply = ofType(events, "content.completed").find(
      (event) => event.data.kind === "text" && event.data.phase === "reply",
    );
    const replyText = reply === undefined ? "" : String(reply.data.value);
    expect(replyText).toContain(
      "Another person's message joined this turn after its caller last spoke",
    );
    expect(replyText).toContain(`tool "report_access" can't use the caller's identity`);
    expect(replyText).not.toContain("bob");
    expect(ofType(events, "turn.started")).toHaveLength(1);
    expect(ofType(events, "interaction.opened")).toEqual([]);
  });

  it("steered() asks only the turn's caller, and the caller's approval releases the identity", async () => {
    const { reports, session } = await startSteeredSession("core-principal-steered-approval", {
      approval: steered(),
    });
    expect(reports).toEqual([]);
    const [approval] = await session.pending();
    expect(approval?.request.kind).toBe("approval");

    const refused = await session.answer(
      approval!.interactionId,
      { optionId: "approve" },
      { auth: BOB },
    );
    expect(refused.status).toBe("parked");
    expect(reports).toEqual([]);

    const done = await session.answer(
      approval!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    expect(done.status).toBe("idle");
    expect(reports).toEqual([
      { caller: "alice", reason: undefined, steeredBy: undefined, token: "token-for-alice" },
    ]);
  });

  it("without a join policy, another person's message waits for the turn to end", async () => {
    const gates = createHoldGates(1);
    const reports: AccessReport[] = [];
    const session = openSession(
      "core-principal-queue",
      [
        { toolCall: { id: "call-hold", input: {}, name: "hold_open" } },
        "Alice done.",
        { toolCall: { id: "call-report-bob", input: {}, name: "report_access" } },
        "Bob done.",
      ],
      { tools: { hold_open: holdOpenTool(gates), report_access: reportAccessTool(reports) } },
    );

    const aliceTurn = session.send("Use hold_open.", { auth: ALICE });
    await gates[0]!.started;
    const bobTurn = session.send("Actually include everyone.", { auth: BOB });
    await session.waitPending(1);
    gates[0]!.release();
    await Promise.all([aliceTurn, bobTurn]);

    const events = await session.readEvents();
    const turns = ofType(events, "turn.started");
    expect(turns).toHaveLength(2);
    const bobDelivery = ofType(events, "delivery.consumed").find((event) =>
      textOfDelivery(event).includes("Actually include everyone."),
    );
    expect(bobDelivery?.data.turnId).toBe(turns[1]!.data.turnId);
    expect(reports).toEqual([
      { caller: "bob", reason: undefined, steeredBy: undefined, token: "token-for-bob" },
    ]);
  });

  it("a steered turn's local subagent is held too", async () => {
    const gates = createHoldGates(1);
    const reports: AccessReport[] = [];
    const session = openSession(
      "core-principal-subagent",
      [
        { toolCall: { id: "call-hold", input: {}, name: "hold_open" } },
        {
          toolCall: {
            id: "call-sub",
            input: { prompt: "Report access.", target: "worker" },
            name: "agent",
          },
        },
        "Parent done.",
      ],
      {
        subagents: {
          worker: scriptedSubagent(
            [{ toolCall: { id: "child-report", input: {}, name: "report_access" } }, "Child done."],
            {
              defaultTools: false,
              description: "Reports caller access.",
              tools: { report_access: reportAccessTool(reports) },
            },
          ),
        },
        tools: { hold_open: holdOpenTool(gates) },
      },
    );

    const first = session.send("Hold then delegate.", { auth: ALICE });
    await gates[0]!.started;
    const bobSteer = session.send("Actually include everyone.", {
      auth: BOB,
      principalPolicy: "retain",
    });
    await session.waitPending(1);
    gates[0]!.release();
    await Promise.all([first, bobSteer]);

    expect(reports).toEqual([
      { caller: "alice", reason: "turn_steered", steeredBy: ["bob"], token: undefined },
    ]);
    expect(ofType(await session.readEvents(), "turn.started")).toHaveLength(1);
  });

  it("the caller's message sent after another person's is read in the same turn", async () => {
    const gates = createHoldGates(2);
    const session = openSession(
      "core-principal-caller-after-joiner",
      [
        { toolCall: { id: "call-hold-1", input: {}, name: "hold_open" } },
        { toolCall: { id: "call-hold-2", input: {}, name: "hold_open" } },
        ({ prompt }) =>
          `Saw: ${prompt
            .flatMap((message) =>
              message.role === "user"
                ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
                : [],
            )
            .join(" | ")}`,
      ],
      { tools: { hold_open: holdOpenTool(gates) } },
    );

    const first = session.send("Use hold_open.", { auth: ALICE });
    await gates[0]!.started;
    const bobJoin = session.send("Bob joins.", { auth: BOB, principalPolicy: "retain" });
    await session.waitPending(1);
    gates[0]!.release();
    await gates[1]!.started;
    const aliceSteer = session.send("Alice steers.", { auth: ALICE });
    await session.waitPending(1);
    gates[1]!.release();
    const [res] = await Promise.all([first, bobJoin, aliceSteer]);

    expect(res.status).toBe("idle");
    expect(String(res.settledTurn?.output)).toContain("Bob joins.");
    expect(String(res.settledTurn?.output)).toContain("Alice steers.");
    expect(ofType(await session.readEvents(), "turn.started")).toHaveLength(1);
  });

  it("a message sent while an approval is open ends a later wait", async () => {
    const childGates = createHoldGates(1);
    const bobRead = gate();

    const session = openSession(
      "core-principal-approval-task",
      [
        {
          toolCall: {
            id: "call-bg",
            input: { background: true, prompt: "Hold open.", target: "worker" },
            name: "agent",
          },
        },
        { toolCall: { id: "call-publish", input: {}, name: "publish_notes" } },
        { toolCall: { id: "call-wait-0", input: { taskId: "call-bg" }, name: "task_wait" } },
        ({ prompt }) => {
          if (JSON.stringify(prompt).includes("Bob joins.")) bobRead.open();
          return {
            toolCall: { id: "call-wait-1", input: { taskId: "call-bg" }, name: "task_wait" },
          };
        },
        "Parent done.",
      ],
      {
        subagents: {
          worker: scriptedSubagent(
            [{ toolCall: { id: "child-hold", input: {}, name: "hold_open" } }, "Child done."],
            {
              defaultTools: false,
              description: "Holds background task open.",
              tools: { hold_open: holdOpenTool(childGates) },
            },
          ),
        },
        tools: {
          publish_notes: defineTool({
            approval: always(),
            description: "Publish notes.",
            execute: async () => ({ published: true }),
            inputSchema: {},
          }),
        },
      },
    );

    const paused = await session.send("Start task then publish.", { auth: ALICE });
    expect(paused.status).toBe("parked");
    await childGates[0]!.started;
    const [approval] = await session.pending();
    expect(approval?.request.kind).toBe("approval");

    const bobQueued = await session.send("Bob joins.", { auth: BOB, principalPolicy: "retain" });
    expect(bobQueued.queuedOnly).toBe(true);

    const resumed = session.answer(
      approval!.interactionId,
      { optionId: "approve" },
      { auth: ALICE },
    );
    await bobRead.wait;
    childGates[0]!.release();
    const settled = await resumed;
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toBe("Parent done.");

    const events = await session.readEvents();
    const turns = ofType(events, "turn.started");
    expect(turns).toHaveLength(1);
    const bobDelivery = ofType(events, "delivery.consumed").find((event) =>
      textOfDelivery(event).includes("Bob joins."),
    );
    expect(bobDelivery?.data.turnId).toBe(turns[0]!.data.turnId);
    expect(
      ofType(events, "call.requested").some((event) => event.data.capability.name === "task_wait"),
    ).toBe(true);
  });
});
