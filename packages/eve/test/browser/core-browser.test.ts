import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright-core";
import { expect, it } from "vitest";

import { buildCoreBrowserBundle } from "#testing/core-browser-bundle.js";

declare const window: { readonly __coreResult: Promise<unknown> };

it("runs bundled @eve/core end to end inside real Chromium with tools, approvals, durable sleep, and subagents", async () => {
  const bundle = await buildCoreBrowserBundle();
  expect(bundle.imports).toEqual([]);

  const html = `<!doctype html><html><body><script type="module">
import * as core from "/core.mjs";

function makeModel(responder) {
  let calls = 0;
  return {
    specificationVersion: "v3",
    provider: "browser-test",
    modelId: "browser-scripted",
    supportedUrls: {},
    async doGenerate() { throw new Error("unused"); },
    async doStream(options) {
      const turn = responder(options, calls++);
      const chunks = [];
      if (turn.toolCall) {
        chunks.push({
          type: "tool-call",
          toolCallId: turn.toolCall.id,
          toolName: turn.toolCall.name,
          input: JSON.stringify(turn.toolCall.input),
        });
      } else {
        chunks.push({ id: "t1", type: "text-start" });
        chunks.push({ delta: turn.text, id: "t1", type: "text-delta" });
        chunks.push({ id: "t1", type: "text-end" });
      }
      chunks.push({
        type: "finish",
        finishReason: { raw: "stop", unified: turn.toolCall ? "tool-calls" : "stop" },
        usage: {
          inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 5, total: 5 },
          outputTokens: { reasoning: 0, text: 3, total: 3 },
        },
      });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
          },
        }),
      };
    },
  };
}

async function runBrowserProof() {
  let clock = 1000;
  let stepRuns = 0;
  let shipRuns = 0;
  let quoteCalls = 0;

  const sleepTool = core.defineBuiltinDurableTool({
    description: "Sleep briefly.",
    inputSchema: { type: "object", properties: { ms: { type: "number" } }, required: ["ms"] },
    run: async (input, ctx) => {
      const token = await ctx.step("prep", async () => {
        stepRuns += 1;
        return "ready";
      });
      await ctx.sleep(input.ms);
      return { token };
    },
  });

  const workerModel = makeModel(() => ({ text: "worker-ok" }));
  const parentModel = makeModel((_opts, i) => {
    if (i === 0) return { toolCall: { id: "q1", name: "quote", input: { qty: "bad" } } };
    if (i === 1) return { toolCall: { id: "q2", name: "quote", input: { qty: 3 } } };
    if (i === 2) return { toolCall: { id: "s1", name: "nap", input: { ms: 2000 } } };
    if (i === 3) return { toolCall: { id: "p1", name: "ship", input: { env: "prod" } } };
    if (i === 4) return { toolCall: { id: "a1", name: "agent", input: { target: "worker", prompt: "hi" } } };
    return { text: "browser-complete" };
  });

  const session = core.createCoreSession({
    agent: {
      harness: core.defineHarness({
        instructions: async (_ctx, below) => [...(await below()), "Browser layer."],
      }),
      instructions: "Browser agent.",
      model: parentModel,
      modelContextWindowTokens: 128000,
      name: "browser-agent",
      subagents: {
        worker: {
          description: "Browser worker.",
          model: workerModel,
          modelContextWindowTokens: 128000,
        },
      },
      tools: {
        nap: sleepTool,
        quote: core.defineTool({
          description: "Quote qty.",
          inputSchema: { type: "object", properties: { qty: { type: "integer" } }, required: ["qty"] },
          execute: async ({ qty }) => {
            quoteCalls += 1;
            return { qty };
          },
        }),
        ship: core.defineTool({
          approval: () => "user-approval",
          description: "Ship env.",
          inputSchema: { type: "object", properties: { env: { type: "string" } }, required: ["env"] },
          execute: async ({ env }) => {
            shipRuns += 1;
            return { env };
          },
        }),
      },
    },
    now: () => clock,
    storage: core.memory(),
  });

  const sleeping = await session.send("Run all browser capabilities.");
  if (sleeping.status !== "parked" || sleeping.wakeAt === undefined) {
    throw new Error("Expected parked sleep state: " + JSON.stringify(sleeping));
  }
  clock += 3000;
  const awaitingApproval = await session.wake();
  const pending = await session.pending();
  if (pending.length !== 1) throw new Error("Expected 1 pending approval.");
  const done = await session.answer(pending[0].interactionId, { optionId: "approve" });
  const events = [];
  for await (const event of session.stream({ follow: false })) events.push(event.type);
  session.close();

  return {
    output: done.settledTurn?.output,
    quoteCalls,
    shipRuns,
    stepRuns,
    eventCount: events.length,
    hasTurnSettled: events.includes("turn.settled"),
  };
}

window.__coreResult = runBrowserProof();
</script></body></html>`;

  const server = createServer((req, res) => {
    if (req.url === "/core.mjs") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(bundle.code);
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    const result = await page.evaluate(() => window.__coreResult);
    expect(errors).toEqual([]);
    expect(result).toMatchObject({
      hasTurnSettled: true,
      output: "browser-complete",
      quoteCalls: 1,
      shipRuns: 1,
      stepRuns: 1,
    });
  } finally {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
