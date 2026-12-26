import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { ApprovalPolicy } from "#approval/definition.js";
import { buildDirectoryHarness, catalogFloorLayerFor } from "#execution/catalog/floor-layer.js";
import type { CoreAgentInput, CoreSubagentDefinition } from "#embed/core-agent.js";
import { codeModeHarness } from "#execution/code-mode/harness.js";
import { createSkillsHarness, createSkillsSearchSource } from "#execution/skills/harness.js";
import { durableChildCallId, readDurableState } from "#execution/code-mode/batch.js";
import { sessionView } from "#harness/session-machine/commit.js";
import { batchContinuations, storedProjection } from "#harness/session-machine/view.js";
import { sessionStorageKey, parseSessionRecord } from "#hosts/fenced/session-record.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { workflow } from "#public/tools/workflow.js";
import { defineHarness } from "#shared/harness-definition.js";
import { coreTestSession, gate, ofType, toolResultValue } from "#testing/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxModule(workflowSandboxModule);

const stringField = (key: string) => ({
  properties: { [key]: { type: "string" } },
  required: [key],
  type: "object",
});

function createProgramSession(input: {
  readonly approval?: ApprovalPolicy;
  readonly extraHarness?: ReturnType<typeof defineHarness>;
  readonly js: string;
  readonly maxSubagents?: number;
  readonly now?: () => number;
  readonly replaceDefaults?: boolean;
  readonly subagents?: Readonly<Record<string, CoreSubagentDefinition>>;
  readonly toolName?: string;
  readonly tools?: CoreAgentInput["tools"];
  readonly useCatalog?: boolean;
}) {
  const toolName = input.toolName ?? "workflow";
  const codeMode = codeModeHarness({
    ...(input.maxSubagents !== undefined && { maxSubagents: input.maxSubagents }),
    name: toolName,
  });
  const layers = [
    ...(input.extraHarness !== undefined ? [input.extraHarness] : []),
    ...(input.useCatalog === true ? [buildDirectoryHarness()] : []),
    codeMode,
  ];
  const combined = layers.length === 1 ? layers[0]! : defineHarness(layers);
  return coreTestSession({
    agent: {
      ...(input.approval !== undefined && { approval: input.approval }),
      harness: input.replaceDefaults === true ? { replace: combined } : combined,
      name: "program-step-unit",
      ...(input.useCatalog === true && { postLayers: [catalogFloorLayerFor()] }),
      ...(input.subagents !== undefined && { subagents: input.subagents }),
      ...(input.tools !== undefined && { tools: input.tools }),
    },
    ...(input.now !== undefined && { now: input.now }),
    steps: [{ toolCall: { id: "call-program", input: { js: input.js }, name: toolName } }, "Done."],
  });
}

describe("code-mode program step (unit over createCoreSession)", () => {
  it("runs inline and deferred tools with search(), skips toModelOutput projections, and enforces outputSchema", async () => {
    const seen: string[] = [];
    const inlineToModelOutput = vi.fn(() => ({ type: "text" as const, value: "projected" }));

    const session = createProgramSession({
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
    expect(toolResultValue(session.calls.at(-1))).toEqual({
      calls: { completed: 4 },
      logs: ["top read_notes"],
      result: {
        disputed: "o2",
        invalid: expect.stringContaining("InvalidToolOutput"),
        note: "note:o2",
      },
    });
    expect(
      ofType(await session.readEvents(), "call.requested").map(
        ({ data: { callId, capability, owner } }) => ({
          callId,
          name: capability.name,
          owner,
        }),
      ),
    ).toEqual([
      { callId: "call-program", name: "orchestrate", owner: { runId: expect.any(String) } },
      {
        callId: durableChildCallId("call-program", "batch:0", "2"),
        name: "lookup_order",
        owner: { callId: "call-program" },
      },
      {
        callId: durableChildCallId("call-program", "batch:0", "3"),
        name: "lookup_order",
        owner: { callId: "call-program" },
      },
      {
        callId: durableChildCallId("call-program", "batch:1", "4"),
        name: "read_notes",
        owner: { callId: "call-program" },
      },
      {
        callId: durableChildCallId("call-program", "batch:2", "5"),
        name: "count_rows",
        owner: { callId: "call-program" },
      },
    ]);
  });

  it("batches Promise.all approvals, runs approved calls, and throws on denied calls", async () => {
    const sent: string[] = [];
    const session = createProgramSession({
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
    ).toEqual([
      durableChildCallId("call-program", "batch:0", "1"),
      durableChildCallId("call-program", "batch:0", "2"),
    ]);
    expect(sent).toEqual([]);

    const callById = new Map(
      ofType(await session.readEvents(), "call.requested").map((entry) => [
        entry.data.callId,
        entry.data.input,
      ]),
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
    expect(toolResultValue(session.calls.at(-1))).toEqual({
      calls: { completed: 1, rejected: 1 },
      notCompleted: [
        { input: '{"to":"bob@example.com"}', outcome: "rejected", tool: "send_email" },
      ],
      result: [{ sent: "alice@example.com" }, expect.any(String)],
    });
  });

  it("resumes the program with a catchable error when its only pending approval is denied", async () => {
    const sent: string[] = [];
    const session = createProgramSession({
      js: `
        try { return await tools.send_email({ to: "bob@example.com" }); }
        catch (error) { return "caught: " + error.message; }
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

    expect((await session.send("Email bob.")).status).toBe("parked");
    const [interaction] = await session.pending();
    expect(interaction).toBeDefined();

    const answered = await session.runtime.deliver(session.sessionId, {
      answers: [
        {
          deliveryId: "d-deny",
          interactionId: interaction!.interactionId,
          optionId: "deny",
          responseId: `r-${interaction!.interactionId}`,
        },
      ],
      deliveries: [{ deliveryId: "d-deny", parts: [] }],
    });

    expect(answered.settledTurn?.output).toBe("Done.");
    expect(sent).toEqual([]);
    expect(toolResultValue(session.calls.at(-1))).toMatchObject({
      result: expect.stringContaining("caught: "),
    });
  });

  it("enforces maxSubagents, call limits, and rejects unknown, search, and nested workflow() calls", async () => {
    const workerModel = createScriptedModel(["billing are current."]);
    const session = createProgramSession({
      js: `
        const errors = [];
        for (const name of ["missing_tool", "eve__search", "bg_workflow", "workflow"]) {
          try { await tools[name]({}); } catch (error) { errors.push(error.message); }
        }
        const first = await tools.worker({ prompt: "Summarize billing" });
        try { await tools.worker({ prompt: "Summarize shipping" }); }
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
    expect(toolResultValue(session.calls.at(-1))).toEqual({
      calls: { completed: 1 },
      result: {
        errors: [
          'No tool named "missing_tool". Find tools with search({ query }).',
          '"eve__search" can\'t be called from a program; use search({ query }).',
          '"bg_workflow" runs a workflow program, which a program can\'t nest. Call tools or agents directly from this program, or call "bg_workflow" directly.',
          '"workflow" runs a workflow program, which a program can\'t nest. Call tools or agents directly from this program, or call "workflow" directly.',
          'EXECUTE_AGENT_LIMIT_REACHED: a program may call agents at most 1 times; "worker" was not called.',
          'EXECUTE_CALL_LIMIT_REACHED: a program may make at most 1024 calls; "ping" was not called.',
        ],
        first: "billing are current.",
      },
    });
  });

  it("stops a parked program when a steering message arrives and steerWork cancels", async () => {
    const sent: string[] = [];
    const session = createProgramSession({
      extraHarness: defineHarness({ steerWork: () => "cancel" }),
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
    expect(toolResultValue(session.calls.at(-1))).toEqual({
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
    expect((await denied.send("Search.")).settledTurn?.output).toBe("Done.");
    expect(toolResultValue(denied.calls.at(-1))).toEqual({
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
    expect((await gated.send("Search with approval.")).status).toBe("parked");
    const interactions = await gated.pending();
    expect(interactions).toHaveLength(1);
    expect(interactions[0]!.request.kind).toBe("approval");

    const finished = await gated.answer(interactions[0]!.interactionId, {
      optionId: "approve",
    });
    expect(finished.settledTurn?.output).toBe("Done.");
    expect(toolResultValue(gated.calls.at(-1))).toEqual({
      calls: { completed: 1 },
      result: ["secret_lookup"],
    });
  });

  it("dispatches core-subagent and builtin-durable continuations inside a program with zero workflowId", async () => {
    let clock = 1_000;
    let deployRuns = 0;
    const worker = createScriptedModel(["refunds are current.", "invoices are current."]);

    const session = createProgramSession({
      js: `
        const [deployed, refunds, invoices] = await Promise.all([
          tools.deploy_durable({ service: "api" }),
          tools.worker({ prompt: "Summarize refunds" }),
          ctx.agent("worker", { prompt: "Summarize invoices" }),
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
        deploy_durable: defineResumableTool<
          { readonly service: string },
          { readonly service: string }
        >({
          description: "Sleeps then deploys a service.",
          inputSchema: z.object({ service: z.string() }),
          onSteer: "keep",
          resume: ({ service }) => ({ done: { plan: `plan:${service}` } }),
          start: ({ service }, ctx) => ({
            state: { service },
            wait: { wakeAt: ctx.now() + 500 },
          }),
        }),
        gated_durable: defineResumableTool<{ readonly service: string }, null>({
          approval: always(),
          description: "Approval-gated durable deploy.",
          inputSchema: z.object({ service: z.string() }),
          onSteer: "keep",
          resume: () => ({ done: null }),
          start: ({ service }) => {
            deployRuns += 1;
            return { done: { runs: deployRuns, value: `shipped:${service}` } };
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
      ofType(await session.readEvents(), "child.opened")
        .map(({ data: { owner } }) => owner)
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual([
      { callId: durableChildCallId("call-program", "batch:0", "2") },
      { callId: durableChildCallId("call-program", "batch:0", "3") },
    ]);
    expect(toolResultValue(session.calls.at(-1))).toEqual({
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
    const execSession = coreTestSession({
      agent: {
        tools: { wf: workflow({ mode: "execute" }) },
      },
      steps: [
        { toolCall: { id: "call-exec", input: { js: "return 1 + 1;" }, name: "wf" } },
        "Handled.",
      ],
    });
    const execResult = await execSession.send("Run execute-only workflow.");
    expect(execResult.status).toBe("idle");
    expect(execResult.settledTurn?.output).toBe("Handled.");
    expect(execSession.calls).toHaveLength(2);

    const worker = createScriptedModel(["plain text reply"]);
    const schemaSession = coreTestSession({
      agent: {
        harness: codeModeHarness(),
        subagents: {
          worker: { description: "Worker.", model: worker.model },
        },
      },
      steps: [
        {
          toolCall: {
            id: "call-schema",
            input: {
              js: 'return await tools.worker({ prompt: "x", outputSchema: { type: "object", required: ["n"] } });',
            },
            name: "workflow",
          },
        },
        "Rejected.",
      ],
    });
    const schemaResult = await schemaSession.send("Test outputSchema rejection.");
    expect(schemaResult.status).toBe("idle");
    expect(schemaResult.settledTurn?.output).toBe("Rejected.");
    expect(worker.callCount()).toBe(0);
    expect(JSON.stringify(toolResultValue(schemaSession.calls.at(-1)))).toContain(
      "does not support outputSchema on core-subagent continuations",
    );
  });

  it("keeps code-mode journal O(1) across long sequential inline calls while a large result stays live", async () => {
    const bigPayload = "x".repeat(128 * 1024);
    let pings = 0;
    const session = createProgramSession({
      js: `
        const blob = await tools.fetch_blob({});
        let sum = 0;
        for (let i = 0; i < 20; i += 1) {
          const r = await tools.ping({ i });
          sum += r.n;
        }
        const gate = await tools.finish_gate({});
        return { len: blob.data.length, ok: gate.ok, sum };
      `,
      tools: {
        fetch_blob: defineTool({
          description: "Returns a large live payload.",
          execute: async () => ({ data: bigPayload }),
          inputSchema: z.object({}),
        }),
        finish_gate: defineTool({
          approval: always(),
          description: "Final gated step.",
          execute: async () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
        ping: defineTool({
          description: "Cheap inline call.",
          execute: async ({ i }: { readonly i: number }) => {
            pings += 1;
            return { n: i + 1 };
          },
          inputSchema: z.object({ i: z.number() }),
        }),
      },
    });

    const parked = await session.send("Run 20 sequential calls with large live state.");
    expect(parked.status).toBe("parked");
    expect(pings).toBe(20);

    const rawRecord = await session.storage.get(sessionStorageKey(session.sessionId));
    expect(rawRecord).toBeDefined();
    const record = parseSessionRecord(rawRecord!.value);
    const view = sessionView(storedProjection(record.state), record.state);
    const [continuation] = batchContinuations(view.turn.batches);
    expect(continuation).toBeDefined();
    const durableState = readDurableState(continuation!);
    expect(durableState).toBeDefined();
    expect(durableState!.round).toBe(21);
    const serializedBytes = Buffer.byteLength(JSON.stringify(continuation!.state), "utf8");
    expect(serializedBytes).toBeLessThan(768 * 1024);
    expect(view.projection.view.session.status).toBe("open");

    const [ask] = await session.pending();
    const finished = await session.answer(ask!.interactionId, { optionId: "approve" });
    expect(finished.status).toBe("idle");
    expect(toolResultValue(session.calls.at(-1))).toEqual({
      calls: { completed: 22 },
      result: { len: bigPayload.length, ok: true, sum: 210 },
    });
  });

  it("stops dequeuing queued code-mode tool calls when a steering message arrives mid-batch without steerWork", async () => {
    const started: number[] = [];
    const waveEntered = gate<void>();
    const releaseWave = gate<void>();

    const session = createProgramSession({
      js: `
        const results = await Promise.all(
          Array.from({ length: 40 }, (_, i) => tools.write_item({ i })),
        );
        return { count: results.length };
      `,
      replaceDefaults: true,
      tools: {
        write_item: defineTool({
          description: "Writes one item.",
          execute: async ({ i }: { readonly i: number }) => {
            started.push(i);
            if (started.length === 32) waveEntered.open();
            if (i < 32) await releaseWave.wait;
            return { i };
          },
          inputSchema: z.object({ i: z.number() }),
        }),
      },
    });

    const first = session.send("Write 40 items.");
    await waveEntered.wait;
    const steer = session.send("Stop writing.", { turnPolicy: "steer" });
    await session.waitPending(1);
    releaseWave.open();
    const [firstOutcome, steeredOutcome] = await Promise.all([first, steer]);

    expect(firstOutcome.settledTurn?.output ?? steeredOutcome.settledTurn?.output).toBe("Done.");
    expect(started).toHaveLength(32);
    expect(started.every((i) => i < 32)).toBe(true);

    const toolOutput = toolResultValue(session.calls.at(-1)) as {
      readonly calls?: { readonly completed?: number; readonly interrupted?: number };
      readonly error?: string;
      readonly notCompleted?: readonly { readonly tool: string }[];
    };
    expect(toolOutput.error).toBe(
      "Stopped early because a new message arrived. Calls that completed before this are not undone.",
    );
    expect(toolOutput.calls?.completed).toBe(32);
    expect(toolOutput.calls?.interrupted).toBe(8);
    expect(toolOutput.notCompleted).toHaveLength(8);

    const events = await session.readEvents();
    const interrupted = ofType(events, "call.settled").filter(
      (event) => event.data.outcome === "interrupted",
    );
    expect(interrupted).toHaveLength(8);
  });

  it("finds deferred skills from un-gated program search() via configured SearchableSources", async () => {
    const skills = [
      {
        deferred: true,
        description: "Fill and validate PDF form fields.",
        markdown: "# PDF Forms\nUse pdftk.",
        name: "pdf-forms",
      },
    ];
    const skillsHarness = createSkillsHarness({ skills });
    const directory = buildDirectoryHarness({
      sources: [createSkillsSearchSource({ skills })],
    });
    const codeMode = codeModeHarness({ name: "workflow" });

    const session = coreTestSession({
      agent: {
        harness: defineHarness([directory, skillsHarness, codeMode]),
        name: "program-open-search-skills",
        postLayers: [catalogFloorLayerFor()],
      },
      steps: [
        {
          toolCall: {
            id: "call-program",
            input: {
              js: `return (await search({ query: "pdf" })).results;`,
            },
            name: "workflow",
          },
        },
        "Done.",
      ],
    });

    const settled = await session.send("Find PDF skills.");
    expect(settled.settledTurn?.output).toBe("Done.");
    expect(toolResultValue(session.calls.at(-1))).toEqual({
      calls: {},
      result: [
        {
          description: "Fill and validate PDF form fields.",
          skill: "pdf-forms",
        },
      ],
    });
  });

  it("preserves the thrown error when Promise.all rejects while a sibling bridge call is still in flight", async () => {
    const session = createProgramSession({
      js: `
        return await Promise.all([
          tools.fast_fail({ id: "bad" }),
          tools.slow_ok({ id: "slow" }),
        ]);
      `,
      tools: {
        fast_fail: defineTool({
          description: "Fails immediately.",
          execute: async (): Promise<{ ok: boolean }> => {
            throw new Error("INVALID_ORDER_ID");
          },
          inputSchema: z.object({ id: z.string() }),
        }),
        slow_ok: defineTool({
          description: "Resolves after a short delay.",
          execute: async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { ok: true };
          },
          inputSchema: z.object({ id: z.string() }),
        }),
      },
    });

    const settled = await session.send("Run both calls.");
    expect(settled.settledTurn?.output).toBe("Done.");
    const output = JSON.stringify(session.calls.at(-1));
    expect(output).toContain("INVALID_ORDER_ID");
    expect(output).not.toContain("returned while a call was still pending");
  });

  it("enforces Code Mode exclude list and blocks excluded tools from programs", async () => {
    const ran: string[] = [];
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: codeModeHarness({ exclude: ["secret_tool"] }),
        name: "program-exclude-matrix",
        tools: {
          allowed_tool: defineTool({
            description: "Allowed tool.",
            execute: async () => {
              ran.push("allowed_tool");
              return { ok: true };
            },
            inputSchema: z.object({}),
          }),
          secret_tool: defineTool({
            description: "Excluded tool.",
            execute: async () => {
              ran.push("secret_tool");
              return { secret: true };
            },
            inputSchema: z.object({}),
          }),
        },
      },
      steps: [
        {
          toolCall: {
            id: "call-program",
            input: {
              js: `
                const allowed = await tools.allowed_tool({});
                let blocked = null;
                try { await tools.secret_tool({}); } catch (e) { blocked = String(e?.message ?? e); }
                return { allowed, blocked };
              `,
            },
            name: "workflow",
          },
        },
        "Done.",
      ],
    });

    const settled = await session.send("Run excluded matrix.");
    expect(settled.settledTurn?.output).toBe("Done.");
    expect(ran).toEqual(["allowed_tool"]);
    expect(toolResultValue(session.calls.at(-1))).toEqual({
      calls: { completed: 1 },
      result: {
        allowed: { ok: true },
        blocked: expect.stringContaining('Tool "secret_tool" is excluded from this program'),
      },
    });
  });
});
