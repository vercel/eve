// @linux-only: step retry semantics; in-process
import { expect, it, onTestFinished, vi } from "vitest";
import {
  finalizeInstrumentationProviders,
  registerInstrumentationProvider,
} from "#instrumentation/providers.js";
import {
  textStreamResult,
  toolCallStreamResult,
  toolCallsStreamResult,
} from "#testing/scripted-model.js";
import { withInterruptedSession } from "#testing/interrupted-session.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import { waiting } from "#protocol/session-projection/ui-selectors.js";
import { defineInstrumentation } from "#public/instrumentation/index.js";
import type { ToolContext } from "#tools/definition.js";

vi.setConfig({ testTimeout: 30_000 });

const ofType = <T extends SessionStreamEvent["type"]>(
  events: readonly SessionStreamEvent[],
  type: T,
) =>
  events.filter((event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type);

const respondToConversation = (prompt: string, call: number) =>
  prompt.includes("Thanks!")
    ? textStreamResult("You're welcome.")
    : !prompt.includes("plan:billing")
      ? toolCallStreamResult({
          input: JSON.stringify({ service: "billing" }),
          toolCallId: `deploy-${call}`,
          toolName: "deploy",
        })
      : !prompt.includes('"toolName":"lookup"') && !prompt.includes("- lookup")
        ? toolCallStreamResult({ input: "{}", toolCallId: `lookup-${call}`, toolName: "lookup" })
        : textStreamResult("Billing is deployed, and Alice's record is ready.");

function transcript(events: readonly SessionStreamEvent[]) {
  const texts = new Map(
    ofType(events, "content.completed").map(({ data }) => [data.partId, data.value]),
  );
  return ofType(events, "turn.settled").map(({ data }) => ({
    outcome: data.outcome,
    reply: (data.reply ?? []).map((partId) => texts.get(partId)),
  }));
}

async function converse(lost: number | undefined) {
  let completions = 0;
  const { prompts, ran } = await withInterruptedSession(
    `replay-sweep-${lost ?? "none"}`,
    {
      loseTurnStep: (completion) => {
        completions = completion;
        return completion === lost;
      },
      respond: respondToConversation,
      tools: [{ name: "deploy", workflow: true }, { name: "lookup" }],
    },
    async (session) => {
      const settled = async (label: string) => {
        while (ofType(await session.next(label), "turn.settled").length === 0);
      };
      await settled("first turn");
      await session.send("Thanks!");
      await settled("second turn");
      expect(transcript(session.events())).toEqual([
        { outcome: "completed", reply: ["Billing is deployed, and Alice's record is ready."] },
        { outcome: "completed", reply: ["You're welcome."] },
      ]);
      const deploys = new Set(
        ofType(session.events(), "call.requested")
          .filter(({ data }) => data.capability.name === "deploy")
          .map(({ data }) => data.callId),
      );
      expect(
        ofType(session.events(), "call.settled").filter(
          ({ data }) => deploys.has(data.callId) && data.outcome === "completed",
        ),
      ).toHaveLength(1);
      await session.waitForIdle();
      await vi.waitFor(() => expect(session.interrupted()).toBe(lost === undefined ? 0 : 1), {
        timeout: 10_000,
      });
    },
  );
  expect(ran).toEqual(["lookup"]);
  expect(prompts.at(-1)).toContain("Help Alice with her account.");
  expect(prompts.at(-1)).toContain("Billing is deployed, and Alice's record is ready.");
  return completions;
}

const TURN_STEPS = 6;

it("runs the conversation in its turn steps when none loses its completion", async () => {
  expect(await converse(undefined)).toBe(TURN_STEPS);
});

it.each(Array.from({ length: TURN_STEPS }, (_, index) => index + 1))(
  "comes to the same conversation when turn step %i loses its completion",
  async (lost) => {
    await converse(lost);
  },
);

it("does not run an approved call again when the step that ran it is interrupted", async () => {
  const { prompts, ran } = await withInterruptedSession(
    "retry-approved",
    {
      interruptAfter: { nth: 2, type: "interaction.opened" },
      respond: (_prompt, call) =>
        call === 1
          ? toolCallStreamResult({ input: "{}", toolCallId: "deploy", toolName: "deploy" })
          : call <= 3
            ? toolCallStreamResult({ input: "{}", toolCallId: "notify", toolName: "notify" })
            : textStreamResult("Deployed and notified."),
      tools: [
        { approval: true, name: "deploy" },
        { approval: true, name: "notify" },
      ],
    },
    async (session) => {
      await session.next("deploy approval");
      const [deploy] = ofType(session.events(), "interaction.opened");
      await session.answer(deploy!.data.interactionId, "approve");
      await session.next("notify approval");
      await vi.waitFor(() => expect(session.interrupted()).toBe(1), { timeout: 10_000 });
      await session.next("notify approval again");
      const opened = ofType(session.events(), "interaction.opened").map(
        (event) => event.data.interactionId,
      );
      expect(opened).toHaveLength(3);
      expect(
        ofType(session.events(), "interaction.settled").map((event) => [
          event.data.interactionId,
          event.data.outcome,
        ]),
      ).toEqual([
        [opened[0], "accepted"],
        [opened[1], "abandoned"],
      ]);
      await session.answer(opened[2]!, "approve");
      await session.next("reply");
    },
  );
  expect(ran).toEqual(["deploy", "notify"]);
  expect(prompts).toHaveLength(4);
  expect(prompts[2]).toContain("result was lost");
  expect(prompts[2]).not.toContain("earlier interactive prompt");
});

it("fails the turn, not the session, when its steps are interrupted too many times", async () => {
  let lastCallId: string | undefined;
  const { ran, prompts } = await withInterruptedSession(
    "retry-too-often",
    {
      loseTurnStep: (completion) => completion % 2 === 1 && completion <= 7,
      respond: (prompt, call) =>
        prompt.includes("Try again")
          ? textStreamResult("Done.")
          : toolCallStreamResult({
              input: JSON.stringify({ operation: `lookup-${call}` }),
              toolCallId: `lookup-${call}`,
              toolName: "lookup",
            }),
      tools: [{ name: "lookup" }],
    },
    async (session) => {
      const turn = await session.next("failed turn");
      expect(ofType(turn, "turn.settled")).toMatchObject([
        { data: { error: { code: "STEP_INTERRUPTED" }, outcome: "failed" } },
      ]);
      lastCallId = ofType(session.events(), "call.started").at(-1)?.data.callId;
      await session.send("Try again, please.");
      const next = await session.next("next turn");
      expect(ofType(next, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
    },
  );
  expect(ran.length).toBeGreaterThan(0);
  expect(lastCallId).toBeDefined();
  expect(prompts.at(-1)).toContain(lastCallId);
});

it("keeps an approved call's recorded outcome in history after retry exhaustion", async () => {
  const { prompts, ran } = await withInterruptedSession(
    "retry-approved-exhausted",
    {
      loseTurnStep: (completion) => completion >= 2 && completion <= 5,
      respond: (prompt, call) =>
        prompt.includes("Check what happened")
          ? textStreamResult("I will check the deployment before continuing.")
          : toolCallStreamResult({
              input: "{}",
              toolCallId: `${call === 1 ? "deploy" : "notify"}-${call}`,
              toolName: call === 1 ? "deploy" : "notify",
            }),
      tools: [
        { name: "deploy", approval: true },
        { name: "notify", approval: true },
      ],
    },
    async (session) => {
      await session.next("approval");
      const [approval] = ofType(session.events(), "interaction.opened");
      await session.answer(approval!.data.interactionId, "approve");
      for (let attempt = 0; attempt < 6; attempt++) {
        const events = await session.next("approval retry or failed turn");
        if (ofType(events, "turn.settled").length > 0) break;
      }
      expect(ofType(session.events(), "turn.settled")).toMatchObject([
        { data: { error: { code: "TURN_FAILED", id: expect.any(String) }, outcome: "failed" } },
      ]);
      await session.send("Check what happened before continuing.");
      const next = await session.next("next turn");
      expect(ofType(next, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
    },
  );
  expect(ran).toEqual(["deploy"]);
  expect(prompts.at(-1)).toContain("This call completed, but its result was lost");
});

it("retries a step whose stream write failed, and each model attempt settles once", async () => {
  const name = "retry-dead-stream";
  const started: string[] = [];
  const settled: { readonly key: string; readonly outcome: string }[] = [];
  await registerInstrumentationProvider({
    agentName: name,
    slot: "capture",
    value: defineInstrumentation({
      events: {
        "model.started": (event) => void started.push(event.idempotencyKey),
        "model.settled": (event) =>
          void settled.push({ key: event.idempotencyKey, outcome: event.outcome }),
      },
    }),
  });
  await finalizeInstrumentationProviders({ serviceName: name });
  onTestFinished(async () => {
    const { eveGlobalRegistry } = await import("#shared/eve-global.js");
    eveGlobalRegistry().delete("eve.harness-instrumentation-providers");
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("eve.instrumentation-runtime")];
  });

  const { prompts } = await withInterruptedSession(
    name,
    {
      failWriteOf: '"content.',
      respond: () => textStreamResult("Alice's account is ready."),
      tools: [],
    },
    async (session) => {
      const turn = await session.next("turn");
      expect(ofType(turn, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
      expect(session.failedWrites()).toBe(1);
    },
  );
  expect(prompts).toHaveLength(2);
  expect(started).toHaveLength(2);
  expect(settled.map(({ key }) => key)).toEqual(started);
  expect(settled.map(({ outcome }) => outcome)).toEqual(["abandoned", "completed"]);
});

it("cancels a turn stopped while its step kept failing, and the session goes on", async () => {
  const { prompts } = await withInterruptedSession(
    "retry-exhausted-stopped",
    {
      failTurnStepWrites: 4,
      holdRetryUntilStopped: true,
      respond: () => textStreamResult("Done."),
      tools: [],
    },
    async (session) => {
      await vi.waitFor(() => expect(session.failedWrites()).toBeGreaterThan(0), {
        timeout: 10_000,
      });
      await session.cancel();
      const turn = await session.next("cancelled turn");
      expect(ofType(turn, "turn.settled")).toMatchObject([{ data: { outcome: "cancelled" } }]);
      expect(ofType(turn, "turn.settled")[0]?.data).not.toHaveProperty("error");
      await session.send("Try again, please.");
      const next = await session.next("next turn");
      expect(ofType(next, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
    },
  );
  expect(prompts.at(-1)).toContain("Help Alice with her account.");
});

it("runs an approved workflow call after a crash between approval settlement and checkpoint", async () => {
  const { prompts } = await withInterruptedSession(
    "restart-approved-workflow",
    {
      interruptAfter: { type: "interaction.settled" },
      respond: (prompt, call) =>
        prompt.includes("plan:billing")
          ? textStreamResult("Billing is deployed.")
          : call === 1
            ? toolCallStreamResult({
                input: JSON.stringify({ service: "billing" }),
                toolCallId: "deploy-1",
                toolName: "deploy",
              })
            : textStreamResult("Unexpected prompt."),
      tools: [{ approval: true, name: "deploy", workflow: true }],
    },
    async (session) => {
      await session.next("deploy approval");
      const [first] = ofType(session.events(), "interaction.opened");
      await session.answer(first!.data.interactionId, "approve");
      const settled = await session.next("reply after approved workflow deploy");
      expect(ofType(session.events(), "interaction.opened")).toHaveLength(1);
      expect(transcript(settled)).toEqual([
        { outcome: "completed", reply: ["Billing is deployed."] },
      ]);
      const { view } = viewOfEvents(session.events());
      expect(view.calls["deploy-1"]?.status).toBe("settled");
      expect(view.calls["deploy-1"]?.outcome).toBe("completed");
      await vi.waitFor(() => expect(session.interrupted()).toBe(1), { timeout: 10_000 });
    },
  );
  expect(prompts).toHaveLength(2);
});

it("closes an unstarted approved workflow call when a sibling call interrupts the step, so the next approval pauses", async () => {
  const { prompts, ran } = await withInterruptedSession(
    "restart-mixed-approved-workflow",
    {
      interruptAfter: { type: "call.settled" },
      respond: (prompt, call) =>
        prompt.includes("plan:billing")
          ? textStreamResult("Billing is deployed.")
          : call === 1
            ? toolCallsStreamResult([
                { input: "{}", toolCallId: "notify-1", toolName: "notify" },
                {
                  input: JSON.stringify({ service: "billing" }),
                  toolCallId: "deploy-1",
                  toolName: "deploy",
                },
              ])
            : call === 2
              ? toolCallStreamResult({
                  input: JSON.stringify({ service: "billing" }),
                  toolCallId: "deploy-2",
                  toolName: "deploy",
                })
              : textStreamResult("Unexpected prompt."),
      tools: [
        { approval: true, name: "notify" },
        { approval: true, name: "deploy", workflow: true },
      ],
    },
    async (session) => {
      await session.next("initial approvals");
      const initial = ofType(session.events(), "interaction.opened");
      expect(initial).toHaveLength(2);
      for (const opened of initial) {
        await session.answer(opened.data.interactionId, "approve");
      }
      const initialIds = new Set(initial.map((event) => event.data.interactionId));
      await session.until(
        "second deploy approval",
        (event) => event.type === "interaction.opened" && !initialIds.has(event.data.interactionId),
      );
      const { view } = viewOfEvents(session.events());
      expect(view.calls["deploy-1"]?.status).toBe("settled");
      expect(waiting(view, "turn_0")?.on).toBe("interaction");
      const paused = await session.next("pause for the second approval");
      expect(ofType(paused, "turn.paused")).toHaveLength(1);
      const second = ofType(session.events(), "interaction.opened").at(-1)!;
      await session.answer(second.data.interactionId, "approve");
      const settled = await session.next("reply");
      expect(transcript(settled)).toEqual([
        { outcome: "completed", reply: ["Billing is deployed."] },
      ]);
    },
  );
  expect(ran).toEqual(["notify"]);
  expect(prompts[1]).toContain(
    "This call was approved, but the step was interrupted before it started.",
  );
});

const REPRO_BOB = {
  attributes: {},
  authenticator: "repro",
  issuer: "repro",
  principalId: "bob",
  principalType: "user" as const,
};

const REPRO_ALICE = {
  attributes: {},
  authenticator: "repro",
  issuer: "repro",
  principalId: "alice",
  principalType: "user" as const,
};

function authRecorder() {
  const seen: {
    readonly authenticator: string | undefined;
    readonly caller: string | null;
    readonly steeredBy: readonly string[] | undefined;
  }[] = [];
  const record = (ctx: ToolContext) => {
    seen.push({
      authenticator: ctx.session.auth.current?.authenticator,
      caller: ctx.session.auth.current?.principalId ?? null,
      steeredBy: ctx.session.auth.steeredBy?.map((person) => person.principalId),
    });
  };
  return {
    checkTool: {
      execute: (ctx: ToolContext) => {
        record(ctx);
        return { ok: true };
      },
      name: "check",
    },
    record,
    seen,
  };
}

it("recovers a new caller's interrupted turn-starting step and accepts that caller's steering follow-up", async () => {
  const toolStarted = Promise.withResolvers<void>();
  const releaseTool = Promise.withResolvers<void>();
  const auth = authRecorder();

  await withInterruptedSession(
    "retry-new-caller-steering",
    {
      initialAuth: REPRO_BOB,
      loseTurnStep: (completion) => completion === 2,
      respond: (prompt, call) => {
        if (prompt.includes("follow-up from Bob")) {
          return prompt.includes("bob-check")
            ? textStreamResult("Done for Bob.")
            : toolCallStreamResult({ input: "{}", toolCallId: "bob-check", toolName: "check" });
        }
        if (prompt.includes("follow-up from Alice")) {
          return prompt.includes("alice-steered-check")
            ? textStreamResult("Handled Alice's follow-up.")
            : toolCallStreamResult({
                input: "{}",
                toolCallId: "alice-steered-check",
                toolName: "check",
              });
        }
        if (prompt.includes("run slow tool for Alice")) {
          return toolCallStreamResult({
            input: "{}",
            toolCallId: `slow-${call}`,
            toolName: "slow_wait",
          });
        }
        return textStreamResult("Hello Bob.");
      },
      tools: [
        {
          execute: async (ctx) => {
            auth.record(ctx);
            toolStarted.resolve();
            await releaseTool.promise;
            return { waited: true };
          },
          name: "slow_wait",
        },
        auth.checkTool,
      ],
    },
    async (session) => {
      const first = await session.next("Bob's turn");
      expect(ofType(first, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);

      await session.send("run slow tool for Alice", { auth: REPRO_ALICE });
      await toolStarted.promise;
      try {
        await session.send("follow-up from Alice", { auth: REPRO_ALICE });
      } finally {
        releaseTool.resolve();
      }

      const second = await session.next("Alice's steered turn");
      expect(ofType(second, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);

      await session.send("follow-up from Bob", { auth: REPRO_BOB });
      const third = await session.next("Bob's follow-up turn");
      expect(ofType(third, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
      expect(transcript(session.events())).toEqual([
        { outcome: "completed", reply: ["Hello Bob."] },
        { outcome: "completed", reply: ["Handled Alice's follow-up."] },
        { outcome: "completed", reply: ["Done for Bob."] },
      ]);
      expect(session.interrupted()).toBe(1);
    },
  );

  expect(auth.seen).toEqual([
    { authenticator: "repro", caller: "alice", steeredBy: undefined },
    { authenticator: "repro", caller: "alice", steeredBy: undefined },
    { authenticator: "repro", caller: "bob", steeredBy: undefined },
  ]);
});

it("uses the new caller's auth when a retain-policy turn-starting step reruns", async () => {
  const auth = authRecorder();

  await withInterruptedSession(
    "retry-retain-new-caller",
    {
      initialAuth: REPRO_BOB,
      loseTurnStep: (completion) => completion === 2,
      respond: (prompt, call) => {
        if (prompt.includes("Alice starts turn")) {
          if (prompt.includes('"toolName":"check"')) {
            return textStreamResult("Done for Alice.");
          }
          return prompt.includes("result was lost")
            ? toolCallStreamResult({ input: "{}", toolCallId: "alice-check", toolName: "check" })
            : toolCallStreamResult({ input: "{}", toolCallId: `work-${call}`, toolName: "work" });
        }
        return textStreamResult("Hello Bob.");
      },
      tools: [{ name: "work" }, auth.checkTool],
    },
    async (session) => {
      const first = await session.next("Bob's turn");
      expect(ofType(first, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);

      await session.send("Alice starts turn", { auth: REPRO_ALICE, principalPolicy: "retain" });
      const second = await session.next("Alice's turn");
      expect(ofType(second, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
      expect(session.interrupted()).toBe(1);
    },
  );

  expect(auth.seen).toEqual([{ authenticator: "repro", caller: "alice", steeredBy: undefined }]);
});

it("keeps the running turn's caller when a mid-turn retain-policy steering step settles before losing completion", async () => {
  const toolStarted = Promise.withResolvers<void>();
  const releaseTool = Promise.withResolvers<void>();
  const auth = authRecorder();

  await withInterruptedSession(
    "retry-retain-midturn-settled",
    {
      initialAuth: REPRO_ALICE,
      loseTurnStep: (completion) => completion === 2,
      respond: (prompt) => {
        if (prompt.includes("Verify caller")) {
          return prompt.includes('"toolName":"check"')
            ? textStreamResult("Verified.")
            : toolCallStreamResult({ input: "{}", toolCallId: "verify-check", toolName: "check" });
        }
        if (prompt.includes("Bob chimes in")) {
          return textStreamResult("Acknowledged Bob while keeping Alice.");
        }
        return toolCallStreamResult({ input: "{}", toolCallId: "hold-1", toolName: "hold" });
      },
      tools: [
        {
          execute: async () => {
            toolStarted.resolve();
            await releaseTool.promise;
            return { held: true };
          },
          name: "hold",
        },
        auth.checkTool,
      ],
    },
    async (session) => {
      await toolStarted.promise;
      try {
        await session.send("Bob chimes in", { auth: REPRO_BOB, principalPolicy: "retain" });
      } finally {
        releaseTool.resolve();
      }

      const first = await session.next("Alice's steered turn");
      expect(ofType(first, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
      await vi.waitFor(() => expect(session.interrupted()).toBe(1), { timeout: 10_000 });

      await session.send("Verify caller", { auth: undefined });
      const second = await session.next("follow-up turn");
      expect(ofType(second, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
    },
  );

  expect(auth.seen).toEqual([{ authenticator: "repro", caller: "alice", steeredBy: undefined }]);
});
