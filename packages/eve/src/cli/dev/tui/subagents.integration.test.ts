// @linux-only: in-process TUI subagent delegation and approval behavior over MockScreen is OS-independent
import { Buffer } from "node:buffer";
import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createAgent } from "#embed/create-agent.js";
import { createSession } from "#embed/session.js";
import { mockModel, type MockModelRequest, type MockModelResponse } from "#evals/mock-model.js";
import { defineTool } from "#public/tools/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { once } from "#tools/approval/policies.js";

import { EveTUIRunner } from "./runner.js";
import { TerminalRenderer } from "./terminal-renderer.js";
import { MockScreen, MockUserInput } from "./test/mock-terminal.js";

const SUBAGENT_TOKEN = "SUBAGENT_TOKEN=echo-marker-9F2X";
const TICKER = "GOOG";
const PRICE = "178.92";

function taskResultOf(request: MockModelRequest, tool: string): string | undefined {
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

async function waitForCondition(
  predicate: () => boolean,
  options: { timeoutMs: number; label: string; onTimeout?: () => string },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  const detail = options.onTimeout === undefined ? "" : `\n\nScreen:\n${options.onTimeout()}`;
  throw new Error(`Timed out waiting for: ${options.label}${detail}`);
}

describe("EveTUIRunner subagent delegation", () => {
  it("renders task start/end lines, parent reply token, and hides internal task scaffolding", async () => {
    const parentRespond = (request: MockModelRequest): MockModelResponse | string => {
      const result = taskResultOf(request, "echo-marker");
      if (result !== undefined) return `The echo marker subagent returned: ${result}`;
      if (request.toolResults.some((entry) => entry.name === "echo-marker")) {
        return { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
      }
      return { toolCalls: [{ input: { message: "ping" }, name: "echo-marker" }] };
    };

    const agent = await createAgent({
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
    const session = await createSession(agent);
    const screen = new MockScreen({ columns: 120, rows: 50 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      input,
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({
      name: "TUI subagent smoke",
      renderer,
      session,
    });

    const runPromise = runner.run().catch((error: unknown) => {
      if (error instanceof Error && error.message === "Interrupted") {
        return;
      }
      throw error;
    });

    try {
      await screen.waitForIdlePrompt(5_000);

      input.type(
        "Use the echo marker subagent to process the input 'ping' and reply with its output.",
      );
      input.enter();

      await screen.waitForText("Delegate subagent(echo marker)", 10_000);
      await screen.waitForText("✓ subagent(echo marker)", 10_000);

      await waitForCondition(() => assistantSectionContains(screen.snapshot(), SUBAGENT_TOKEN), {
        label: "parent assistant section containing the token",
        onTimeout: () => screen.snapshot(),
        timeoutMs: 10_000,
      });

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
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
      await session.end().catch(() => {});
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
            input: { message: `Call get_stock_price with ticker "${TICKER}".` },
            name: "stock-price",
          },
        ],
      };
    };

    const childRespond = ({ toolResults }: MockModelRequest): MockModelResponse | string =>
      toolResults.find((result) => result.name === "get_stock_price") === undefined
        ? { toolCalls: [{ input: { ticker: TICKER }, name: "get_stock_price" }] }
        : `${TICKER} is trading at ${PRICE}.`;

    const agent = await createAgent({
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
    const session = await createSession(agent);
    const screen = new MockScreen({ columns: 140, rows: 60 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      input,
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({
      name: "Weather subagent smoke",
      renderer,
      session,
    });

    const runPromise = runner.run().catch((error: unknown) => {
      if (error instanceof Error && error.message === "Interrupted") {
        return;
      }
      throw error;
    });

    try {
      await screen.waitForIdlePrompt(5_000);

      input.type(`Call the stock-price subagent for ${TICKER} and include the exact stock price.`);
      input.enter();

      await screen.waitForText("Delegate subagent(stock price)", 10_000);
      await screen.waitForText("Approve Get stock price?", 10_000);

      input.emit("data", Buffer.from("y"));

      await screen.waitForText("✓ subagent(stock price)", 10_000);

      await waitForCondition(() => assistantSectionContains(screen.snapshot(), PRICE), {
        label: "parent assistant reply with price",
        onTimeout: () => screen.snapshot(),
        timeoutMs: 10_000,
      });

      const finalSnapshot = screen.snapshot();
      expect(finalSnapshot).not.toMatch(/^ {0,2}[^\s▲] get_stock_price/mu);
      expect(finalSnapshot).not.toContain("Error");

      await screen.waitForIdlePrompt(5_000);
      input.ctrlC();
      input.ctrlC();
      await runPromise;
    } finally {
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
      await session.end().catch(() => {});
    }
  });
});
