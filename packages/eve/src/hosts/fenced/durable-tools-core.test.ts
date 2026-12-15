import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { defineState } from "#definitions/authoring/state.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import type { CoreAgentInput } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import {
  createBuiltinDurableDriver,
  defineBuiltinDurableTool,
} from "#hosts/fenced/durable-tools.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineHarness } from "#shared/harness-definition.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const serviceSchema = z.object({ service: z.string() });

async function settledTurns(
  session: ReturnType<typeof createCoreSession>,
  outcome: string,
): Promise<SessionStreamEvent[]> {
  const out: SessionStreamEvent[] = [];
  for await (const e of session.stream({ follow: false })) {
    if (e.type === "turn.settled" && e.data.outcome === outcome) out.push(e);
  }
  return out;
}

function toolOutput(options: LanguageModelV4CallOptions, callId?: string): unknown {
  const part = options.prompt
    .flatMap((m) => (m.role === "tool" ? m.content : []))
    .find((p) => p.type === "tool-result" && (callId === undefined || p.toolCallId === callId));
  return part?.type === "tool-result"
    ? "value" in part.output
      ? part.output.value
      : part.output
    : null;
}

function durableSession(
  agent: Omit<CoreAgentInput, "modelContextWindowTokens">,
  options: {
    readonly continuations?: readonly ContinuationDriver[];
    readonly now?: () => number;
  } = {},
) {
  return createCoreSession({
    agent: { ...agent, modelContextWindowTokens: 128_000 },
    ...options,
    storage: memory(),
  });
}

describe("durable tools on createCoreSession (unit)", () => {
  it("completes sleeping durable tools and dynamically resolved durable tools", async () => {
    let clock = 1_000;
    const dynamicLayer: HarnessLayer = {
      id: "test.dynamic-durable",
      label: "dynamic durable tool",
      resolveTools: async (_run, below) => {
        const lower = await below();
        const entries = new Map(lower.entries);
        entries.set("dynamic_deploy", {
          definition: coreToolDefinition(
            "dynamic_deploy",
            defineBuiltinDurableTool<{ readonly service: string }>({
              description: "Dynamic durable tool with sleep.",
              inputSchema: serviceSchema,
            }),
          ),
          source: "tool:dynamic_deploy",
        });
        return { ...lower, entries };
      },
    };
    const deployBody = async (
      { service }: { readonly service: string },
      ctx: { sleep(ms: number): Promise<void> },
    ) => {
      await ctx.sleep(20);
      return { digest: `deployed-${service}`, service };
    };
    const dynamicBody = async (
      { service }: { readonly service: string },
      ctx: { sleep(ms: number): Promise<void> },
    ) => {
      await ctx.sleep(20);
      return { dynamic: true, service };
    };
    const scripted = createScriptedModel([
      { toolCall: { id: "c-deploy", input: { service: "billing" }, name: "deploy_service" } },
      (options) => `deploy:${JSON.stringify(toolOutput(options, "c-deploy"))}`,
      { toolCall: { id: "c-dyn", input: { service: "checkout" }, name: "dynamic_deploy" } },
      (options) => `dynamic:${JSON.stringify(toolOutput(options, "c-dyn"))}`,
    ]);

    const session = durableSession(
      {
        model: scripted.model,
        name: "durable-deploy-core",
        preLayers: [dynamicLayer],
        tools: {
          deploy_service: defineBuiltinDurableTool<{ readonly service: string }>({
            description: "Parks through a short sleep and returns digest.",
            inputSchema: serviceSchema,
            run: deployBody,
          }),
        },
      },
      {
        continuations: [
          createBuiltinDurableDriver(
            { deploy_service: deployBody, dynamic_deploy: dynamicBody },
            { now: () => clock },
          ),
        ],
        now: () => clock,
      },
    );

    const p1 = await session.send("Deploy billing.");
    expect(p1.status).toBe("parked");
    expect(p1.wakeAt).toBe(1_020);
    clock = 1_020;
    expect((await session.wake())?.settledTurn?.output).toBe(
      'deploy:{"digest":"deployed-billing","service":"billing"}',
    );

    const p2 = await session.send("Deploy checkout dynamically.");
    expect(p2.status).toBe("parked");
    expect(p2.wakeAt).toBe(1_040);
    clock = 1_040;
    expect((await session.wake())?.settledTurn?.output).toBe(
      'dynamic:{"dynamic":true,"service":"checkout"}',
    );
    session.close();
  });

  it("enforces approval: always() on defineBuiltinDurableTool, starting only after approval and never after denial", async () => {
    let gatedStarts = 0;
    const makeSession = () => {
      const scripted = createScriptedModel([
        { toolCall: { id: "c-gated", input: { service: "payments" }, name: "gated_deploy" } },
        (options) => `gated:${JSON.stringify(toolOutput(options, "c-gated"))}`,
      ]);
      return durableSession({
        model: scripted.model,
        name: "gated-durable-core",
        tools: {
          gated_deploy: defineBuiltinDurableTool<{ readonly service: string }>({
            approval: always(),
            description: "Approval-gated durable tool.",
            inputSchema: serviceSchema,
            run: async ({ service }) => ({ service, starts: ++gatedStarts }),
          }),
        },
      });
    };

    const denySession = makeSession();
    expect((await denySession.send("Deploy payments.")).status).toBe("parked");
    const denyRequests = await denySession.pending();
    expect(denyRequests).toHaveLength(1);
    expect(denyRequests[0]!.request.kind).toBe("approval");
    expect(
      (await denySession.answer(denyRequests[0]!.interactionId, { optionId: "deny" })).status,
    ).toBe("idle");
    expect(gatedStarts).toBe(0);
    denySession.close();

    const approveSession = makeSession();
    expect((await approveSession.send("Deploy payments.")).status).toBe("parked");
    const approveRequests = await approveSession.pending();
    expect(approveRequests).toHaveLength(1);
    const approved = await approveSession.answer(approveRequests[0]!.interactionId, {
      optionId: "approve",
    });
    expect(approved.status).toBe("idle");
    expect(gatedStarts).toBe(1);
    expect(approved.settledTurn?.output).toContain('"service":"payments"');
    expect(approved.settledTurn?.output).toContain('"starts":1');
    approveSession.close();
  });

  it("cancels and steers parked sleeping durable tools cleanly", async () => {
    let clock = 1_000;
    const makeHoldSession = (onSteer: "cancel" | "keep") =>
      durableSession(
        {
          model: createScriptedModel([
            { toolCall: { id: "c-hold", input: { service: "hold-svc" }, name: "hold_deploy" } },
            "Switch to status check.",
          ]).model,
          name: "hold-durable-core",
          tools: {
            hold_deploy: defineBuiltinDurableTool<{ readonly service: string }>({
              description: "Sleeps until cancelled or steered.",
              inputSchema: serviceSchema,
              onSteer,
              run: async ({ service }, ctx) => {
                await ctx.sleep(60_000);
                return { held: service };
              },
            }),
          },
        },
        { now: () => clock },
      );

    const cancelSession = makeHoldSession("keep");
    expect((await cancelSession.send("Hold deploy.")).status).toBe("parked");
    expect((await cancelSession.cancel())?.cancelled).toBe(true);
    expect(await settledTurns(cancelSession, "cancelled")).toHaveLength(1);
    cancelSession.close();

    const steerSession = makeHoldSession("cancel");
    expect((await steerSession.send("Hold deploy.")).status).toBe("parked");
    const steered = await steerSession.send("Switch to status check.", { turnPolicy: "steer" });
    expect(steered.status).toBe("idle");
    expect(steered.settledTurn?.output).toBe("Switch to status check.");
    steerSession.close();
  });

  it("withdraws an open durable ctx.ask() question cleanly on both steer and cancel", async () => {
    const makeOfferSession = () =>
      durableSession({
        model: createScriptedModel([
          { toolCall: { id: "c-offer", input: { service: "offer-svc" }, name: "offer_deploy" } },
          "Never mind offer.",
        ]).model,
        name: "offer-durable-core",
        tools: {
          offer_deploy: defineBuiltinDurableTool<{ readonly service: string }>({
            description: "Asks a question that steering or cancel withdraws.",
            inputSchema: serviceSchema,
            onSteer: "cancel",
            run: async ({ service }, ctx) => {
              const answer = await ctx.ask({
                options: [
                  { id: "approve", label: "Deploy" },
                  { id: "cancel", label: "Cancel" },
                ],
                prompt: `Offer ${service}?`,
              });
              return { answer: answer.optionId ?? answer.text ?? "", service };
            },
          }),
        },
      });

    const steerSession = makeOfferSession();
    expect((await steerSession.send("Offer deploy.")).status).toBe("parked");
    expect((await steerSession.pending())[0]?.request.kind).toBe("question");
    const afterSteer = await steerSession.send("Never mind offer.", { turnPolicy: "steer" });
    expect(afterSteer.status).toBe("idle");
    expect(afterSteer.settledTurn?.output).toBe("Never mind offer.");
    expect(await steerSession.pending()).toEqual([]);
    steerSession.close();

    const cancelSession = makeOfferSession();
    expect((await cancelSession.send("Offer deploy.")).status).toBe("parked");
    expect((await cancelSession.pending())[0]?.request.kind).toBe("question");
    expect((await cancelSession.cancel())?.cancelled).toBe(true);
    expect(await cancelSession.pending()).toEqual([]);
    expect(await settledTurns(cancelSession, "cancelled")).toHaveLength(1);
    cancelSession.close();
  });

  it("ends the default sleep tool early on steer without cancelling the turn", async () => {
    let clock = 1_000;
    const session = durableSession(
      {
        model: createScriptedModel([
          { toolCall: { id: "c-sleep", input: { seconds: 30 }, name: "sleep" } },
          "Wake up now.",
        ]).model,
        name: "sleep-steer-core",
      },
      { now: () => clock },
    );

    const sleeping = await session.send("Nap for 30s.");
    expect(sleeping.status).toBe("parked");
    expect(sleeping.wakeAt).toBe(31_000);

    const woken = await session.send("Wake up now.", { turnPolicy: "steer" });
    expect(woken.status).toBe("idle");
    expect(woken.settledTurn?.output).toBe("Wake up now.");
    expect(await settledTurns(session, "cancelled")).toHaveLength(0);
    session.close();
  });

  it("isolates defineState() per session across parent and child subagent tools and harness observers", async () => {
    const sharedState = defineState("durable-tools-core.state", () => ({
      entries: [] as string[],
    }));
    const observedByOn: string[] = [];

    const workerModel = createScriptedModel((options) => {
      const out = toolOutput(options);
      if (out !== null) return JSON.stringify(out);
      const note = JSON.stringify(options.prompt).includes("second") ? "second" : "first";
      return { toolCall: { id: `note-${note}`, input: { note }, name: "record_note" } };
    });

    const parentModel = createScriptedModel([
      { toolCall: { id: "parent-note-1", input: { note: "root-1" }, name: "record_note" } },
      { toolCall: { id: "child-1", input: { prompt: "first", target: "worker" }, name: "agent" } },
      { toolCall: { id: "child-2", input: { prompt: "second", target: "worker" }, name: "agent" } },
      (options) =>
        JSON.stringify(
          options.prompt
            .flatMap((m) => (m.role === "tool" ? m.content : []))
            .filter((p) => p.type === "tool-result")
            .map((p) => (p.type === "tool-result" && "value" in p.output ? p.output.value : null)),
        ),
      { toolCall: { id: "parent-note-2", input: { note: "root-2" }, name: "record_note" } },
      (options) => JSON.stringify(toolOutput(options, "parent-note-2")),
    ]);

    const recordNote = defineTool({
      description: "Reads and appends to defineState().",
      execute: async ({ note }: { readonly note: string }) => {
        const beforeCount = sharedState.get().entries.length;
        sharedState.update((current) => ({ entries: [...current.entries, note] }));
        return { after: sharedState.get(), beforeCount };
      },
      inputSchema: z.object({ note: z.string() }),
    });

    const observeState = (label: string) =>
      defineHarness({
        on: {
          "turn.settled"() {
            observedByOn.push(`${label}:${sharedState.get().entries.join(",")}`);
          },
        },
      });

    const session = durableSession({
      harness: observeState("parent"),
      model: parentModel.model,
      name: "state-isolation-parent",
      subagents: {
        worker: {
          description: "Stateful child worker.",
          harness: observeState("worker"),
          model: workerModel.model,
          modelContextWindowTokens: 128_000,
          tools: { record_note: recordNote },
        },
      },
      tools: { record_note: recordNote },
    });

    const firstTurn = await session.send("Run stateful parent and two isolated children.");
    expect(firstTurn.status).toBe("idle");
    const [parentOut, child1Raw, child2Raw] = JSON.parse(
      firstTurn.settledTurn!.output as string,
    ) as [
      { readonly after: { readonly entries: string[] }; readonly beforeCount: number },
      string,
      string,
    ];
    expect(parentOut).toEqual({ after: { entries: ["root-1"] }, beforeCount: 0 });
    expect(JSON.parse(child1Raw)).toEqual({ after: { entries: ["first"] }, beforeCount: 0 });
    expect(JSON.parse(child2Raw)).toEqual({ after: { entries: ["second"] }, beforeCount: 0 });

    const secondTurn = await session.send("Append second root note.");
    expect(secondTurn.status).toBe("idle");
    expect(JSON.parse(secondTurn.settledTurn!.output as string)).toEqual({
      after: { entries: ["root-1", "root-2"] },
      beforeCount: 1,
    });
    expect(observedByOn).toEqual([
      "worker:first",
      "worker:second",
      "parent:root-1",
      "parent:root-1,root-2",
    ]);
    session.close();
  });
});
