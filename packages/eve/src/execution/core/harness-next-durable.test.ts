import { expect, it } from "vitest";
import { z } from "zod";

import { createResumableToolDriver, defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { runCoreTurn } from "#testing/scripted-model.js";
import { defineHarness } from "#public/experimental/harness/index.js";
import { ALICE, coreTestSession } from "#testing/core-session.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

it.each(["approve", "deny"] as const)(
  "dispatches a dependent write in a separate batch only after approval (%s)",
  async (optionId) => {
    const batches: string[][] = [];
    const writes: string[] = [];
    const write = (name: string) => () => {
      writes.push(name);
      return { written: name };
    };
    const session = coreTestSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          next(ctx, below) {
            if (ctx.reason === "input") return { call: [{ tool: "sensitive_write" }] };
            if (ctx.calls.some((call) => call.tool === "safe_write")) return { settle: "Updated." };
            const sensitive = ctx.calls.find((call) => call.tool === "sensitive_write");
            if (sensitive?.status === "completed") return { call: [{ tool: "safe_write" }] };
            if (sensitive?.status === "denied") return { settle: "Not updated." };
            return below();
          },
          scheduleToolCalls: (_ctx, calls) => {
            batches.push(calls.map((call) => call.toolName));
            return calls.map(() => ({ lock: "workspace" }));
          },
        }),
        tools: {
          sensitive_write: defineTool({
            approval: always(),
            description: "Update a protected record.",
            execute: write("sensitive"),
            inputSchema: z.object({}),
          }),
          safe_write: defineTool({
            description: "Update a draft record.",
            execute: write("safe"),
            inputSchema: z.object({}),
          }),
        },
      },
    });
    expect((await session.send("Update the records.", { auth: ALICE })).status).toBe("parked");
    const [approval] = await session.pending();
    expect(batches).toEqual([["sensitive_write"]]);
    expect(writes).toEqual([]);

    expect(
      (await session.answer(approval!.interactionId, { optionId }, { auth: ALICE })).status,
    ).toBe("idle");
    if (optionId === "approve") {
      expect(batches).toEqual([["sensitive_write"], ["safe_write"]]);
      expect(writes).toEqual(["sensitive", "safe"]);
    } else {
      expect(batches).toEqual([["sensitive_write"]]);
      expect(writes).toEqual([]);
    }
  },
);

it.each(["model", "harness"] as const)(
  "uses the durable driver when the %s calls a builtin durable tool",
  async (proposer) => {
    const message = "Check Alice's order status.";
    const executions: string[] = [];
    const { calls, result } = await runCoreTurn({
      agent: {
        harness: {
          replace: defineHarness({
            next: (ctx, below) =>
              proposer === "harness" && ctx.reason === "input"
                ? { call: [{ tool: "order_status" }] }
                : below(),
          }),
        },
        tools: {
          order_status: defineResumableTool({
            description: "Look up the current order status.",
            inputSchema: z.object({}),
          }),
        },
      },
      message,
      session: {
        continuations: [
          createResumableToolDriver({
            order_status: {
              resume: () => ({ done: { status: "shipped" } }),
              start: () => {
                executions.push("durable");
                return { done: { status: "shipped" } };
              },
            },
          }),
        ],
      },
      steps:
        proposer === "model"
          ? [{ toolCall: { input: {}, name: "order_status" } }, "Alice's order has shipped."]
          : ["Alice's order has shipped."],
    });

    expect(executions).toEqual(["durable"]);
    expect(result.settledTurn?.output).toBe("Alice's order has shipped.");
    const prompt = calls.at(-1)?.prompt ?? [];
    const userMessages = prompt.flatMap((entry) => (entry.role === "user" ? entry.content : []));
    expect(
      userMessages.filter((part) => part.type === "text" && part.text === message),
    ).toHaveLength(1);
    expect(prompt.findIndex((entry) => entry.role === "user")).toBeLessThan(
      prompt.findIndex((entry) => entry.role === "tool"),
    );
  },
);

it("sends a harness message after the turn input that prompted it", async () => {
  const message = "Book Bob a meeting with Alice.";
  const note = "Check both calendars before booking.";
  const { calls, result } = await runCoreTurn({
    agent: {
      harness: {
        replace: defineHarness({
          next: (ctx, below) => (ctx.reason === "input" ? { model: { message: note } } : below()),
        }),
      },
    },
    message,
    steps: ["Booked for Tuesday."],
  });

  expect(result.settledTurn?.output).toBe("Booked for Tuesday.");
  const texts = (calls[0]?.prompt ?? []).flatMap((entry) =>
    entry.role === "user"
      ? entry.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );
  expect(texts.filter((text) => text === message || text.includes(note))).toEqual([
    message,
    expect.stringContaining(note),
  ]);
});

it("does not replay reason: input on subsequent tool-loop model steps", async () => {
  const reasons: string[] = [];
  const note = "Initial policy guidance.";
  const { calls, result } = await runCoreTurn({
    agent: {
      harness: {
        replace: defineHarness({
          next: (ctx, below) => {
            reasons.push(ctx.reason);
            return ctx.reason === "input" ? { model: { message: note } } : below();
          },
        }),
      },
      tools: {
        lookup: defineTool({
          description: "Look up a policy.",
          execute: () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
      },
    },
    message: "Check policy.",
    steps: [{ toolCall: { input: {}, name: "lookup" } }, "Policy verified."],
  });

  expect(result.settledTurn?.output).toBe("Policy verified.");
  expect(reasons).toEqual(["input", "model", "model"]);
  const userTexts = (calls.at(-1)?.prompt ?? []).flatMap((entry) =>
    entry.role === "user"
      ? entry.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );
  expect(userTexts.filter((text) => text.includes(note))).toHaveLength(1);
});

it("does not replay reason: call on subsequent tool-loop model steps", async () => {
  const reasons: string[] = [];
  const { result } = await runCoreTurn({
    agent: {
      harness: {
        replace: defineHarness({
          next: (ctx, below) => {
            reasons.push(ctx.reason);
            return ctx.reason === "input" ? { call: [{ input: {}, tool: "prefetch" }] } : below();
          },
        }),
      },
      tools: {
        lookup: defineTool({
          description: "Look up details.",
          execute: () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
        prefetch: defineTool({
          description: "Prefetch context.",
          execute: () => ({ loaded: true }),
          inputSchema: z.object({}),
        }),
      },
    },
    message: "Summarize account.",
    steps: [{ toolCall: { input: {}, name: "lookup" } }, "Account summarized."],
  });

  expect(result.settledTurn?.output).toBe("Account summarized.");
  expect(reasons).toEqual(["input", "call", "model", "model"]);
});
