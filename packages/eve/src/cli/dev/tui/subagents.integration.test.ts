// @linux-only: in-process TUI subagent delegation and approval behavior over MockScreen is OS-independent
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createAgent } from "#hosts/runtime/server-runtime.js";
import { mockModel, type MockModelRequest, type MockModelResponse } from "#evals/mock-model.js";
import { startTuiRunner, waitForScreenCondition } from "#testing/process-cli/tui-runner-harness.js";
import { defineTool } from "#public/tools/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { once } from "#tools/approval/policies.js";

const SUBAGENT_TOKEN = "SUBAGENT_TOKEN=echo-marker-9F2X";
const TICKER = "GOOG";
const PRICE = "178.92";

function taskResultOf(request: MockModelRequest, tool: string): string | undefined {
  for (const entry of [...request.toolResults].reverse()) {
    if (entry.name === "eve__task_wait") {
      const serialized =
        typeof entry.output === "string" ? entry.output : JSON.stringify(entry.output);
      if (serialized.includes(tool) || serialized.length > 0) return serialized;
    }
  }
  const pattern = new RegExp(`<task_result [^>]*tool="${tool}"[^>]*>([\\s\\S]*?)</task_result>`);
  for (const message of [...request.messages].reverse()) {
    if (message.role !== "user") continue;
    const body = message.text.match(pattern)?.[1];
    if (body !== undefined) return body;
  }
  return undefined;
}

function assistantSectionContains(snapshot: string, needle: string): boolean {
  const lines = snapshot.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || !line.startsWith("▲ ")) continue;
    let body = line.slice(2);
    for (let next = index + 1; next < lines.length; next += 1) {
      const continuation = lines[next];
      if (continuation === undefined || !continuation.startsWith("  ")) break;
      body += `\n${continuation}`;
    }
    if (body.includes(needle)) return true;
  }
  return false;
}

describe("EveTUIRunner subagent delegation", () => {
  it("renders task start/end lines, parent reply token, and hides internal task scaffolding", async () => {
    const parentRespond = (request: MockModelRequest): MockModelResponse | string => {
      const result = taskResultOf(request, "echo-marker");
      if (result !== undefined) return `The echo marker subagent returned: ${result}`;
      if (request.toolResults.some((entry) => entry.name === "echo-marker")) {
        return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
      }
      return { toolCalls: [{ input: { background: true, prompt: "ping" }, name: "echo-marker" }] };
    };

    const agent = createAgent({
      defaultTools: false,
      model: mockModel(parentRespond),
      modelContextWindowTokens: 1_000_000,
      name: "tui-subagent-parent",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        "echo-marker": {
          defaultTools: false,
          description: "Echo subagent returning a fixed marker token.",
          model: mockModel(SUBAGENT_TOKEN),
          modelContextWindowTokens: 1_000_000,
          sandbox: JustBashSandbox.environment(),
        },
      },
    });
    const session = agent.session("tui-subagent-echo");
    const { input, runPromise, screen, stop } = await startTuiRunner({
      columns: 120,
      rows: 50,
      runner: {
        name: "TUI subagent smoke",
        session,
      },
    });

    try {
      input.type(
        "Use the echo marker subagent to process the input 'ping' and reply with its output.",
      );
      input.enter();

      await screen.waitForText("Delegate subagent(echo marker)", 10_000);
      await screen.waitForText("✓ subagent(echo marker)", 10_000);

      await waitForScreenCondition(
        screen,
        () => assistantSectionContains(screen.snapshot(), SUBAGENT_TOKEN),
        { label: "parent assistant section containing the token", timeoutMs: 10_000 },
      );

      const finalSnapshot = screen.snapshot();
      for (const internal of ["eve__task_wait", "eve__task_cancel", "<task_result"]) {
        expect(finalSnapshot).not.toContain(internal);
      }
      expect(finalSnapshot).not.toContain("Error");

      await screen.waitForIdlePrompt(5_000);
      input.ctrlC();
      input.ctrlC();
      await runPromise;
    } finally {
      await stop();
      await session
        .end()
        .then((delivery) => delivery.result())
        .catch(() => {});
      await agent.close();
    }
  });

  it("relays child tool approval through the parent TUI without rendering a parent-level tool row", async () => {
    const getStockPrice = defineTool({
      approval: once(),
      description: "Get the current stock price for a ticker symbol.",
      execute: async (input) => ({
        change: -0.43,
        changePercent: "-0.24%",
        currency: "USD",
        price: 178.92,
        ticker: input.ticker.toUpperCase(),
      }),
      inputSchema: z.object({
        ticker: z.string().describe("Stock ticker symbol"),
      }),
    });

    const parentRespond = (request: MockModelRequest): MockModelResponse | string => {
      const quote = taskResultOf(request, "stock-price");
      if (quote !== undefined) return `The stock-price subagent returned: ${quote}`;
      if (request.toolResults.some((entry) => entry.name === "stock-price")) {
        return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
      }
      return {
        toolCalls: [
          {
            input: {
              background: true,
              prompt: `Call get_stock_price with ticker "${TICKER}".`,
            },
            name: "stock-price",
          },
        ],
      };
    };

    const childRespond = ({ toolResults }: MockModelRequest): MockModelResponse | string =>
      toolResults.find((result) => result.name === "get_stock_price") === undefined
        ? { toolCalls: [{ input: { ticker: TICKER }, name: "get_stock_price" }] }
        : `${TICKER} is trading at ${PRICE}.`;

    const agent = createAgent({
      defaultTools: false,
      model: mockModel(parentRespond),
      modelContextWindowTokens: 1_000_000,
      name: "tui-subagent-hitl-parent",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        "stock-price": {
          defaultTools: false,
          description: "Look up the current stock price for a given ticker symbol.",
          model: mockModel(childRespond),
          modelContextWindowTokens: 1_000_000,
          sandbox: JustBashSandbox.environment(),
          tools: {
            get_stock_price: getStockPrice,
          },
        },
      },
    });
    const session = agent.session("tui-subagent-hitl");
    const { input, runPromise, screen, stop } = await startTuiRunner({
      columns: 140,
      rows: 60,
      runner: {
        name: "Subagent approval smoke",
        session,
      },
    });

    try {
      input.type(`Call the stock-price subagent for ${TICKER} and include the exact stock price.`);
      input.enter();

      await screen.waitForText("Delegate subagent(stock price)", 10_000);
      await screen.waitForText("Approve Get stock price?", 10_000);

      input.type("y");

      await screen.waitForText("✓ subagent(stock price)", 10_000);

      await waitForScreenCondition(
        screen,
        () => assistantSectionContains(screen.snapshot(), PRICE),
        { label: "parent assistant reply with price", timeoutMs: 10_000 },
      );

      const finalSnapshot = screen.snapshot();
      expect(finalSnapshot).not.toMatch(/^ {0,2}[^\s▲] get_stock_price/mu);
      expect(finalSnapshot).not.toContain("Error");

      await screen.waitForIdlePrompt(5_000);
      input.ctrlC();
      input.ctrlC();
      await runPromise;
    } finally {
      await stop();
      await session
        .end()
        .then((delivery) => delivery.result())
        .catch(() => {});
      await agent.close();
    }
  });
});
