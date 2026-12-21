import { sessionTables } from "#protocol/session-projection/session-view.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APICallError } from "@ai-sdk/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { memory, storage as kvStorage } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

describe("agent.run() headless durable execution", () => {
  it("validates structured output with a Zod schema, auto-retries plain text, resolves agent by session ID, and supports explicit session.end()", async () => {
    const TriageSchema = z.object({
      priority: z.enum(["low", "medium", "high"]),
      summary: z.string(),
      tags: z.array(z.string()),
    });

    const resolvedSessionIds: string[] = [];
    const scripted = createScriptedModel([
      "I think this is high priority.",
      {
        toolCall: {
          id: "reply-1",
          input: {
            priority: "high",
            summary: "Checkout API returning 500s",
            tags: ["checkout", "500"],
          },
          name: REPLY_TOOL_NAME,
        },
      },
    ]);

    const runtime = createAgent(
      (sessionId) => {
        resolvedSessionIds.push(sessionId);
        return {
          instructions: "Classify support tickets using the structured reply tool.",
          model: scripted.model,
          modelContextWindowTokens: 128_000,
        };
      },
      { storage: memory() },
    );

    try {
      const result = await runtime.run("Checkout is throwing 500 errors", {
        sessionId: "ticket-42",
        outputSchema: TriageSchema,
      });

      expect(result.sessionId).toBe("ticket-42");
      expect(result.status).toBe("completed");
      expect(result.interactions).toEqual([]);
      expect(result.data).toEqual({
        priority: "high",
        summary: "Checkout API returning 500s",
        tags: ["checkout", "500"],
      });
      expect(scripted.callCount()).toBe(2);
      expect(resolvedSessionIds).toEqual(["ticket-42"]);

      const ended = await runtime.session("ticket-42").end();
      await ended.result();
      const snap = await runtime.session("ticket-42").snapshot();
      expect(sessionTables(snap.view).session.status).toBe("ended");
    } finally {
      await runtime.close();
    }
  });

  it("replays idempotently with the same { sessionId, deliveryId } across restarts without double-running model or tools", async () => {
    const dbPath = join(mktemp("eve-run-idem-"), "sessions.db");
    let toolRuns = 0;
    let modelRuns = 0;

    const InvoiceSchema = z.object({
      amountCents: z.number().int(),
      invoiceId: z.string(),
    });

    const makeAgent = () =>
      ({
        instructions: "Charge invoice once and report structured receipt.",
        model: createScriptedModel(() => {
          modelRuns += 1;
          if (modelRuns === 1) {
            return {
              toolCall: { id: "chg-1", input: { amountCents: 2500 }, name: "charge_card" },
            };
          }
          return {
            toolCall: {
              id: "rep-1",
              input: { amountCents: 2500, invoiceId: "inv_99" },
              name: REPLY_TOOL_NAME,
            },
          };
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          charge_card: defineTool({
            description: "Charge customer once.",
            execute: async ({ amountCents }) => {
              toolRuns += 1;
              return { amountCents, invoiceId: "inv_99" };
            },
            inputSchema: z.object({ amountCents: z.number() }),
          }),
        },
      }) satisfies RuntimeAgentDefinition;

    const rt1 = createAgent(makeAgent(), { storage: kvStorage(createSqliteStorage(dbPath)) });
    const first = await rt1.run("Charge $25", {
      deliveryId: "idem-charge-1",
      sessionId: "billing-job-1",
      outputSchema: InvoiceSchema,
    });
    expect(first.status).toBe("completed");
    expect(first.deliveryId).toBe("idem-charge-1");
    expect(first.data).toEqual({ amountCents: 2500, invoiceId: "inv_99" });
    expect(toolRuns).toBe(1);
    expect(modelRuns).toBe(2);
    await (await rt1.session("billing-job-1").end()).result();
    await rt1.close();

    const rt2 = createAgent(makeAgent(), { storage: kvStorage(createSqliteStorage(dbPath)) });
    const replayed = await rt2.run("Charge $25", {
      deliveryId: "idem-charge-1",
      sessionId: "billing-job-1",
      outputSchema: InvoiceSchema,
    });
    expect(replayed).toEqual(first);
    expect(toolRuns).toBe(1);
    expect(modelRuns).toBe(2);
    await rt2.close();
  });

  it("recovers a mid-turn crashed worker on retry with the same { sessionId, deliveryId } without double-running committed tools", async () => {
    const dbPath = join(mktemp("eve-run-crash-"), "sessions.db");
    let clock = 1_000;
    let toolRuns = 0;
    let step2Started!: () => void;
    const step2Entered = new Promise<void>((resolve) => {
      step2Started = resolve;
    });
    let releaseHungWorker!: () => void;
    const hungWorkerGate = new Promise<void>((resolve) => {
      releaseHungWorker = resolve;
    });

    const makeTool = () =>
      defineTool({
        description: "Execute side effect once.",
        execute: async ({ job }: { readonly job: string }) => {
          toolRuns += 1;
          return { completed: job };
        },
        inputSchema: z.object({ job: z.string() }),
      });

    let worker1Step = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const rt1 = createAgent(
      {
        instructions: "Run tool then finish.",
        model: createScriptedModel(async () => {
          worker1Step += 1;
          if (worker1Step === 1) {
            return { toolCall: { id: "step-1", input: { job: "sync-db" }, name: "run_job" } };
          }
          step2Started();
          await hungWorkerGate;
          return "Stale worker reply.";
        }).model,
        modelContextWindowTokens: 128_000,
        tools: { run_job: makeTool() },
      },
      { storage: kvStorage(createSqliteStorage(dbPath), { leaseMs: 100 }) },
    );

    const callerAbort = new AbortController();
    const firstAttempt = rt1.run("Run sync-db", {
      deliveryId: "crash-del-1",
      sessionId: "crash-job-1",
      signal: callerAbort.signal,
    });

    await step2Entered;
    callerAbort.abort(new Error("Worker 1 timed out"));
    await expect(firstAttempt).rejects.toThrow("Worker 1 timed out");
    expect(toolRuns).toBe(1);

    clock += 500;

    const rt2 = createAgent(
      {
        instructions: "Run tool then finish.",
        model: createScriptedModel(["Recovered sync-db on worker 2."]).model,
        modelContextWindowTokens: 128_000,
        tools: { run_job: makeTool() },
      },
      { storage: kvStorage(createSqliteStorage(dbPath), { leaseMs: 100 }) },
    );

    try {
      const recovered = await rt2.run("Run sync-db", {
        deliveryId: "crash-del-1",
        sessionId: "crash-job-1",
      });
      expect(recovered.status).toBe("completed");
      expect(recovered.deliveryId).toBe("crash-del-1");
      expect(recovered.reply).toBe("Recovered sync-db on worker 2.");
      expect(toolRuns).toBe(1);
    } finally {
      releaseHungWorker();
      await rt2.close();
      await rt1.close();
      nowSpy.mockRestore();
    }
  });

  it("recovers automatically from transient retryable model errors and works identically on vercel()", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "eve-run-world-"));
    dirs.push(dataDir);

    let attempts = 0;
    const model = createScriptedModel(() => {
      attempts += 1;
      if (attempts === 1) {
        return {
          error: new APICallError({
            isRetryable: true,
            message: "Temporary 503 upstream overload",
            requestBodyValues: {},
            statusCode: 503,
            url: "https://example.invalid/v1/chat",
          }),
        };
      }
      return "Recovered after transient upstream error.";
    }).model;

    const runtime = createAgent(
      {
        instructions: "Summarize cleanly.",
        model,
        modelContextWindowTokens: 128_000,
      },
      { storage: vercel({ dataDir }) },
    );

    try {
      const result = await runtime.run("Generate weekly report", {
        deliveryId: "report-del-1",
        sessionId: "weekly-report-1",
      });
      expect(result.status).toBe("completed");
      expect(result.reply).toBe("Recovered after transient upstream error.");
      expect(attempts).toBe(2);

      const replayed = await runtime.run("Generate weekly report", {
        deliveryId: "report-del-1",
        sessionId: "weekly-report-1",
      });
      expect(replayed.status).toBe("completed");
      expect(replayed.reply).toBe("Recovered after transient upstream error.");
      expect(attempts).toBe(2);
    } finally {
      await runtime.close();
    }
  });

  it("enforces spend-cap limits.sessionUsage in headless and interactive modes", async () => {
    const makeLimitedAgent = (calls: { count: number }) =>
      ({
        instructions: "Use tool then reply.",
        limits: {
          sessionUsage: ({ window }) => window.inputTokens >= 50,
        },
        model: createScriptedModel(() => {
          calls.count += 1;
          if (calls.count === 1) {
            return {
              toolCall: { id: "t-1", input: { q: "step 1" }, name: "lookup" },
              usage: { inputTokens: 80, outputTokens: 20 },
            };
          }
          return "Should not be reached past spend cap.";
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          lookup: defineTool({
            description: "Lookup data.",
            execute: async ({ q }) => ({ result: q }),
            inputSchema: z.object({ q: z.string() }),
          }),
        },
      }) satisfies RuntimeAgentDefinition;

    const headlessCalls = { count: 0 };
    const headlessRt = createAgent(makeLimitedAgent(headlessCalls), {
      capabilities: { requestInput: false },
      storage: memory(),
    });
    try {
      const result = await headlessRt.run("Run capped job", { sessionId: "cap-headless" });
      expect(result.status).toBe("failed");
      expect(result.error).toBeDefined();
      expect(headlessCalls.count).toBe(1);
    } finally {
      await headlessRt.close();
    }

    const interactiveCalls = { count: 0 };
    const interactiveRt = createAgent(makeLimitedAgent(interactiveCalls), {
      capabilities: { requestInput: true },
      storage: memory(),
    });
    try {
      const result = await interactiveRt.run("Run interactive capped job", {
        sessionId: "cap-interactive",
      });
      expect(result.status).toBe("awaiting-input");
      expect(result.interactions).toHaveLength(1);
      expect(result.interactions[0]!.request.kind).toBe("budget");
      expect(interactiveCalls.count).toBe(1);

      const snap = await interactiveRt.session("cap-interactive").snapshot();
      expect(sessionTables(snap.view).session.status).not.toBe("ended");
    } finally {
      await interactiveRt.close();
    }
  });
});
