// @linux-only: in-process defineWorkflowTool and workflow-shim behavioral evals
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
import {
  activeInProcessWorkflowShim,
  getInProcessWorkflowShim,
} from "#hosts/in-process-workflow-shim.js";
import { defineHook } from "#public/hooks/index.js";
import { always } from "#public/tools/approval/index.js";
import { defineTool } from "#tools/definition.js";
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

describe("defineWorkflowTool and in-process-workflow-shim behavioral evals", () => {
  it("covers yield progress + deadline race, task/serve continuation, ctx.agent fanout/blocking-HITL, shim scope isolation, and hook resilience", async () => {
    const hookLog: string[] = [];
    const bodyState = defineState("workflow-tools.body-state", () => 0);
    const childState = defineState("workflow-tools.marker-state", () => [] as string[]);
    const observedChildScopes: {
      readonly hasShim: boolean;
      readonly inModelCall: boolean;
      readonly inWorkflowStep: boolean;
    }[] = [];
    const observedToolScopes: {
      readonly entries: readonly string[];
      readonly hasShim: boolean;
      readonly inWorkflowStep: boolean;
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

          if (message.includes("WF_CONFIRM_DEPLOY")) {
            return callOnce("confirm_deploy", { service: "ledger" });
          }
          if (message.includes("WF_ESCALATE_DEADLINE")) {
            return callOnce("escalate_deploy", { service: "search" });
          }
          if (message.includes("WF_LAPSING_OFFER")) {
            return callOnce("lapsing_offer", { service: "catalog" });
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
          if (message.includes("WF_FANOUT_AGENTS")) {
            return callOnce("fanout_agents", { items: ["alpha", "beta"] });
          }
          if (message.includes("WF_BLOCKING_HITL")) {
            return callOnce("blocking_hitl_probe", { tag: "relayed" });
          }
          return `Reply: ${message}`;
        },
      }),
      modelContextWindowTokens: 128_000,
      name: "workflow-tools-in-process",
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
          description: "Returns marker verbatim after verifying workflow-step scope isolation.",
          hooks: {
            "scope-check": defineHook({
              events: {
                "turn.started"() {
                  observedChildScopes.push({
                    hasShim: activeInProcessWorkflowShim() !== undefined,
                    inModelCall: isInModelCallScope(),
                    inWorkflowStep: isInWorkflowStep(),
                  });
                },
              },
            }),
          },
          instructions: "Echo marker.",
          model: mockModel((req) => {
            if (req.toolResults.some((r) => r.name === "tag_marker")) {
              return `MARKER:${JSON.stringify(req.toolResults.at(-1)?.output)}`;
            }
            return {
              toolCalls: [{ input: { item: req.lastUserMessage ?? "" }, name: "tag_marker" }],
            };
          }),
          modelContextWindowTokens: 128_000,
          tools: {
            tag_marker: defineTool({
              description: "Updates child state outside workflow step scope.",
              execute: async ({ item }) => {
                childState.update((entries) => [...entries, item]);
                const scope = {
                  entries: childState.get(),
                  hasShim: activeInProcessWorkflowShim() !== undefined,
                  inWorkflowStep: isInWorkflowStep(),
                };
                observedToolScopes.push(scope);
                return scope;
              },
              inputSchema: z.object({ item: z.string() }),
            }),
          },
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
        stage_deploy: defineWorkflowTool({
          description: "Stages a deploy as a background task.",
          inputSchema: z.strictObject({ service: z.string() }),
          task: async ({ service }) => ({ staged: service }),
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const cases = [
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
            description:
              "Parallel ctx.agent fanout, blocking subagent HITL relay, workflow-shim scope isolation, and throwing typed hook resilience all work.",
            async test(t) {
              hookLog.length = 0;
              observedChildScopes.length = 0;
              observedToolScopes.length = 0;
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
            },
          }),
          id: "workflow-tools/fanout-blocking-hitl-and-hooks",
        },
      ];

      for (const { evaluation, id } of cases) {
        const res = await harness.run({ ...evaluation, id }, { timeoutMs: 60_000 });
        expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
        expect(res.verdict, `${id} verdict: assertions=${JSON.stringify(res.assertions)}`).toBe(
          "passed",
        );
      }
      expect(bodyStateError).toContain(
        'defineState() get() and update() are unavailable inside a "use step" function.',
      );
      expect(startedWorkflowScope).toEqual({
        hasShim: true,
        inModelCall: false,
        inWorkflowStep: false,
      });
      expect(observedChildScopes).toEqual([
        { hasShim: false, inModelCall: false, inWorkflowStep: false },
        { hasShim: false, inModelCall: false, inWorkflowStep: false },
      ]);
      expect(
        observedToolScopes
          .map((scope) => ({
            ...scope,
            entries: scope.entries.map((entry) => entry.split("\n").at(-1)!),
          }))
          .sort((a, b) => a.entries[0]!.localeCompare(b.entries[0]!)),
      ).toEqual([
        { entries: ["alpha"], hasShim: false, inWorkflowStep: false },
        { entries: ["beta"], hasShim: false, inWorkflowStep: false },
      ]);
    } finally {
      await harness.close();
    }
  }, 120_000);
});
