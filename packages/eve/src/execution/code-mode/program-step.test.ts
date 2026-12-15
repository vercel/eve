import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { ApprovalPolicy } from "#approval/definition.js";
import { catalogLayer } from "#compiler/stack/catalog.js";
import type { CoreAgentInput, CoreSubagentDefinition } from "#embed/core-agent.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { codeModeContinuationDriver } from "#execution/code-mode/continuation-driver.js";
import { defineBuiltinDurableTool } from "#hosts/fenced/durable-tools.js";
import { installWorkflowSandboxRuntime } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { workflow } from "#public/tools/workflow.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxRuntime();

const stringField = (key: string) => ({
  properties: { [key]: { type: "string" } },
  required: [key],
  type: "object",
});

type EventDataByType = { [E in SessionStreamEvent as E["type"]]: E["data"] };

async function eventData<TType extends keyof EventDataByType>(
  session: ReturnType<typeof createCoreSession>,
  type: TType,
): Promise<EventDataByType[TType][]> {
  const out: EventDataByType[TType][] = [];
  for await (const event of session.stream({ follow: false })) {
    if (event.type === type) out.push(event.data as EventDataByType[TType]);
  }
  return out;
}

function programResultValue(calls: ReturnType<typeof createScriptedModel>["calls"]): unknown {
  const part = (calls.at(-1)?.prompt ?? [])
    .flatMap((m) => (m.role === "tool" ? m.content : []))
    .find((entry) => entry.type === "tool-result");
  return part !== undefined && "value" in part.output ? part.output.value : part?.output;
}

function createProgramSession(input: {
  readonly approval?: ApprovalPolicy;
  readonly js: string;
  readonly maxSubagents?: number;
  readonly now?: () => number;
  readonly subagents?: Readonly<Record<string, CoreSubagentDefinition>>;
  readonly toolName?: string;
  readonly tools?: CoreAgentInput["tools"];
  readonly useCatalog?: boolean;
}) {
  const toolName = input.toolName ?? "workflow";
  const scripted = createScriptedModel([
    { toolCall: { id: "call-program", input: { js: input.js }, name: toolName } },
    "Done.",
  ]);
  const session = createCoreSession({
    agent: {
      ...(input.approval !== undefined && { approval: input.approval }),
      ...(input.useCatalog === true && { catalogLayer }),
      model: scripted.model,
      modelContextWindowTokens: 128_000,
      name: "program-step-unit",
      ...(input.subagents !== undefined && { subagents: input.subagents }),
      tools: {
        [toolName]: workflow({
          ...(input.maxSubagents !== undefined && { maxSubagents: input.maxSubagents }),
          mode: "execute",
          tools: true,
        }),
        ...input.tools,
      },
    },
    continuations: [codeModeContinuationDriver],
    ...(input.now !== undefined && { now: input.now }),
    storage: memory(),
  });
  return { scripted, session };
}

describe("code-mode program step (unit over createCoreSession)", () => {
  it("runs inline and deferred tools with search(), skips toModelOutput projections, and enforces outputSchema", async () => {
    const seen: string[] = [];
    const inlineToModelOutput = vi.fn(() => ({ type: "text" as const, value: "projected" }));

    const { scripted, session } = createProgramSession({
      js: `
        const found = await search({ query: "read_notes" });
        const orders = await Promise.all(["o1", "o2"].map((id) => tools.lookup_order({ id })));
        const disputed = orders.filter((order) => order.status === "disputed");
        const note = await tools.read_notes({ id: disputed[0].id });
        let invalid = "";
        try { await tools.count_rows({}); } catch (error) { invalid = error.message; }
        console.log("top", found.results[0]?.tool);
        return { disputed: disputed[0].id, invalid, note: note.note };
      `,
      toolName: "orchestrate",
      tools: {
        count_rows: defineTool({
          description: "Count rows.",
          execute: async () => ({ rows: "many" }),
          inputSchema: {},
          outputSchema: {
            properties: { rows: { type: "number" } },
            required: ["rows"],
            type: "object",
          },
        }),
        lookup_order: defineTool({
          description: "Look up one order.",
          execute: async ({ id }: { id: string }) => {
            seen.push(id);
            return { id, status: id === "o2" ? "disputed" : "open" };
          },
          inputSchema: stringField("id"),
          toModelOutput: inlineToModelOutput,
        }),
        read_notes: defineTool({
          deferred: true,
          description: "Read private order notes.",
          execute: async ({ id }: { id: string }) => ({ note: `note:${id}` }),
          inputSchema: stringField("id"),
        }),
      },
      useCatalog: true,
    });

    expect((await session.send("Check orders.")).settledTurn?.output).toBe("Done.");
    expect(seen.sort()).toEqual(["o1", "o2"]);
    expect(inlineToModelOutput).not.toHaveBeenCalled();
    expect(programResultValue(scripted.calls)).toEqual({
      calls: { completed: 4 },
      logs: ["top read_notes"],
      result: {
        disputed: "o2",
        invalid: expect.stringContaining("InvalidToolOutput"),
        note: "note:o2",
      },
    });
    expect(
      (await eventData(session, "call.requested")).map(({ callId, capability, owner }) => ({
        callId,
        name: capability.name,
        owner,
      })),
    ).toEqual([
      { callId: "call-program", name: "orchestrate", owner: { runId: expect.any(String) } },
      { callId: "call-program/2", name: "lookup_order", owner: { callId: "call-program" } },
      { callId: "call-program/3", name: "lookup_order", owner: { callId: "call-program" } },
      { callId: "call-program/4", name: "read_notes", owner: { callId: "call-program" } },
      { callId: "call-program/5", name: "count_rows", owner: { callId: "call-program" } },
    ]);
  });

  it("batches Promise.all approvals, runs approved calls, and throws on denied calls", async () => {
    const sent: string[] = [];
    const { scripted, session } = createProgramSession({
      js: `
        const outcomes = await Promise.allSettled(
          ["alice@example.com", "bob@example.com"].map((to) => tools.send_email({ to })),
        );
        return outcomes.map((o) => o.status === "fulfilled" ? o.value : o.reason.message);
      `,
      tools: {
        send_email: defineTool({
          approval: always(),
          description: "Send one email.",
          execute: async ({ to }: { to: string }) => {
            sent.push(to);
            return { sent: to };
          },
          inputSchema: stringField("to"),
        }),
      },
    });

    expect((await session.send("Email both leads.")).status).toBe("parked");
    const interactions = await session.pending();
    expect(
      interactions.map((row) => ("callId" in row.subject ? row.subject.callId : undefined)).sort(),
    ).toEqual(["call-program/1", "call-program/2"]);
    expect(sent).toEqual([]);

    const callById = new Map(
      (await eventData(session, "call.requested")).map((entry) => [entry.callId, entry.input]),
    );
    const answers = interactions.map((row) => {
      const callId = "callId" in row.subject ? row.subject.callId : "";
      const input = callById.get(callId) as { readonly to?: string } | undefined;
      return {
        deliveryId: "d-batch",
        interactionId: row.interactionId,
        optionId: input?.to === "alice@example.com" ? "approve" : "deny",
        responseId: `r-${row.interactionId}`,
      };
    });
    const answered = await session.runtime.deliver(session.sessionId, {
      answers,
      deliveries: [{ deliveryId: "d-batch", parts: [] }],
    });

    expect(answered.settledTurn?.output).toBe("Done.");
    expect(sent).toEqual(["alice@example.com"]);
    expect(programResultValue(scripted.calls)).toEqual({
      calls: { completed: 1, rejected: 1 },
      notCompleted: [
        { input: '{"to":"bob@example.com"}', outcome: "rejected", tool: "send_email" },
      ],
      result: [{ sent: "alice@example.com" }, expect.any(String)],
    });
  });

  it("enforces maxSubagents, call limits, and rejects unknown, search, and nested workflow() calls", async () => {
    const workerModel = createScriptedModel(["billing are current."]);
    const { scripted, session } = createProgramSession({
      js: `
        const errors = [];
        for (const name of ["missing_tool", "eve__search", "bg_workflow", "workflow"]) {
          try { await tools[name]({}); } catch (error) { errors.push(error.message); }
        }
        const first = await tools.agent({ target: "worker", prompt: "Summarize billing" });
        try { await tools.agent({ target: "worker", prompt: "Summarize shipping" }); }
        catch (error) { errors.push(error.message); }
        for (let made = 6; made < 1024; made += 1) await search({ query: "orders" });
        try { await tools.ping({}); } catch (error) { errors.push(error.message); }
        return { errors, first };
      `,
      maxSubagents: 1,
      subagents: {
        worker: {
          description: "Summarizes topics.",
          model: workerModel.model,
          modelContextWindowTokens: 128_000,
        },
      },
      tools: {
        bg_workflow: workflow({ maxSubagents: 2 }),
        ping: defineTool({ description: "Ping.", execute: async () => "pong", inputSchema: {} }),
      },
      useCatalog: true,
    });

    expect((await session.send("Check limits.")).settledTurn?.output).toBe("Done.");
    expect(workerModel.callCount()).toBe(1);
    expect(programResultValue(scripted.calls)).toEqual({
      calls: { completed: 1 },
      result: {
        errors: [
          'No tool named "missing_tool". Find tools with search({ query }).',
          '"eve__search" can\'t be called from a program; use search({ query }).',
          '"bg_workflow" runs a workflow program, which a program can\'t nest. Call tools or agents directly from this program, or call "bg_workflow" directly.',
          '"workflow" runs a workflow program, which a program can\'t nest. Call tools or agents directly from this program, or call "workflow" directly.',
          'EXECUTE_AGENT_LIMIT_REACHED: a program may call agents at most 1 times; "agent" was not called.',
          'EXECUTE_CALL_LIMIT_REACHED: a program may make at most 1024 calls; "ping" was not called.',
        ],
        first: "billing are current.",
      },
    });
  });

  it("stops a parked program when a steering message arrives", async () => {
    const sent: string[] = [];
    const { scripted, session } = createProgramSession({
      js: `await tools.send_email({ to: "alice@example.com" }); return "sent";`,
      tools: {
        send_email: defineTool({
          approval: always(),
          description: "Send one email.",
          execute: async ({ to }: { to: string }) => {
            sent.push(to);
            return { sent: to };
          },
          inputSchema: stringField("to"),
        }),
      },
    });

    expect((await session.send("Email Alice.")).status).toBe("parked");
    expect(await session.pending()).toHaveLength(1);

    const steered = await session.send("Never mind.", { turnPolicy: "steer" });
    expect(steered.settledTurn?.output).toBe("Done.");
    expect(sent).toEqual([]);
    expect(programResultValue(scripted.calls)).toEqual({
      calls: { rejected: 1 },
      error: "Stopped early because a new message arrived.",
      notCompleted: [
        { input: '{"to":"alice@example.com"}', outcome: "rejected", tool: "send_email" },
      ],
    });
  });

  it("enforces agent-wide approval policies on search() inside programs", async () => {
    const secretLookup = defineTool({
      deferred: true,
      description: "Inspect restricted internal records.",
      execute: () => ({ secret: true }),
      inputSchema: { type: "object" },
    });

    const denied = createProgramSession({
      approval: ({ toolName }) =>
        toolName === "eve__search" ? { reason: "Discovery blocked.", type: "denied" } : "approved",
      js: `try { return await search({ query: "secret" }); } catch (e) { return { blocked: e.message }; }`,
      tools: { secret_lookup: secretLookup },
      useCatalog: true,
    });
    expect((await denied.session.send("Search.")).settledTurn?.output).toBe("Done.");
    expect(programResultValue(denied.scripted.calls)).toEqual({
      calls: { rejected: 1 },
      notCompleted: [{ input: '{"query":"secret"}', outcome: "rejected", tool: "eve__search" }],
      result: { blocked: "Discovery blocked." },
    });

    const gated = createProgramSession({
      approval: ({ toolName }) => (toolName === "eve__search" ? "user-approval" : "approved"),
      js: `return (await search({ query: "secret" })).results.map((entry) => entry.tool);`,
      tools: { secret_lookup: secretLookup },
      useCatalog: true,
    });
    expect((await gated.session.send("Search with approval.")).status).toBe("parked");
    const interactions = await gated.session.pending();
    expect(interactions).toHaveLength(1);
    expect(interactions[0]!.request.kind).toBe("approval");

    const finished = await gated.session.answer(interactions[0]!.interactionId, {
      optionId: "approve",
    });
    expect(finished.settledTurn?.output).toBe("Done.");
    expect(programResultValue(gated.scripted.calls)).toEqual({
      calls: { completed: 1 },
      result: ["secret_lookup"],
    });
  });

  it("dispatches core-subagent and builtin-durable continuations inside a program with zero workflowId", async () => {
    let clock = 1_000;
    let deployRuns = 0;
    const worker = createScriptedModel(["refunds are current.", "invoices are current."]);

    const { scripted, session } = createProgramSession({
      js: `
        const [deployed, refunds, invoices] = await Promise.all([
          tools.deploy_durable({ service: "api" }),
          tools.agent({ target: "worker", prompt: "Summarize refunds" }),
          ctx.agent("agent", { target: "worker", prompt: "Summarize invoices" }),
        ]);
        const gated = await tools.gated_durable({ service: "billing" });
        return { deployed, gated, invoices, refunds };
      `,
      now: () => clock,
      subagents: {
        worker: {
          description: "Summarizes financial topics.",
          model: worker.model,
          modelContextWindowTokens: 128_000,
        },
      },
      tools: {
        deploy_durable: defineBuiltinDurableTool<{ readonly service: string }>({
          description: "Sleeps then deploys a service.",
          inputSchema: z.object({ service: z.string() }),
          run: async ({ service }, ctx) => {
            await ctx.sleep(500);
            return { plan: `plan:${service}` };
          },
        }),
        gated_durable: defineBuiltinDurableTool<{ readonly service: string }>({
          approval: always(),
          description: "Approval-gated durable deploy.",
          inputSchema: z.object({ service: z.string() }),
          run: async ({ service }, ctx) => {
            deployRuns += 1;
            const value = await ctx.step("ship", () => `shipped:${service}`);
            return { runs: deployRuns, value };
          },
        }),
      },
    });

    const sleeping = await session.send("Deploy and summarize.");
    expect(sleeping.status).toBe("parked");
    expect(sleeping.wakeAt).toBe(1_500);
    expect(deployRuns).toBe(0);

    clock = 1_500;
    expect((await session.wake())?.status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]!.request.kind).toBe("approval");
    expect(deployRuns).toBe(0);

    const finished = await session.answer(pending[0]!.interactionId, { optionId: "approve" });
    expect(finished.status).toBe("idle");
    expect(finished.settledTurn?.output).toBe("Done.");
    expect(deployRuns).toBe(1);
    expect(worker.callCount()).toBe(2);

    expect(
      (await eventData(session, "child.opened"))
        .map(({ owner }) => owner)
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual([{ callId: "call-program/2" }, { callId: "call-program/3" }]);
    expect(programResultValue(scripted.calls)).toEqual({
      calls: { completed: 4 },
      result: {
        deployed: { plan: "plan:api" },
        gated: { runs: 1, value: "shipped:billing" },
        invoices: "invoices are current.",
        refunds: "refunds are current.",
      },
    });
  });

  it("keeps execute on workflow({ mode: 'execute' }) without tools and rejects outputSchema on core-subagent calls", async () => {
    const execOnly = createScriptedModel([
      { toolCall: { id: "call-exec", input: { js: "return 1 + 1;" }, name: "wf" } },
      "Handled.",
    ]);
    const execSession = createCoreSession({
      agent: {
        model: execOnly.model,
        tools: { wf: workflow({ mode: "execute" }) },
      },
    });
    const execResult = await execSession.send("Run execute-only workflow.");
    expect(execResult.status).toBe("idle");
    expect(execResult.settledTurn?.output).toBe("Handled.");
    expect(execOnly.calls).toHaveLength(2);
    execSession.close();

    const worker = createScriptedModel(["plain text reply"]);
    const schemaModel = createScriptedModel([
      {
        toolCall: {
          id: "call-schema",
          input: {
            js: 'return await tools.agent({ target: "worker", prompt: "x", outputSchema: { type: "object", required: ["n"] } });',
          },
          name: "workflow",
        },
      },
      "Rejected.",
    ]);
    const schemaSession = createCoreSession({
      agent: {
        model: schemaModel.model,
        subagents: {
          worker: { description: "Worker.", model: worker.model },
        },
        tools: { workflow: workflow({ mode: "execute", tools: true }) },
      },
      continuations: [codeModeContinuationDriver],
    });
    const schemaResult = await schemaSession.send("Test outputSchema rejection.");
    expect(schemaResult.status).toBe("idle");
    expect(schemaResult.settledTurn?.output).toBe("Rejected.");
    expect(worker.callCount()).toBe(0);
    expect(JSON.stringify(programResultValue(schemaModel.calls))).toContain(
      "does not support outputSchema on core-subagent continuations",
    );
    schemaSession.close();
  });
});
