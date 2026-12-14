// @linux-only: in-process workflow-tool behavioral permutations migrated from e2e/fixtures/agent-workflow-tools
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { isInModelCallScope } from "#context/model-call-scope.js";
import { isInWorkflowStep } from "#context/workflow-step.js";
import { defineState } from "#definitions/authoring/state.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest } from "#evals/mock-model.js";
import { defineHook } from "#public/hooks/index.js";
import { always } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import {
  activeInProcessWorkflowShim,
  getInProcessWorkflowShim,
} from "#hosts/in-process-workflow-shim.js";
import { installWorkflowSandboxLoader } from "#shared/workflow-sandbox.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTool } from "#tools/dynamic.js";
import { sleep as sleepTool } from "#tools/provided/sleep.js";
import { workflow } from "#tools/provided/workflow.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

function latestTaskResult(request: MockModelRequest, toolName: string): string | undefined {
  const pattern = new RegExp(
    `<task_result [^>]*tool="${toolName}"[^>]*>([\\s\\S]*?)</task_result>`,
    "g",
  );
  for (const message of [...request.messages].reverse()) {
    if (message.role !== "user") continue;
    const bodies = [...message.text.matchAll(pattern)].map((match) => match[1]!);
    if (bodies.length > 0) return bodies.at(-1);
  }
  return undefined;
}

function startedTaskId(request: MockModelRequest, toolName: string): string | undefined {
  for (const result of [...request.toolResults].reverse()) {
    if (result.name !== toolName) continue;
    const match = /Started task (\S+?)\.(?:\s|$)/u.exec(String(result.output));
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

function hasToolAfterLastUser(request: MockModelRequest): boolean {
  const roles = request.messages.map((m) => m.role);
  return roles.lastIndexOf("tool") > roles.lastIndexOf("user");
}

function shimSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return getInProcessWorkflowShim()!.sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    getInProcessWorkflowShim()!
      .sleep(ms)
      .then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}

describe("agent-workflow-tools behavioral defineEval suite (in-process over createAgent)", () => {
  it("covers execute/sleep, dynamic, gated, ask+progress, deadline, withdraw/cancel/steer, task, serve, fanout, blocking HITL, program tools, and hook resilience", async () => {
    let gatedStarts = 0;
    const hookLog: string[] = [];

    const agent = await createAgent({
      hooks: {
        "subagent-audit": defineHook({
          events: {
            "*"(event) {
              if (event.type === "child.opened") hookLog.push(`wildcard:${event.data.name}`);
            },
            "child.opened"(event) {
              hookLog.push(`typed:${event.data.name}`);
              try {
                throw new Error("intentional-hook-error-isolated");
              } catch {
                hookLog.push(`caught:${event.data.name}`);
              }
            },
          },
        }),
      },
      instructions: "Execute requested workflow tools.",
      model: mockModel({
        modelId: "workflow-tools-in-process",
        respond(request) {
          const message = request.lastUserMessage ?? "";
          const callOnce = (name: string, input: Record<string, unknown>) => {
            if (!hasToolAfterLastUser(request)) {
              return { toolCalls: [{ input, name }] };
            }
            const out = [...request.toolResults].reverse().find((r) => r.name === name)?.output;
            return `${name}:${JSON.stringify(out ?? null)}`;
          };

          if (message.includes("WF_DEPLOY_WAIT")) {
            return callOnce("deploy_service", { service: "billing" });
          }
          if (message.includes("WF_DYNAMIC_DEPLOY")) {
            return callOnce("dynamic_deploy", { service: "checkout" });
          }
          if (message.includes("WF_GATED_DEPLOY")) {
            return callOnce("gated_deploy", { service: "payments" });
          }
          if (message.includes("WF_CONFIRM_DEPLOY")) {
            return callOnce("confirm_deploy", { service: "ledger" });
          }
          if (message.includes("WF_ESCALATE_DEADLINE")) {
            return callOnce("escalate_deploy", { service: "search" });
          }
          if (message.includes("WF_LAPSING_OFFER")) {
            return callOnce("lapsing_offer", { service: "catalog" });
          }
          if (message.includes("WF_HOLD_DEPLOY")) {
            return callOnce("hold_deploy", { service: "hold-svc" });
          }
          if (message.includes("WF_OFFER_DEPLOY")) {
            return callOnce("offer_deploy", { service: "offer-svc" });
          }
          if (message.includes("WF_STAGE_TASK")) {
            const res = latestTaskResult(request, "stage_deploy");
            if (res !== undefined) return `STAGE_RESULT:${res}`;
            if (request.toolResults.some((r) => r.name === "stage_deploy")) {
              return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
            }
            return { toolCalls: [{ input: { service: "api" }, name: "stage_deploy" }] };
          }
          if (message.includes("WF_CANARY_CANCEL")) {
            const taskId = startedTaskId(request, "canary_deploy");
            if (request.toolResults.some((r) => r.name === "eve__task_cancel")) {
              return "CANARY_CANCELLED_OK";
            }
            if (taskId !== undefined) {
              return { toolCalls: [{ input: { taskId }, name: "eve__task_cancel" }] };
            }
            return { toolCalls: [{ input: { service: "canary" }, name: "canary_deploy" }] };
          }
          if (message.includes("WF_REVISE_PLAN_1")) {
            const res = latestTaskResult(request, "revise_plan");
            if (res !== undefined) return `REV1:${res}`;
            if (request.toolResults.some((r) => r.name === "revise_plan")) {
              return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
            }
            return { toolCalls: [{ input: { request: "v1" }, name: "revise_plan" }] };
          }
          if (message.includes("WF_REVISE_PLAN_2")) {
            const taskId = startedTaskId(request, "revise_plan");
            const results = request.messages.filter(
              (m) =>
                m.role === "user" &&
                m.text.includes("<task_result") &&
                m.text.includes('tool="revise_plan"'),
            );
            if (results.length >= 2) return `REV2:${results.at(-1)!.text}`;
            if (request.toolResults.filter((r) => r.name === "revise_plan").length >= 2) {
              return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
            }
            return { toolCalls: [{ input: { request: "v2", taskId }, name: "revise_plan" }] };
          }
          if (message.includes("WF_SIGN_OFF_SERVE")) {
            const taskId = startedTaskId(request, "sign_off_plan");
            const done = latestTaskResult(request, "sign_off_plan");
            if (done !== undefined && done.includes("approved:true")) return `SIGNOFF:${done}`;
            if (message.includes("WF_SIGN_OFF_SERVE_2")) {
              if (request.toolResults.filter((r) => r.name === "sign_off_plan").length >= 2) {
                return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
              }
              return {
                toolCalls: [{ input: { plan: "second", taskId }, name: "sign_off_plan" }],
              };
            }
            if (request.toolResults.some((r) => r.name === "sign_off_plan")) {
              return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
            }
            return { toolCalls: [{ input: { plan: "first" }, name: "sign_off_plan" }] };
          }
          if (message.includes("WF_SLEEP_STEER")) {
            if (!hasToolAfterLastUser(request)) {
              return { toolCalls: [{ input: { seconds: 30 }, name: "sleep" }] };
            }
            return `SLEEP_DONE:${JSON.stringify(request.toolResults.at(-1)?.output)}`;
          }
          if (message.includes("WF_FANOUT_AGENTS")) {
            return callOnce("fanout_agents", { items: ["alpha", "beta"] });
          }
          if (message.includes("WF_BLOCKING_HITL")) {
            return callOnce("blocking_hitl_probe", { tag: "relayed" });
          }
          if (message.includes("WF_PROGRAM_TOOLS")) {
            if (!hasToolAfterLastUser(request)) {
              return {
                toolCalls: [
                  {
                    input: {
                      js: "const r = await tools.compute_sum({ a: 19, b: 23 }); return { sum: r.sum };",
                    },
                    name: "workflow",
                  },
                ],
              };
            }
            return `PROGRAM_TOOLS:${JSON.stringify(request.toolResults.at(-1)?.output)}`;
          }
          return `Reply: ${message}`;
        },
      }),
      modelContextWindowTokens: 128_000,
      name: "workflow-tools-in-process",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        "workflow-hitl": {
          description: "Subagent with an approval-gated tool.",
          instructions: "Run approval gate.",
          model: mockModel((req) => {
            if (req.toolResults.some((r) => r.name === "approval_gate")) {
              return `HITL_CHILD_DONE:${JSON.stringify(req.toolResults.at(-1)?.output)}`;
            }
            return { toolCalls: [{ input: { tag: "child-gate" }, name: "approval_gate" }] };
          }),
          modelContextWindowTokens: 128_000,
          tools: {
            approval_gate: defineTool({
              approval: always(),
              description: "Approval gate inside child.",
              execute: async ({ tag }) => ({ approved: true, tag }),
              inputSchema: z.object({ tag: z.string() }),
            }),
          },
        },
        "workflow-marker": {
          description: "Returns marker verbatim.",
          instructions: "Echo marker.",
          model: mockModel((req) => `MARKER:${req.lastUserMessage ?? ""}`),
          modelContextWindowTokens: 128_000,
        },
      },
      tools: {
        blocking_hitl_probe: defineWorkflowTool({
          description: "Calls workflow-hitl synchronously inside a workflow tool.",
          execute: async ({ tag }, ctx) => {
            const response = await ctx.agent("workflow-hitl").send(`Approve ${tag}`);
            const result = await response.result();
            return { reply: result.reply ?? null, tag };
          },
          inputSchema: z.strictObject({ tag: z.string() }),
        }),
        canary_deploy: defineWorkflowTool({
          description: "Long-running canary task.",
          inputSchema: z.strictObject({ service: z.string() }),
          task: async ({ service }, ctx) => {
            await shimSleep(5_000, ctx.abortSignal);
            return { service, status: "done" };
          },
        }),
        compute_sum: defineTool({
          description: "Adds two numbers.",
          execute: async ({ a, b }) => ({ sum: a + b }),
          inputSchema: z.object({ a: z.number(), b: z.number() }),
        }),
        confirm_deploy: defineWorkflowTool({
          description: "Reports progress around a mid-body human question.",
          async *execute({ service }, ctx) {
            yield "awaiting approval";
            const answer = await ctx.ask({
              display: "confirmation",
              options: [
                { id: "approve", label: "Deploy", style: "primary" },
                { id: "cancel", label: "Cancel" },
              ],
              prompt: `Apply ${service}?`,
            });
            yield "approval received";
            return {
              approved: answer.status === "answered" && answer.optionId === "approve",
              service,
            };
          },
          inputSchema: z.strictObject({ service: z.string() }),
        }),
        deploy_service: defineWorkflowTool({
          description: "Parks through a short sleep and returns digest.",
          execute: async ({ service }) => {
            await shimSleep(20);
            return { digest: `deployed-${service}`, service };
          },
          inputSchema: z.strictObject({ service: z.string() }),
        }),
        dynamic_deploy: defineDynamicTool(() =>
          defineWorkflowTool({
            description: "Dynamic workflow tool with sleep.",
            execute: async ({ service }) => {
              await shimSleep(20);
              return { dynamic: true, service };
            },
            inputSchema: z.strictObject({ service: z.string() }),
          }),
        ),
        escalate_deploy: defineWorkflowTool({
          description: "Races ctx.ask against a deadline.",
          execute: async ({ service }, ctx) => {
            const pending = ctx.ask({
              display: "confirmation",
              options: [
                { id: "approve", label: "Deploy", style: "primary" },
                { id: "cancel", label: "Cancel" },
              ],
              prompt: `Escalate ${service}?`,
            });
            const answer = await Promise.race([pending, shimSleep(10_000)]);
            if (answer === undefined) return { decided: "timed out", service };
            const approved = answer.status === "answered" && answer.optionId === "approve";
            return { decided: approved ? "approved" : "rejected", service };
          },
          inputSchema: z.strictObject({ service: z.string() }),
        }),
        fanout_agents: defineWorkflowTool({
          description: "Fans out to two parallel ctx.agent sessions.",
          execute: async ({ items }, ctx) => {
            const results = await Promise.all(
              items.map(async (item) => {
                const response = await ctx.agent("workflow-marker").send(item);
                const result = await response.result();
                return result.reply ?? null;
              }),
            );
            return { results };
          },
          inputSchema: z.strictObject({ items: z.array(z.string()) }),
        }),
        gated_deploy: defineWorkflowTool({
          approval: always(),
          description: "Approval-gated workflow tool.",
          execute: async ({ service }) => {
            gatedStarts += 1;
            return { service, starts: gatedStarts };
          },
          inputSchema: z.strictObject({ service: z.string() }),
        }),
        hold_deploy: defineWorkflowTool({
          description: "Waits until aborted or cancelled.",
          execute: async ({ service }, ctx) => {
            await shimSleep(60_000, ctx.abortSignal);
            return { held: service };
          },
          inputSchema: z.strictObject({ service: z.string() }),
        }),
        lapsing_offer: defineWorkflowTool({
          description: "Asks a question and immediately returns when deadline expires.",
          execute: async ({ service }, ctx) => {
            const pending = ctx.ask({
              display: "confirmation",
              options: [
                { id: "approve", label: "Deploy", style: "primary" },
                { id: "cancel", label: "Cancel" },
              ],
              prompt: `Lapsing ${service}?`,
            });
            const answer = await Promise.race([pending, shimSleep(500)]);
            return { lapsed: answer === undefined, service };
          },
          inputSchema: z.strictObject({ service: z.string() }),
        }),
        offer_deploy: defineWorkflowTool({
          description: "Asks a question that steering withdraws.",
          execute: async ({ service }, ctx) => {
            const answer = await ctx.ask({
              display: "confirmation",
              options: [
                { id: "approve", label: "Deploy", style: "primary" },
                { id: "cancel", label: "Cancel" },
              ],
              prompt: `Offer ${service}?`,
            });
            return { service, status: answer.status };
          },
          inputSchema: z.strictObject({ service: z.string() }),
        }),
        revise_plan: defineWorkflowTool({
          description: "Resumable task keeping revisions across calls.",
          inputSchema: z.strictObject({ request: z.string() }),
          serve: async (receive, ctx) => {
            const revisions: string[] = [];
            for (;;) {
              const { input } = await receive();
              revisions.push(input.request);
              ctx.reply({ revisions: [...revisions] });
            }
          },
        }),
        sign_off_plan: defineWorkflowTool({
          description: "Resumable task asking for sign-off; cancel keeps task serving.",
          inputSchema: z.strictObject({ plan: z.string() }),
          serve: async (receive, ctx) => {
            for (;;) {
              const { abortSignal, input } = await receive();
              try {
                const answer = await ctx.ask({
                  display: "confirmation",
                  options: [
                    { id: "approve", label: "Approve", style: "primary" },
                    { id: "cancel", label: "Cancel" },
                  ],
                  prompt: `Sign off ${input.plan}?`,
                });
                ctx.reply({
                  approved: answer.status === "answered" && answer.optionId === "approve",
                  plan: input.plan,
                });
              } catch (error) {
                if (!abortSignal.aborted) throw error;
              }
            }
          },
        }),
        sleep: sleepTool,
        stage_deploy: defineWorkflowTool({
          description: "Stages a deploy as a background task.",
          inputSchema: z.strictObject({ service: z.string() }),
          task: async ({ service }) => ({ staged: service }),
        }),
        workflow: workflow({ mode: "execute", tools: true }),
      },
    });

    const restoreSandboxLoader = installWorkflowSandboxLoader(
      () => import("#compiled/run/index.js"),
    );
    const harness = await createInProcessEvalHarness(agent);
    try {
      const cases = [
        {
          evaluation: defineEval({
            description: "execute + sleep and dynamic workflow tool both complete.",
            async test(t) {
              const t1 = (await t.send("WF_DEPLOY_WAIT")).expectOk();
              t1.calledTool("deploy_service", {
                count: 1,
                output: { digest: "deployed-billing", service: "billing" },
              });
              const t2 = (await t.send("WF_DYNAMIC_DEPLOY")).expectOk();
              t2.calledTool("dynamic_deploy", {
                count: 1,
                output: { dynamic: true, service: "checkout" },
              });
            },
          }),
          id: "workflow-tools/deploy-and-dynamic",
        },
        {
          evaluation: defineEval({
            description:
              "Approval-gated workflow starts only after approval and never after denial.",
            async test(t) {
              gatedStarts = 0;
              const sDeny = await t.session();
              const pDeny = await sDeny.send("WF_GATED_DEPLOY");
              const rDeny = pDeny.session.requireInteraction({ toolName: "gated_deploy" });
              await sDeny.respond([{ interactionId: rDeny.interactionId, optionId: "deny" }]);
              await t.require(gatedStarts, equals(0));

              const sOk = await t.session();
              const pOk = await sOk.send("WF_GATED_DEPLOY");
              const rOk = pOk.session.requireInteraction({ toolName: "gated_deploy" });
              const done = (
                await sOk.respond([{ interactionId: rOk.interactionId, optionId: "approve" }])
              ).expectOk();
              done.calledTool("gated_deploy", {
                count: 1,
                output: { service: "payments", starts: 1 },
              });
            },
          }),
          id: "workflow-tools/gated-approval",
        },
        {
          evaluation: defineEval({
            description:
              "ctx.ask emits progress around question, deadline race answers, and lapsing run withdraws.",
            async test(t) {
              const sConfirm = await t.session();
              const pConfirm = await sConfirm.send("WF_CONFIRM_DEPLOY");
              const reqConfirm = pConfirm.session.requireInteraction({ kind: "question" });
              const doneConfirm = (
                await sConfirm.respond([
                  { interactionId: reqConfirm.interactionId, optionId: "approve" },
                ])
              ).expectOk();
              doneConfirm.messageIncludes('"approved":true');

              const sEsc = await t.session();
              const pEsc = await sEsc.send("WF_ESCALATE_DEADLINE");
              const reqEsc = pEsc.session.requireInteraction({ kind: "question" });
              const doneEsc = (
                await sEsc.respond([{ interactionId: reqEsc.interactionId, optionId: "approve" }])
              ).expectOk();
              doneEsc.messageIncludes('"decided":"approved"');

              const lapsedParked = await t.send("WF_LAPSING_OFFER");
              lapsedParked.session.requireInteraction({ kind: "question" });
              const lapsed = (
                await t.target
                  .attach(lapsedParked.session.id!, {
                    startIndex: lapsedParked.session.state!.streamIndex,
                  })
                  .watch()
                  .result()
              ).expectOk();
              lapsed.messageIncludes('"lapsed":true');
              await t.require(lapsed.session.pendingInteractions.length, equals(0));
            },
          }),
          id: "workflow-tools/ask-progress-deadline-lapse",
        },
        {
          evaluation: defineEval({
            description: "Cancelling a turn cancels the workflow tool run it is parked on.",
            async test(t) {
              const sHoldCancel = await t.session();
              const liveCancel = await sHoldCancel.start("WF_HOLD_DEPLOY");
              await liveCancel.waitForEvent("call.requested", {
                data: { capability: { name: "hold_deploy" } },
              });
              await liveCancel.cancel();
              const cancelled = await liveCancel.result();
              cancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
            },
          }),
          id: "workflow-tools/hold-cancel",
        },
        {
          evaluation: defineEval({
            description: "Steering stops a waited workflow tool whose body rejects on abort.",
            async test(t) {
              const sHoldSteer = await t.session();
              const liveSteer = await sHoldSteer.start("WF_HOLD_DEPLOY");
              await liveSteer.waitForEvent("call.requested", {
                data: { capability: { name: "hold_deploy" } },
              });
              const steered = await liveSteer.session.start("Switch to status check.", {
                turnPolicy: "steer",
              });
              const rSteer = (await liveSteer.result()).expectOk();
              await steered.result();
              rSteer.messageIncludes("Switch to status check.");
            },
          }),
          id: "workflow-tools/hold-steer",
        },
        {
          evaluation: defineEval({
            description: "Steering and cancelling withdraw an open workflow question cleanly.",
            async test(t) {
              const sOfferSteer = await t.session();
              const pOffer = await sOfferSteer.send("WF_OFFER_DEPLOY");
              pOffer.session.requireInteraction({ kind: "question" });
              const afterOffer = (
                await sOfferSteer.send("Never mind offer.", { turnPolicy: "steer" })
              ).expectOk();
              afterOffer.messageIncludes("Never mind offer.");
              await t.require(afterOffer.session.pendingInteractions.length, equals(0));

              const sOfferCancel = await t.session();
              const pOfferCancel = await sOfferCancel.send("WF_OFFER_DEPLOY");
              pOfferCancel.session.requireInteraction({ kind: "question" });
              const cancelWatch = t.target
                .attach(sOfferCancel.id!, { startIndex: pOfferCancel.session.state!.streamIndex })
                .watch();
              await sOfferCancel.cancel();
              const offerCancelled = await cancelWatch.result();
              offerCancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
            },
          }),
          id: "workflow-tools/offer-cancel-and-steer",
        },
        {
          evaluation: defineEval({
            description:
              "task mode, eve__task_cancel, and serve mode continuation across turns work.",
            async test(t) {
              const staged = (await t.send("WF_STAGE_TASK")).expectOk();
              staged.messageIncludes("api");

              const canary = (await t.send("WF_CANARY_CANCEL")).expectOk();
              canary.messageIncludes("CANARY_CANCELLED_OK");
              canary.event("task.ended", { count: 1, data: { outcome: "cancelled" } });

              const sRevise = await t.session();
              const r1 = (await sRevise.send("WF_REVISE_PLAN_1")).expectOk();
              r1.messageIncludes("v1");
              const r2 = (await sRevise.send("WF_REVISE_PLAN_2")).expectOk();
              r2.messageIncludes("v1");
              r2.messageIncludes("v2");
            },
          }),
          id: "workflow-tools/task-cancel-and-serve-continuation",
        },
        {
          evaluation: defineEval({
            description: "Steering ends sleep tool early without cancelling the turn.",
            async test(t) {
              const session = await t.session();
              const live = await session.start("WF_SLEEP_STEER");
              await live.waitForEvent("call.requested", {
                data: { capability: { name: "sleep" } },
              });
              const wake = await live.session.start("Wake up now.", { turnPolicy: "steer" });
              const res = (await live.result()).expectOk();
              await wake.result();
              res.notEvent("turn.settled", { data: { outcome: "cancelled" } });
              res.messageIncludes("Wake up now.");
            },
          }),
          id: "workflow-tools/sleep-steer",
        },
        {
          evaluation: defineEval({
            description:
              "Parallel ctx.agent fanout, blocking subagent HITL relay, workflow program tools, and throwing typed hook resilience all work.",
            async test(t) {
              hookLog.length = 0;
              const fanout = (await t.send("WF_FANOUT_AGENTS")).expectOk();
              fanout.messageIncludes("alpha");
              fanout.messageIncludes("beta");
              await t.require(hookLog.includes("typed:workflow-marker"), equals(true));
              await t.require(hookLog.includes("wildcard:workflow-marker"), equals(true));

              const sHitl = await t.session();
              const pHitl = await sHitl.send("WF_BLOCKING_HITL");
              const reqHitl = pHitl.session.requireInteraction({ toolName: "approval_gate" });
              const doneHitl = (
                await sHitl.respond([{ interactionId: reqHitl.interactionId, optionId: "approve" }])
              ).expectOk();
              doneHitl.messageIncludes("HITL_CHILD_DONE");

              const prog = (await t.send("WF_PROGRAM_TOOLS")).expectOk();
              prog.messageIncludes("42");
            },
          }),
          id: "workflow-tools/fanout-blocking-hitl-program-and-hooks",
        },
      ];

      for (const { evaluation, id } of cases) {
        const res = await harness.run({ ...evaluation, id }, { timeoutMs: 60_000 });
        expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
        expect(res.verdict, `${id} verdict: assertions=${JSON.stringify(res.assertions)}`).toBe(
          "passed",
        );
      }
    } finally {
      await harness.close();
      restoreSandboxLoader();
    }
  }, 120_000);

  it("isolates child ctx.agent() sessions from the in-process workflow step scope", async () => {
    const childState = defineState("workflow-tools.child-state", () => ({
      entries: [] as string[],
      hookTurns: 0,
    }));
    const bodyState = defineState("workflow-tools.body-state", () => 0);
    const observedScopes: {
      readonly hookInModelCall: boolean;
      readonly hookInWorkflowStep: boolean;
      readonly hookHasShim: boolean;
    }[] = [];
    let bodyStateError: string | undefined;
    let startedWorkflowScope:
      | {
          readonly hasShim: boolean;
          readonly inModelCall: boolean;
          readonly inWorkflowStep: boolean;
        }
      | undefined;

    const agent = await createAgent({
      instructions: "Run stateful workflow delegation.",
      model: mockModel({
        modelId: "workflow-child-state-parent",
        respond(request) {
          if (!hasToolAfterLastUser(request)) {
            return { toolCalls: [{ input: { notes: ["first", "second"] }, name: "run_child" }] };
          }
          const out = [...request.toolResults]
            .reverse()
            .find((r) => r.name === "run_child")?.output;
          return `RESULT:${JSON.stringify(out ?? null)}`;
        },
      }),
      modelContextWindowTokens: 128_000,
      name: "workflow-child-state-parent",
      subagents: {
        "stateful-worker": {
          description: "Subagent whose tools and hooks read and update defineState().",
          hooks: {
            "state-tracker": defineHook({
              events: {
                "turn.started"() {
                  observedScopes.push({
                    hookHasShim: activeInProcessWorkflowShim() !== undefined,
                    hookInModelCall: isInModelCallScope(),
                    hookInWorkflowStep: isInWorkflowStep(),
                  });
                  childState.update((current) => ({
                    ...current,
                    hookTurns: current.hookTurns + 1,
                  }));
                },
              },
            }),
          },
          instructions: "Record each note using record_note.",
          model: mockModel({
            modelId: "workflow-child-state-worker",
            respond(request) {
              const note = (request.lastUserMessage ?? "").trim().split("\n").at(-1)!;
              if (!hasToolAfterLastUser(request)) {
                return { toolCalls: [{ input: { note }, name: "record_note" }] };
              }
              const out = [...request.toolResults]
                .reverse()
                .find((r) => r.name === "record_note")?.output;
              return JSON.stringify(out ?? null);
            },
          }),
          modelContextWindowTokens: 128_000,
          tools: {
            record_note: defineTool({
              description: "Reads and updates child session state.",
              execute: async ({ note }) => {
                const before = childState.get();
                childState.update((current) => ({
                  ...current,
                  entries: [...current.entries, note],
                }));
                const after = childState.get();
                return {
                  after,
                  beforeCount: before.entries.length,
                  hasShim: activeInProcessWorkflowShim() !== undefined,
                  inWorkflowStep: isInWorkflowStep(),
                };
              },
              inputSchema: z.object({ note: z.string() }),
            }),
          },
        },
      },
      tools: {
        run_child: defineWorkflowTool({
          description: "Spawns a stateful child agent across two turns.",
          execute: async ({ notes }, ctx) => {
            try {
              bodyState.get();
            } catch (error) {
              bodyStateError = error instanceof Error ? error.message : String(error);
            }
            const started = (await getInProcessWorkflowShim()!.start(async () => ({
              hasShim: activeInProcessWorkflowShim() !== undefined,
              inModelCall: isInModelCallScope(),
              inWorkflowStep: isInWorkflowStep(),
            }))) as { readonly returnValue: Promise<unknown> };
            startedWorkflowScope = (await started.returnValue) as typeof startedWorkflowScope;
            const worker = ctx.agent("stateful-worker");
            const records: unknown[] = [];
            for (const note of notes) {
              const handle = await worker.send(note);
              const result = await handle.result();
              records.push(result.reply === undefined ? null : JSON.parse(result.reply));
            }
            return { records };
          },
          inputSchema: z.strictObject({ notes: z.array(z.string()) }),
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const result = await harness.run(
        {
          ...defineEval({
            description:
              "Child ctx.agent() tools and hooks can read and write defineState() across turns.",
            async test(t) {
              const turn = (await t.send("Run child")).expectOk();
              turn.calledTool("run_child", {
                count: 1,
                output: {
                  records: [
                    {
                      after: { entries: ["first"], hookTurns: 1 },
                      beforeCount: 0,
                      hasShim: false,
                      inWorkflowStep: false,
                    },
                    {
                      after: { entries: ["first", "second"], hookTurns: 2 },
                      beforeCount: 1,
                      hasShim: false,
                      inWorkflowStep: false,
                    },
                  ],
                },
              });
            },
          }),
          id: "workflow-tools/child-agent-state-isolation",
        },
        { timeoutMs: 30_000 },
      );
      expect(result.error, `eval failed: ${result.error}`).toBeUndefined();
      expect(result.verdict, `assertions=${JSON.stringify(result.assertions)}`).toBe("passed");
      expect(bodyStateError).toContain(
        'defineState() get() and update() are unavailable inside a "use step" function.',
      );
      expect(startedWorkflowScope).toEqual({
        hasShim: true,
        inModelCall: false,
        inWorkflowStep: false,
      });
      expect(observedScopes).toEqual([
        { hookHasShim: false, hookInModelCall: false, hookInWorkflowStep: false },
        { hookHasShim: false, hookInModelCall: false, hookInWorkflowStep: false },
      ]);
    } finally {
      await harness.close();
    }
  }, 60_000);
});
