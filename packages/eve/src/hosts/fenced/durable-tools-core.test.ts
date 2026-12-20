import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { AuthorizationPort } from "#context/core-host.js";
import { DEFAULT_ASK_QUESTION, DEFAULT_SLEEP } from "#tools/core-default-tools.js";
import { memory } from "#embed/core-session.js";
import { defineState } from "#definitions/authoring/state.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import {
  PendingAuthorizationResultKey,
  requestAuthorization,
  type AuthorizationChallenge,
} from "#harness/authorization.js";
import { durableChildCallId } from "#execution/durable/index.js";
import {
  createBuiltinDurableDriver,
  defineBuiltinDurableTool,
} from "#hosts/fenced/durable-tools.js";
import { defineDurableTool } from "#public/internal/index.js";
import { consumeAuthorizationCallbacks } from "#runtime/auth-ports.js";
import { defineHarness } from "#shared/harness-definition.js";
import {
  coreTestSession,
  gate,
  scriptedSubagent,
  settledTurns,
  toolResultValue,
} from "#testing/core-session.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";
import { toInterruptibleModelOutput } from "#tools/provided/interrupted.js";

const serviceSchema = z.object({ service: z.string() });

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

    const session = coreTestSession({
      agent: {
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
      continuations: [
        createBuiltinDurableDriver(
          { deploy_service: deployBody, dynamic_deploy: dynamicBody },
          { now: () => clock },
        ),
      ],
      now: () => clock,
      steps: [
        { toolCall: { id: "c-deploy", input: { service: "billing" }, name: "deploy_service" } },
        (options) => `deploy:${JSON.stringify(toolResultValue(options, "c-deploy") ?? null)}`,
        { toolCall: { id: "c-dyn", input: { service: "checkout" }, name: "dynamic_deploy" } },
        (options) => `dynamic:${JSON.stringify(toolResultValue(options, "c-dyn") ?? null)}`,
      ],
    });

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
  });

  it("enforces approval: always() on defineBuiltinDurableTool, starting only after approval and never after denial", async () => {
    let gatedStarts = 0;
    const makeSession = () =>
      coreTestSession({
        agent: {
          name: "gated-durable-core",
          tools: {
            gated_deploy: defineBuiltinDurableTool<{ readonly service: string }>({
              approval: always(),
              description: "Approval-gated durable tool.",
              inputSchema: serviceSchema,
              run: async ({ service }) => ({ service, starts: ++gatedStarts }),
            }),
          },
        },
        steps: [
          { toolCall: { id: "c-gated", input: { service: "payments" }, name: "gated_deploy" } },
          (options) => `gated:${JSON.stringify(toolResultValue(options, "c-gated") ?? null)}`,
        ],
      });

    const denySession = makeSession();
    expect((await denySession.send("Deploy payments.")).status).toBe("parked");
    const denyRequests = await denySession.pending();
    expect(denyRequests).toHaveLength(1);
    expect(denyRequests[0]!.request.kind).toBe("approval");
    expect(
      (await denySession.answer(denyRequests[0]!.interactionId, { optionId: "deny" })).status,
    ).toBe("idle");
    expect(gatedStarts).toBe(0);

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
  });

  it("cancels and steers parked sleeping durable tools cleanly", async () => {
    let clock = 1_000;
    const makeHoldSession = (onSteer: "cancel" | "keep") =>
      coreTestSession({
        agent: {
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
        now: () => clock,
        steps: [
          { toolCall: { id: "c-hold", input: { service: "hold-svc" }, name: "hold_deploy" } },
          "Switch to status check.",
        ],
      });

    const cancelSession = makeHoldSession("keep");
    expect((await cancelSession.send("Hold deploy.")).status).toBe("parked");
    expect((await cancelSession.cancel())?.cancelled).toBe(true);
    expect(settledTurns(await cancelSession.readEvents(), "cancelled")).toHaveLength(1);

    const steerSession = makeHoldSession("cancel");
    expect((await steerSession.send("Hold deploy.")).status).toBe("parked");
    const steered = await steerSession.send("Switch to status check.", { turnPolicy: "steer" });
    expect(steered.status).toBe("idle");
    expect(steered.settledTurn?.output).toBe("Switch to status check.");
  });

  it("withdraws an open durable ctx.ask() question cleanly on both steer and cancel", async () => {
    const makeOfferSession = () =>
      coreTestSession({
        agent: {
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
        },
        steps: [
          { toolCall: { id: "c-offer", input: { service: "offer-svc" }, name: "offer_deploy" } },
          "Never mind offer.",
        ],
      });

    const steerSession = makeOfferSession();
    expect((await steerSession.send("Offer deploy.")).status).toBe("parked");
    expect((await steerSession.pending())[0]?.request.kind).toBe("question");
    const afterSteer = await steerSession.send("Never mind offer.", { turnPolicy: "steer" });
    expect(afterSteer.status).toBe("idle");
    expect(afterSteer.settledTurn?.output).toBe("Never mind offer.");
    expect(await steerSession.pending()).toEqual([]);

    const cancelSession = makeOfferSession();
    expect((await cancelSession.send("Offer deploy.")).status).toBe("parked");
    expect((await cancelSession.pending())[0]?.request.kind).toBe("question");
    expect((await cancelSession.cancel())?.cancelled).toBe(true);
    expect(await cancelSession.pending()).toEqual([]);
    expect(settledTurns(await cancelSession.readEvents(), "cancelled")).toHaveLength(1);
  });

  it("ends the default sleep tool early on steer without cancelling the turn", async () => {
    let clock = 1_000;
    const session = coreTestSession({
      agent: { name: "sleep-steer-core", tools: { sleep: DEFAULT_SLEEP } },
      now: () => clock,
      steps: [
        { toolCall: { id: "c-sleep", input: { seconds: 30 }, name: "sleep" } },
        "Wake up now.",
      ],
    });

    const sleeping = await session.send("Nap for 30s.");
    expect(sleeping.status).toBe("parked");
    expect(sleeping.wakeAt).toBe(31_000);

    const woken = await session.send("Wake up now.", { turnPolicy: "steer" });
    expect(woken.status).toBe("idle");
    expect(woken.settledTurn?.output).toBe("Wake up now.");
    expect(settledTurns(await session.readEvents(), "cancelled")).toHaveLength(0);
  });

  it("isolates defineState() per session across parent and child subagent tools and harness observers", async () => {
    const sharedState = defineState("durable-tools-core.state", () => ({
      entries: [] as string[],
    }));
    const observedByOn: string[] = [];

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

    const session = coreTestSession({
      agent: {
        harness: observeState("parent"),
        name: "state-isolation-parent",
        subagents: {
          worker: scriptedSubagent(
            (options) => {
              const out = toolResultValue(options);
              if (out !== undefined) return JSON.stringify(out);
              const note = JSON.stringify(options.prompt).includes("second") ? "second" : "first";
              return { toolCall: { id: `note-${note}`, input: { note }, name: "record_note" } };
            },
            {
              description: "Stateful child worker.",
              harness: observeState("worker"),
              tools: { record_note: recordNote },
            },
          ),
        },
        tools: { record_note: recordNote },
      },
      steps: [
        { toolCall: { id: "parent-note-1", input: { note: "root-1" }, name: "record_note" } },
        {
          toolCall: { id: "child-1", input: { prompt: "first" }, name: "worker" },
        },
        {
          toolCall: { id: "child-2", input: { prompt: "second" }, name: "worker" },
        },
        (options) =>
          JSON.stringify(
            options.prompt
              .flatMap((m) => (m.role === "tool" ? m.content : []))
              .filter((p) => p.type === "tool-result")
              .map((p) =>
                p.type === "tool-result" && "value" in p.output ? p.output.value : null,
              ),
          ),
        { toolCall: { id: "parent-note-2", input: { note: "root-2" }, name: "record_note" } },
        (options) => JSON.stringify(toolResultValue(options, "parent-note-2") ?? null),
      ],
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
  });

  it("runs parallel ctx.callTools batches in request order and groups approvals across the batch", async () => {
    const sent: string[] = [];
    const orchestrate = defineDurableTool<{ readonly targets: readonly string[] }>({
      description: "Looks up users in parallel, then notifies them in a single approval batch.",
      inputSchema: z.object({ targets: z.array(z.string()) }),
      run: async ({ targets }, ctx) => {
        const lookups = await ctx.callTools(
          "lookups",
          targets.map((target, index) => ({
            id: `lookup-${index}`,
            input: { target },
            kind: "call",
            name: "lookup_user",
          })),
        );
        const notifications = await ctx.callTools(
          "notify",
          targets.map((target, index) => ({
            id: `notify-${index}`,
            input: { target },
            kind: "call",
            name: "send_notice",
          })),
        );
        return { lookups, notifications };
      },
    });

    const session = coreTestSession({
      agent: {
        name: "durable-call-tools-batch",
        tools: {
          lookup_user: defineTool({
            description: "Look up one user.",
            execute: async ({ target }: { readonly target: string }) => ({ user: target }),
            inputSchema: z.object({ target: z.string() }),
          }),
          orchestrate,
          send_notice: defineTool({
            approval: always(),
            description: "Send one notice.",
            execute: async ({ target }: { readonly target: string }) => {
              sent.push(target);
              return { sent: target };
            },
            inputSchema: z.object({ target: z.string() }),
          }),
        },
      },
      steps: [
        {
          toolCall: {
            id: "c-orch",
            input: { targets: ["alice", "bob"] },
            name: "orchestrate",
          },
        },
        (options) => JSON.stringify(toolResultValue(options, "c-orch") ?? null),
      ],
    });

    const parked = await session.send("Notify alice and bob.");
    expect(parked.status).toBe("parked");
    const interactions = await session.pending();
    expect(interactions).toHaveLength(2);
    expect(
      interactions.map((row) => ("callId" in row.subject ? row.subject.callId : "")).sort(),
    ).toEqual([
      durableChildCallId("c-orch", "notify", "notify-0"),
      durableChildCallId("c-orch", "notify", "notify-1"),
    ]);
    expect(sent).toEqual([]);

    const answers = interactions.map((row) => ({
      deliveryId: "d-notify",
      interactionId: row.interactionId,
      optionId:
        "callId" in row.subject &&
        row.subject.callId === durableChildCallId("c-orch", "notify", "notify-0")
          ? "approve"
          : "deny",
      responseId: `r-${row.interactionId}`,
    }));
    const settled = await session.runtime.deliver(session.sessionId, {
      answers,
      deliveries: [{ deliveryId: "d-notify", parts: [] }],
    });
    expect(settled.status).toBe("idle");
    expect(sent).toEqual(["alice"]);
    expect(JSON.parse(settled.settledTurn!.output as string)).toEqual({
      lookups: [
        { ok: true, value: { user: "alice" } },
        { ok: true, value: { user: "bob" } },
      ],
      notifications: [
        { ok: true, value: { sent: "alice" } },
        expect.objectContaining({ code: "DENIED", ok: false, outcome: "rejected" }),
      ],
    });
  });

  it("supports nested durable tools and core subagents via ctx.callTools", async () => {
    let clock = 1_000;
    const parentTool = defineDurableTool<{ readonly service: string }>({
      description: "Runs a nested durable tool and subagent in one batch.",
      inputSchema: serviceSchema,
      run: async ({ service }, ctx) => {
        const [nested, sub] = await ctx.callTools("fanout", [
          { id: "sleepy", input: { service }, kind: "call", name: "child_durable" },
          {
            id: "worker",
            input: { prompt: `Check ${service}` },
            kind: "call",
            name: "helper",
          },
        ]);
        return { nested: nested ?? null, sub: sub ?? null };
      },
    });
    const childTool = defineDurableTool<{ readonly service: string }>({
      description: "Sleeps durably before returning.",
      inputSchema: serviceSchema,
      run: async ({ service }, ctx) => {
        await ctx.sleep(250);
        return { ready: service };
      },
    });

    const session = coreTestSession({
      agent: {
        name: "durable-nested-fanout",
        subagents: {
          helper: scriptedSubagent(["helper-ok"], { description: "Helper subagent." }),
        },
        tools: {
          child_durable: childTool,
          parent_durable: parentTool,
        },
      },
      now: () => clock,
      steps: [
        { toolCall: { id: "c-parent", input: { service: "billing" }, name: "parent_durable" } },
        (options) => JSON.stringify(toolResultValue(options, "c-parent") ?? null),
      ],
    });

    const parked = await session.send("Run parent fanout.");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(1_250);

    clock = 1_250;
    const woke = await session.wake();
    expect(woke?.status).toBe("idle");
    expect(JSON.parse(woke!.settledTurn!.output as string)).toEqual({
      nested: { ok: true, value: { ready: "billing" } },
      sub: { ok: true, value: "helper-ok" },
    });
  });

  it("fails closed on ctx.callTools replay fingerprint mismatch", async () => {
    let clock = 1_000;
    let attempt = 0;
    const divergent = defineDurableTool<Record<string, never>>({
      description: "Diverges its batch input on replay after sleep.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        attempt += 1;
        await ctx.callTools("batch-0", [
          { id: "1", input: { v: attempt }, kind: "call", name: "echo_val" },
        ]);
        await ctx.sleep(100);
        return { attempt };
      },
    });

    const session = coreTestSession({
      agent: {
        name: "durable-fingerprint-mismatch",
        tools: {
          divergent,
          echo_val: defineTool({
            description: "Echoes v.",
            execute: async ({ v }: { readonly v: number }) => ({ v }),
            inputSchema: z.object({ v: z.number() }),
          }),
        },
      },
      now: () => clock,
      steps: [
        { toolCall: { id: "c-div", input: {}, name: "divergent" } },
        (options) => JSON.stringify(toolResultValue(options, "c-div") ?? null),
      ],
    });

    const parked = await session.send("Run divergent.");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(1_100);

    clock = 1_100;
    const resumed = await session.wake();
    expect(resumed?.status).toBe("idle");
    expect(resumed?.settledTurn?.output).toContain("replay mismatch for batch");
  });

  it("cancels nested durable children innermost-first and withdraws child asks on steer", async () => {
    const childAsk = defineDurableTool<{ readonly service: string }>({
      description: "Asks a question and supports steer cancel.",
      inputSchema: serviceSchema,
      onSteer: "cancel",
      run: async ({ service }, ctx) => {
        const answer = await ctx.ask({ prompt: `Approve ${service}?` });
        return { answer: answer.text ?? "" };
      },
    });
    const parent = defineDurableTool<{ readonly service: string }>({
      description: "Calls child_ask and supports steer cancel.",
      inputSchema: serviceSchema,
      onSteer: "cancel",
      run: async ({ service }, ctx) => {
        const child = await ctx.callTool("nested", "child_ask", { service });
        return { child };
      },
    });

    const session = coreTestSession({
      agent: {
        name: "durable-innermost-cancel",
        tools: { child_ask: childAsk, parent_ask: parent },
      },
      steps: [
        { toolCall: { id: "c-outer", input: { service: "payments" }, name: "parent_ask" } },
        "Steered cleanly.",
      ],
    });

    expect((await session.send("Ask via parent.")).status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.request.prompt).toBe("Approve payments?");

    const steered = await session.send("Cancel that.", { turnPolicy: "steer" });
    expect(steered.status).toBe("idle");
    expect(steered.settledTurn?.output).toBe("Steered cleanly.");
    expect(await session.pending()).toEqual([]);

    const settledIds = (await session.readEvents())
      .filter((event) => event.type === "call.settled")
      .map((event) => event.data.callId);
    const nestedChildId = durableChildCallId("c-outer", "call:nested", "nested");
    expect(settledIds.indexOf(nestedChildId)).toBeGreaterThanOrEqual(0);
    expect(settledIds.indexOf("c-outer")).toBeGreaterThan(settledIds.indexOf(nestedChildId));
  });

  it("rejects concurrent ctx.callTool() calls with an actionable error instead of losing work", async () => {
    const ran: string[] = [];
    const overlap = defineDurableTool({
      description: "Attempts overlapping callTool calls.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        const [a, b] = await Promise.all([
          ctx.callTool("a", "needs_ok", { v: 1 }),
          ctx.callTool("b", "plain", { v: 2 }),
        ]);
        return { a, b };
      },
    });
    const session = coreTestSession({
      agent: {
        name: "durable-concurrent-call-tools",
        tools: {
          needs_ok: defineTool({
            approval: always(),
            description: "Requires approval.",
            execute: async () => {
              ran.push("needs_ok");
              return { ok: true };
            },
            inputSchema: z.object({ v: z.number() }),
          }),
          overlap,
          plain: defineTool({
            description: "Plain tool.",
            execute: async () => {
              ran.push("plain");
              return { ok: true };
            },
            inputSchema: z.object({ v: z.number() }),
          }),
        },
      },
      steps: [
        { toolCall: { id: "c-ov", input: {}, name: "overlap" } },
        (options) => JSON.stringify(toolResultValue(options, "c-ov") ?? null),
      ],
    });

    const result = await session.send("Run overlapping.");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toContain("cannot be called concurrently");
    expect(ran).toEqual([]);
  });

  it("enforces maxConcurrency on ctx.callTools() batches", async () => {
    let active = 0;
    let peak = 0;
    const bounded = defineDurableTool({
      description: "Runs 6 calls with maxConcurrency 2.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        const outcomes = await ctx.callTools(
          "fanout",
          Array.from({ length: 6 }, (_, i) => ({
            id: `w${i}`,
            input: { i },
            kind: "call" as const,
            name: "work",
          })),
          { maxConcurrency: 2 },
        );
        return { count: outcomes.filter((o) => o.ok).length };
      },
    });
    const session = coreTestSession({
      agent: {
        name: "durable-max-concurrency",
        tools: {
          bounded,
          work: defineTool({
            description: "Simulated async work.",
            execute: async ({ i }: { readonly i: number }) => {
              active += 1;
              peak = Math.max(peak, active);
              await new Promise((r) => setTimeout(r, 10));
              active -= 1;
              return { i };
            },
            inputSchema: z.object({ i: z.number() }),
          }),
        },
      },
      steps: [
        { toolCall: { id: "c-mc", input: {}, name: "bounded" } },
        (options) => JSON.stringify(toolResultValue(options, "c-mc") ?? null),
      ],
    });

    const result = await session.send("Fan out.");
    expect(result.status).toBe("idle");
    expect(result.settledTurn?.output).toContain('"count":6');
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("enrolls continuation-backed siblings for retry when a batch parks on OAuth sign-in", async () => {
    let storedToken: string | undefined;
    const challenge: AuthorizationChallenge = {
      attemptId: "att-mixed-1",
      challenge: { displayName: "Mixed Auth", url: "https://auth.example/mixed" },
      hookUrl: "https://app.example/eve/v1/connections/callback/mixed-oauth/att-mixed-1/tok",
      name: "mixed-oauth",
      principal: { id: "alice", type: "user" },
    };
    const needSignIn = new Error("MIXED_SIGN_IN_REQUIRED");
    const authorization: AuthorizationPort = {
      buildApprovalResponseAuth: () => ({
        getToken: () => Promise.reject(new Error("unused")),
        requireAuth: () => {
          throw new Error("unused");
        },
      }),
      consumeCallbacks(step) {
        const result = consumeAuthorizationCallbacks(step);
        const pending = step.ctx.get(PendingAuthorizationResultKey);
        const code = pending?.[0]?.callback.params.code;
        if (typeof code === "string") storedToken = code;
        return result;
      },
      createToolAuth: () => ({
        getToken: async () => {
          if (storedToken === undefined) throw needSignIn;
          return { token: storedToken };
        },
        requireAuth: () => {
          throw needSignIn;
        },
        run: (execute) =>
          Promise.resolve()
            .then(execute)
            .catch((error) => {
              if (error === needSignIn) return requestAuthorization([challenge]);
              throw error;
            }),
      }),
      handleAuthorizationError: async (error) => {
        if (error === needSignIn) return requestAuthorization([challenge]);
        throw error;
      },
      settleEndingSignIns: async () => undefined,
      stepSignInWaiter: () => undefined,
    };

    const childDurable = defineDurableTool<{ readonly tag: string }>({
      description: "Nested durable sibling.",
      inputSchema: z.object({ tag: z.string() }),
      run: async ({ tag }, ctx) => ({ done: await ctx.step("s", () => `child:${tag}`) }),
    });
    const parentBatch = defineDurableTool({
      description: "Calls auth_probe and child_durable together.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        const [a, b] = await ctx.callTools("mixed", [
          { id: "a", input: {}, kind: "call", name: "auth_probe" },
          { id: "b", input: { tag: "ok" }, kind: "call", name: "child_durable" },
        ]);
        return { a: a!, b: b! };
      },
    });

    const session = coreTestSession({
      agent: {
        name: "durable-mixed-signin-continuation",
        tools: {
          auth_probe: defineTool({
            description: "Requires OAuth token.",
            execute: async (_input, ctx) => {
              const token = await ctx.getToken({
                getToken: async () => ({ token: "unused" }),
                principalType: "user",
              });
              return { token: token.token };
            },
            inputSchema: z.object({}),
          }),
          child_durable: childDurable,
          parent_batch: parentBatch,
        },
      },
      hostPorts: { auth: { authorization } },
      steps: [
        { toolCall: { id: "c-mix", input: {}, name: "parent_batch" } },
        (options) => JSON.stringify(toolResultValue(options, "c-mix") ?? null),
      ],
    });

    const parked = await session.send("Run mixed batch.");
    expect(parked.status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.request.kind).toBe("sign-in");

    const resumed = await session.completeAuthorization([
      {
        attemptId: "att-mixed-1",
        callback: { method: "GET", params: { code: "mixed-tok" } },
        connectionName: "mixed-oauth",
      },
    ]);
    expect(resumed.status).toBe("idle");
    expect(resumed.settledTurn?.output).toContain("mixed-tok");
    expect(resumed.settledTurn?.output).toContain("child:ok");
  });

  it("persists batch fingerprint before child execution so a mid-batch crash rejects diverged replay inputs", async () => {
    let attempt = 0;
    const echoRan: number[] = [];
    const crashedStorage = memory();
    const makeCrashy = () =>
      defineDurableTool({
        description: "Diverges after mid-batch interruption.",
        inputSchema: z.object({}),
        run: async (_input, ctx) => {
          attempt += 1;
          const v = attempt;
          return {
            outcomes: await ctx.callTools(
              "b1",
              [
                { id: "first", input: { v }, kind: "call", name: "crash_first" },
                { id: "second", input: { v }, kind: "call", name: "echo_second" },
              ],
              { maxConcurrency: 1 },
            ),
          };
        },
      });

    let liveStorage!: ReturnType<typeof memory>;
    const abort = new AbortController();
    const makeTools = () => ({
      crash_first: defineTool({
        description: "Snapshots storage mid-execution and simulates worker death.",
        execute: async ({ v }: { readonly v: number }) => {
          if (v === 1) {
            for (const key of await liveStorage.list("")) {
              const entry = await liveStorage.get(key);
              if (entry === undefined) continue;
              const val = key.startsWith("session:")
                ? JSON.stringify({
                    ...JSON.parse(entry.value),
                    leaseExpiresAt: 0,
                    ownerId: undefined,
                    wakeAt: 0,
                  })
                : entry.value;
              await crashedStorage.cas(key, null, val);
            }
            abort.abort(new Error("worker crashed"));
            await new Promise(() => {});
          }
          return { v };
        },
        inputSchema: z.object({ v: z.number() }),
      }),
      crashy: makeCrashy(),
      echo_second: defineTool({
        description: "Records executed input.",
        execute: async ({ v }: { readonly v: number }) => {
          echoRan.push(v);
          return { v };
        },
        inputSchema: z.object({ v: z.number() }),
      }),
    });

    const sessionId = "durable-crash-fp-session";
    const first = coreTestSession({
      agent: { name: "durable-crash-fingerprint", tools: makeTools() },
      sessionId,
      steps: [{ toolCall: { id: "c-cf", input: {}, name: "crashy" } }, "never"],
    });
    liveStorage = first.storage;
    await first.send("Run crashy.", { abortSignal: abort.signal }).catch(() => undefined);

    const second = coreTestSession({
      agent: { name: "durable-crash-fingerprint", tools: makeTools() },
      sessionId,
      steps: [(options) => JSON.stringify(toolResultValue(options, "c-cf") ?? null)],
      storage: crashedStorage,
    });
    const recovered = await second.wake();
    expect(recovered?.status).toBe("idle");
    expect(recovered?.settledTurn?.output).toContain("replay mismatch for batch");
    expect(echoRan).toEqual([]);
  });

  it("pins consumer-visible completed batch outcomes on replay even if the tool schema or catalog changes between park and replay", async () => {
    let schemaPhase: "v1" | "v2" = "v1";
    let fetchRuns = 0;
    const dynamicFetchLayer: HarnessLayer = {
      id: "test.dynamic-fetch",
      label: "dynamic fetch",
      resolveTools: async (_run, below) => {
        const lower = await below();
        const entries = new Map(lower.entries);
        if (schemaPhase === "v1") {
          entries.set("fetch_item", {
            definition: coreToolDefinition(
              "fetch_item",
              defineTool({
                description: "Returns a string value in v1.",
                execute: async () => {
                  fetchRuns += 1;
                  return { value: "pinned-v1" };
                },
                inputSchema: z.object({}),
                outputSchema: z.object({ value: z.string() }),
              }),
            ),
            source: "test",
          });
        } else {
          entries.set("fetch_item", {
            definition: coreToolDefinition(
              "fetch_item",
              defineTool({
                description: "Incompatible v2 outputSchema.",
                execute: async () => ({ value: 999 }),
                inputSchema: z.object({}),
                outputSchema: z.object({ value: z.number() }),
              }),
            ),
            source: "test",
          });
        }
        return { ...lower, entries };
      },
    };
    const runner = defineDurableTool({
      description: "Runs one batch then asks a question.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        const [first] = await ctx.callTools("batch-fetch", [
          { id: "0", input: {}, kind: "call", name: "fetch_item" },
        ]);
        const answer = await ctx.ask({ prompt: "Continue?" });
        return { answer: answer.text ?? "", first: first! };
      },
    });
    const session = coreTestSession({
      agent: {
        name: "durable-pinned-replay",
        postLayers: [dynamicFetchLayer],
        tools: { runner },
      },
      steps: [
        { toolCall: { id: "c-pin", input: {}, name: "runner" } },
        (options) => JSON.stringify(toolResultValue(options, "c-pin") ?? null),
      ],
    });

    const parked = await session.send("Start pinned replay.");
    expect(parked.status).toBe("parked");
    expect(fetchRuns).toBe(1);

    schemaPhase = "v2";
    const [ask] = await session.pending();
    const settled = await session.answer(ask!.interactionId, { text: "go" });
    expect(settled.status).toBe("idle");
    expect(fetchRuns).toBe(1);
    expect(JSON.parse(settled.settledTurn!.output as string)).toEqual({
      answer: "go",
      first: { ok: true, value: { value: "pinned-v1" } },
    });
  });

  it("scopes child call IDs by batchId when sequential batches reuse the same req.id and rejects duplicate req.id within a batch", async () => {
    const seenTags: string[] = [];
    const sequential = defineDurableTool({
      description: "Runs two sequential batches both using req.id '0'.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        const [first] = await ctx.callTools("batch-a", [
          { id: "0", input: { tag: "first" }, kind: "call", name: "gated_tag" },
        ]);
        const [second] = await ctx.callTools("batch-b", [
          { id: "0", input: { tag: "second" }, kind: "call", name: "gated_tag" },
        ]);
        return { first: first!, second: second! };
      },
    });
    const session = coreTestSession({
      agent: {
        name: "durable-reused-req-id",
        tools: {
          gated_tag: defineTool({
            approval: always(),
            description: "Records tag.",
            execute: async ({ tag }: { readonly tag: string }) => {
              seenTags.push(tag);
              return { tag };
            },
            inputSchema: z.object({ tag: z.string() }),
          }),
          sequential,
        },
      },
      steps: [
        { toolCall: { id: "c-seq", input: {}, name: "sequential" } },
        (options) => JSON.stringify(toolResultValue(options, "c-seq") ?? null),
      ],
    });

    expect((await session.send("Run two sequential batches.")).status).toBe("parked");
    const [ask1] = await session.pending();
    expect(ask1?.subject).toEqual({ callId: durableChildCallId("c-seq", "batch-a", "0") });

    expect((await session.answer(ask1!.interactionId, { optionId: "approve" })).status).toBe(
      "parked",
    );
    const [ask2] = await session.pending();
    expect(ask2?.subject).toEqual({ callId: durableChildCallId("c-seq", "batch-b", "0") });

    const settled = await session.answer(ask2!.interactionId, { optionId: "approve" });
    expect(settled.status).toBe("idle");
    expect(seenTags).toEqual(["first", "second"]);
    expect(JSON.parse(settled.settledTurn!.output as string)).toEqual({
      first: { ok: true, value: { tag: "first" } },
      second: { ok: true, value: { tag: "second" } },
    });

    const duplicate = defineDurableTool({
      description: "Passes duplicate req.id inside one batch.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        await ctx.callTools("dup-batch", [
          { id: "same", input: {}, kind: "call", name: "noop" },
          { id: "same", input: {}, kind: "call", name: "noop" },
        ]);
        return { ok: true };
      },
    });
    const dupSession = coreTestSession({
      agent: {
        name: "durable-dup-req-id",
        tools: {
          duplicate,
          noop: defineTool({
            description: "No-op.",
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
        },
      },
      steps: [
        { toolCall: { id: "c-dup", input: {}, name: "duplicate" } },
        (options) => JSON.stringify(toolResultValue(options, "c-dup") ?? null),
      ],
    });
    const dupDone = await dupSession.send("Run duplicate batch.");
    expect(dupDone.status).toBe("idle");
    expect(JSON.parse(dupDone.settledTurn!.output as string)).toContain(
      'Duplicate request id "same" in durable tool batch "dup-batch".',
    );
  });

  it("does not double-count an already-admitted unstarted subagent against maxSubagents on crash recovery", async () => {
    const crashedStorage = memory();
    const abort = new AbortController();
    let liveStorage!: ReturnType<typeof memory>;
    let crashedOnce = false;
    const makeOrchestrator = () =>
      defineDurableTool({
        description: "Runs one inline call alongside one subagent under maxSubagents: 1.",
        inputSchema: z.object({}),
        run: async (_input, ctx) => {
          const [lead, sub] = await ctx.callTools(
            "mixed",
            [
              { id: "lead", input: {}, kind: "call", name: "crash_first" },
              {
                id: "worker",
                input: { prompt: "Inspect service." },
                kind: "call",
                name: "helper",
              },
            ],
            { maxConcurrency: 1, maxSubagents: 1 },
          );
          return { lead: lead!, sub: sub! };
        },
      });
    const makeTools = () => ({
      crash_first: defineTool({
        description: "Crashes before the second queued subagent starts.",
        execute: async () => {
          if (!crashedOnce) {
            crashedOnce = true;
            for (const key of await liveStorage.list("")) {
              const entry = await liveStorage.get(key);
              if (entry === undefined) continue;
              const val = key.startsWith("session:")
                ? JSON.stringify({
                    ...JSON.parse(entry.value),
                    leaseExpiresAt: 0,
                    ownerId: undefined,
                    wakeAt: 0,
                  })
                : entry.value;
              await crashedStorage.cas(key, null, val);
            }
            abort.abort(new Error("worker crashed mid-batch"));
            await new Promise(() => {});
          }
          return { ok: true };
        },
        inputSchema: z.object({}),
      }),
      orchestrate: makeOrchestrator(),
    });

    const sessionId = "durable-subagent-limit-recovery";
    const first = coreTestSession({
      agent: {
        name: "durable-subagent-limit",
        subagents: { helper: scriptedSubagent(["Helper done."]) },
        tools: makeTools(),
      },
      sessionId,
      steps: [{ toolCall: { id: "c-sub-lim", input: {}, name: "orchestrate" } }, "never"],
    });
    liveStorage = first.storage;
    await first.send("Start mixed batch.", { abortSignal: abort.signal }).catch(() => undefined);

    const second = coreTestSession({
      agent: {
        name: "durable-subagent-limit",
        subagents: { helper: scriptedSubagent(["Helper done."]) },
        tools: makeTools(),
      },
      sessionId,
      steps: [(options) => JSON.stringify(toolResultValue(options, "c-sub-lim") ?? null)],
      storage: crashedStorage,
    });
    const recovered = await second.wake();
    expect(recovered?.status).toBe("idle");
    const parsed = JSON.parse(recovered!.settledTurn!.output as string);
    expect(parsed.lead).toMatchObject({ code: "INTERRUPTED", ok: false });
    expect(parsed.sub).toEqual({ ok: true, value: "Helper done." });
  });

  it("enforces an aggregate byte budget on durable journal persistence and fails the offending tool cleanly", async () => {
    const bulky = defineBuiltinDurableTool({
      description: "Writes a step larger than the journal budget.",
      inputSchema: z.object({}),
    });
    const driver = createBuiltinDurableDriver(
      {
        bulky: async (_input, ctx) => {
          await ctx.step("big", async () => ({ blob: "a".repeat(2048) }));
          return { ok: true };
        },
      },
      { maxJournalBytes: 1024 },
    );
    const session = coreTestSession({
      agent: {
        name: "durable-journal-limit",
        tools: { bulky },
      },
      continuations: [driver],
      steps: [
        { toolCall: { id: "c-limit", input: {}, name: "bulky" } },
        (options) => JSON.stringify(toolResultValue(options, "c-limit") ?? null),
      ],
    });

    const settled = await session.send("Run oversized durable step.");
    expect(settled.status).toBe("idle");
    expect(JSON.parse(settled.settledTurn!.output as string)).toContain(
      "Durable journal exceeded 1024 bytes",
    );
  });

  it("stops queued ctx.callTools calls on steer when onSteer is cancel and preserves draining when onSteer is keep", async () => {
    const runScenario = async (onSteer: "cancel" | "keep") => {
      const started: number[] = [];
      const firstEntered = gate<void>();
      const releaseFirst = gate<void>();
      const batchTool = defineDurableTool({
        description: "Runs four queued child calls with maxConcurrency 1.",
        inputSchema: z.object({}),
        onSteer,
        run: async (_input, ctx) => {
          const outcomes = await ctx.callTools(
            "queued",
            [0, 1, 2, 3].map((i) => ({
              id: `item-${String(i)}`,
              input: { i },
              kind: "call" as const,
              name: "write_one",
            })),
            { maxConcurrency: 1 },
          );
          return { outcomes };
        },
      });
      const session = coreTestSession({
        agent: {
          name: `durable-steer-batch-${onSteer}`,
          tools: {
            batch_tool: batchTool,
            write_one: defineTool({
              description: "Writes one record.",
              execute: async ({ i }: { readonly i: number }) => {
                started.push(i);
                if (i === 0) {
                  firstEntered.open();
                  await releaseFirst.wait;
                }
                return { written: i };
              },
              inputSchema: z.object({ i: z.number() }),
            }),
          },
        },
        steps: [
          { toolCall: { id: `c-steer-${onSteer}`, input: {}, name: "batch_tool" } },
          (options) => JSON.stringify(toolResultValue(options, `c-steer-${onSteer}`) ?? null),
        ],
      });

      const live = session.send("Run queued writes.");
      await firstEntered.wait;
      const steer = session.send("Stop now.", { turnPolicy: "steer" });
      await session.waitPending(1);
      releaseFirst.open();
      const [firstOutcome, steerOutcome] = await Promise.all([live, steer]);
      const output = JSON.parse(
        String(firstOutcome.settledTurn?.output ?? steerOutcome.settledTurn?.output),
      ) as { readonly outcomes: readonly { readonly ok: boolean; readonly outcome?: string }[] };
      return { outcomes: output.outcomes, started };
    };

    const cancelled = await runScenario("cancel");
    expect(cancelled.started).toEqual([0]);
    expect(cancelled.outcomes[0]).toEqual({ ok: true, value: { written: 0 } });
    for (const unstarted of cancelled.outcomes.slice(1)) {
      expect(unstarted).toMatchObject({
        code: "INTERRUPTED",
        ok: false,
        outcome: "interrupted",
      });
    }

    const kept = await runScenario("keep");
    expect(kept.started).toEqual([0, 1, 2, 3]);
    expect(kept.outcomes).toEqual([
      { ok: true, value: { written: 0 } },
      { ok: true, value: { written: 1 } },
      { ok: true, value: { written: 2 } },
      { ok: true, value: { written: 3 } },
    ]);
  });

  it("does not trigger authored catch or finally blocks when a durable tool parks on sleep, ask, or callTools", async () => {
    let clock = 1_000;
    let sleepCaught = false;
    let sleepFinally = false;
    const sleepSession = coreTestSession({
      agent: {
        name: "park-no-throw-sleep",
        tools: {
          sleep_guard: defineBuiltinDurableTool({
            description: "Sleeps inside try/catch/finally.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              try {
                await ctx.sleep(60_000);
              } catch {
                sleepCaught = true;
              } finally {
                sleepFinally = true;
              }
              return { slept: true };
            },
          }),
        },
      },
      now: () => clock,
      steps: [{ toolCall: { id: "c-sleep-guard", input: {}, name: "sleep_guard" } }, "Done."],
    });

    const sleepParked = await sleepSession.send("Sleep.");
    expect(sleepParked.status).toBe("parked");
    expect(sleepCaught).toBe(false);
    expect(sleepFinally).toBe(false);
    clock = 61_000;
    const sleepDone = await sleepSession.wake();
    expect(sleepDone?.status).toBe("idle");
    expect(sleepCaught).toBe(false);
    expect(sleepFinally).toBe(true);

    let askCaught = false;
    let askFinally = false;
    const askSession = coreTestSession({
      agent: {
        name: "park-no-throw-ask",
        tools: {
          ask_guard: defineBuiltinDurableTool({
            description: "Asks inside try/catch/finally.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              try {
                await ctx.ask({ prompt: "Proceed?" });
              } catch {
                askCaught = true;
              } finally {
                askFinally = true;
              }
              return { asked: true };
            },
          }),
        },
      },
      steps: [{ toolCall: { id: "c-ask-guard", input: {}, name: "ask_guard" } }, "Done."],
    });

    const askParked = await askSession.send("Ask.");
    expect(askParked.status).toBe("parked");
    expect(askCaught).toBe(false);
    expect(askFinally).toBe(false);
    const [pendingAsk] = await askSession.pending();
    const askDone = await askSession.answer(pendingAsk!.interactionId, { text: "yes" });
    expect(askDone.status).toBe("idle");
    expect(askCaught).toBe(false);
    expect(askFinally).toBe(true);

    let batchCaught = false;
    let batchFinally = false;
    const batchSession = coreTestSession({
      agent: {
        name: "park-no-throw-batch",
        tools: {
          batch_guard: defineDurableTool({
            description: "Calls gated child tool inside try/catch/finally.",
            inputSchema: z.object({}),
            run: async (_input, ctx) => {
              try {
                await ctx.callTools("b1", [
                  { id: "child-1", input: {}, kind: "call", name: "gated_child" },
                ]);
              } catch {
                batchCaught = true;
              } finally {
                batchFinally = true;
              }
              return { batched: true };
            },
          }),
          gated_child: defineTool({
            approval: always(),
            description: "Gated child tool.",
            execute: async () => ({ ok: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      steps: [{ toolCall: { id: "c-batch-guard", input: {}, name: "batch_guard" } }, "Done."],
    });

    const batchParked = await batchSession.send("Batch.");
    expect(batchParked.status).toBe("parked");
    expect(batchCaught).toBe(false);
    expect(batchFinally).toBe(false);
    const [pendingApproval] = await batchSession.pending();
    const batchDone = await batchSession.answer(pendingApproval!.interactionId, {
      optionId: "approve",
    });
    expect(batchDone.status).toBe("idle");
    expect(batchCaught).toBe(false);
    expect(batchFinally).toBe(true);
  });

  it("aligns default sleep rounding (Math.ceil) and interrupted model output with provided tools", async () => {
    const clock = 1_000;
    const session = coreTestSession({
      agent: { name: "sleep-ceil-core", tools: { sleep: DEFAULT_SLEEP } },
      now: () => clock,
      steps: [{ toolCall: { id: "c-sleep-ceil", input: { seconds: 2.5001 }, name: "sleep" } }],
    });

    const parked = await session.send("Sleep 2.5001s.");
    expect(parked.status).toBe("parked");
    expect(parked.wakeAt).toBe(3_501);

    const expected = {
      type: "text",
      value: "Interrupted: the user sent a new message. Respond to that message instead.",
    };
    expect(DEFAULT_ASK_QUESTION.toModelOutput?.({ interrupted: true })).toEqual(expected);
    expect(DEFAULT_SLEEP.toModelOutput?.({ interrupted: true })).toEqual(expected);
    expect(toInterruptibleModelOutput({ interrupted: true })).toEqual(expected);
  });

  it("propagates batch persistence failures instead of settling the parent durable tool", async () => {
    let failOnce = true;
    const { createMemoryStorage } = await import("#hosts/fenced/storage.js");
    const raw = createMemoryStorage();
    const faultStorage = {
      ...raw,
      async cas(key: string, expectedVersion: string | null, value: string) {
        if (failOnce && key.startsWith("session:") && value.includes("pendingBatch")) {
          failOnce = false;
          throw new Error("transient checkpoint failure");
        }
        return await raw.cas(key, expectedVersion, value);
      },
    };

    const batchTool = defineDurableTool({
      description: "Batch tool with transient checkpoint fault.",
      inputSchema: z.object({}),
      run: async (_input, ctx) => {
        const [res] = await ctx.callTools("b1", [
          { id: "leaf-1", input: {}, kind: "call", name: "leaf_ok" },
        ]);
        return { ok: res?.ok === true };
      },
    });
    const session = coreTestSession({
      agent: {
        name: "batch-persist-fault",
        tools: {
          batch_fault: batchTool,
          leaf_ok: defineTool({
            description: "Leaf ok.",
            execute: async () => "ok-value",
            inputSchema: z.object({}),
          }),
        },
      },
      steps: [{ toolCall: { id: "c-batch-fault", input: {}, name: "batch_fault" } }, "Recovered."],
      storage: faultStorage,
    });

    await expect(session.send("Run batch.")).rejects.toThrow("transient checkpoint failure");
    const recovered = await session.wake();
    expect(recovered?.settledTurn?.output).toBe("Recovered.");
  });
});
