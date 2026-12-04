import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createPromptCommandHandler } from "./prompt-command-handler.js";
import { promptCommandsFor } from "./prompt-commands.js";
import { EveTUIRunner } from "./runner.js";
import { TerminalRenderer } from "./terminal-renderer.js";
import { MockScreen, MockUserInput } from "./test/mock-terminal.js";
import { createStubSessionHandle } from "./test/stub-session.js";

const TRACE_ONE = "1".repeat(32);
const TRACE_TWO = "2".repeat(32);
const SYSTEM_PROMPT_TAIL = "END-OF-SYSTEM-PROMPT-MARKER";
const SYSTEM_PROMPT = `${"smoke system prompt guidance. ".repeat(24)}${SYSTEM_PROMPT_TAIL}`;

interface SegmentInput {
  readonly spanId: string;
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly parentSpanId?: string;
  readonly attributes?: Record<string, string | number>;
}

async function writeSegment(appRoot: string, traceId: string, value: SegmentInput): Promise<void> {
  const directory = join(appRoot, ".eve", "traces", "v1", traceId, "segments");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, `${value.spanId}.otlp.json`),
    JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              scope: { name: "eve.agent" },
              spans: [
                {
                  attributes: Object.entries(value.attributes ?? {}).map(([key, attribute]) => ({
                    key,
                    value:
                      typeof attribute === "number"
                        ? { intValue: attribute }
                        : { stringValue: attribute },
                  })),
                  endTimeUnixNano: String(value.end * 1_000_000),
                  name: value.name,
                  parentSpanId: value.parentSpanId,
                  spanId: value.spanId,
                  startTimeUnixNano: String(value.start * 1_000_000),
                  status: { code: 0 },
                  traceId,
                },
              ],
            },
          ],
        },
      ],
    }),
  );
}

async function waitForAbsence(screen: MockScreen, text: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!screen.snapshot().includes(text)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Text did not leave the screen: ${text}\n\nScreen:\n${screen.snapshot()}`);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function bootTracesRunner(appRoot: string, name: string) {
  const session = createStubSessionHandle();
  const screen = new MockScreen({ columns: 110, rows: 40 });
  const input = new MockUserInput();
  const availablePromptCommands = promptCommandsFor("local");
  const renderer = new TerminalRenderer({
    availablePromptCommands,
    input,
    output: screen,
    unicode: true,
  });
  const runner = new EveTUIRunner({
    appRoot,
    availablePromptCommands,
    name,
    promptCommandHandler: createPromptCommandHandler({
      target: { kind: "local", serverUrl: "http://127.0.0.1:0", workspaceRoot: appRoot },
    }),
    renderer,
    session,
  });
  return { input, runPromise: runner.run(), screen, session };
}

describe("EveTUIRunner /traces viewer", () => {
  it("renders conversation cards, card expansion, mouse selection, details drawer, subagent lineage, trace cycling, and empty state", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "eve-tui-traces-"));
    const main = bootTracesRunner(appRoot, "TUI traces");

    try {
      const sessionRoot = "9".repeat(16);
      const turn = "a".repeat(16);
      const delivery = "0".repeat(16);
      const step = "b".repeat(16);
      const model = "c".repeat(16);
      const action = "e".repeat(16);
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "agent.name": "smoke-agent",
          "gen_ai.conversation.id": "session-smoke",
        },
        end: 900,
        name: "agent.session",
        spanId: sessionRoot,
        start: 900,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "agent.name": "smoke-agent",
          "agent.turn.id": "turn_0",
          "gen_ai.conversation.id": "session-smoke",
        },
        end: 1_000,
        name: "agent.turn",
        parentSpanId: sessionRoot,
        spanId: turn,
        start: 1_000,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "agent.channel.delivery.input": JSON.stringify({ message: "smoke prompt" }),
          "agent.turn.id": "turn_0",
        },
        end: 1_000,
        name: "agent.channel.delivery",
        parentSpanId: sessionRoot,
        spanId: delivery,
        start: 1_000,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: { "agent.step.index": 0 },
        end: 9_000,
        name: "agent.step",
        parentSpanId: turn,
        spanId: step,
        start: 1_500,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "ai.response.text": "smoke reply",
          "gen_ai.request.model": "smoke-model-v1",
          "gen_ai.system_instructions": JSON.stringify([{ content: SYSTEM_PROMPT, type: "text" }]),
        },
        end: 5_000,
        name: "ai.streamText.doStream",
        parentSpanId: step,
        spanId: model,
        start: 2_000,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "agent.action.kind": "tool",
          "agent.action.name": "get_weather",
          "gen_ai.tool.call.arguments": '{"city":"San Francisco"}',
          "gen_ai.tool.call.result": '{"temperature":72}',
        },
        end: 6_300,
        name: "agent.action",
        parentSpanId: turn,
        spanId: action,
        start: 6_000,
      });
      const subagentAction = "d".repeat(16);
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "agent.action.kind": "subagent-call",
          "agent.action.name": "echo",
          "agent.turn.id": "turn_0",
          "gen_ai.tool.call.id": "call-1",
        },
        end: 7_000,
        name: "agent.action",
        parentSpanId: turn,
        spanId: subagentAction,
        start: 6_500,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "agent.turn.id": "turn_child",
          "gen_ai.conversation.id": "child-session",
        },
        end: 7_000,
        name: "agent.turn",
        parentSpanId: subagentAction,
        spanId: "8".repeat(16),
        start: 7_000,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "agent.channel.delivery.input": JSON.stringify({ message: "delegated task" }),
          "agent.turn.id": "turn_child",
        },
        end: 7_000,
        name: "agent.channel.delivery",
        parentSpanId: sessionRoot,
        spanId: "5".repeat(16),
        start: 7_000,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: { "agent.step.index": 0 },
        end: 8_000,
        name: "agent.step",
        parentSpanId: "8".repeat(16),
        spanId: "7".repeat(16),
        start: 7_100,
      });
      await writeSegment(appRoot, TRACE_ONE, {
        attributes: {
          "ai.response.text": "delegated reply",
          "gen_ai.request.model": "smoke-model-v1",
        },
        end: 7_900,
        name: "ai.streamText.doStream",
        parentSpanId: "7".repeat(16),
        spanId: "6".repeat(16),
        start: 7_200,
      });
      await writeSegment(appRoot, TRACE_TWO, {
        attributes: { "gen_ai.conversation.id": "older-session" },
        end: 900,
        name: "agent.turn",
        spanId: "d".repeat(16),
        start: 500,
      });
      const now = new Date();
      await utimes(join(appRoot, ".eve", "traces", "v1", TRACE_ONE, "segments"), now, now);
      const older = new Date(now.getTime() - 60_000);
      await utimes(join(appRoot, ".eve", "traces", "v1", TRACE_TWO, "segments"), older, older);

      await main.screen.waitForIdlePrompt(5_000);
      main.input.type("/traces");
      main.input.enter();

      await main.screen.waitForText("smoke prompt", 5_000);
      await main.screen.waitForText("smoke reply", 5_000);
      await main.screen.waitForText("get_weather", 5_000);
      expect(main.screen.snapshot()).not.toContain("❯");

      await main.screen.waitForText("Click to expand", 5_000);
      expect(main.screen.snapshot()).not.toContain(SYSTEM_PROMPT_TAIL);

      main.input.right();
      await main.screen.waitForText(SYSTEM_PROMPT_TAIL, 5_000);
      await main.screen.waitForText("Click to collapse", 5_000);
      main.input.left();
      await main.screen.waitForText("Click to expand", 5_000);
      expect(main.screen.snapshot()).not.toContain(SYSTEM_PROMPT_TAIL);

      main.input.send("\x1b[<0;10;4M");
      main.input.send("\x1b[<0;10;4m");
      await main.screen.waitForText(SYSTEM_PROMPT_TAIL, 5_000);
      main.input.left();
      await main.screen.waitForText("Click to expand", 5_000);

      main.input.send("\x1b[<0;3;5M");
      main.input.send("\x1b[<32;30;5M");
      main.input.send("\x1b[<0;30;5m");
      await main.screen.waitForText("Copied to clipboard", 5_000);

      main.input.down();
      main.input.down();
      main.input.down();
      main.input.enter();
      await main.screen.waitForText("status", 5_000);
      await main.screen.waitForText("duration", 5_000);
      await main.screen.waitForText("agent.action.name", 5_000);
      expect(main.screen.snapshot()).toContain('"city"');
      expect(main.screen.snapshot()).not.toContain("gen_ai.tool.call.arguments");

      main.input.send("\x1b");
      await waitForAbsence(main.screen, "agent.action.name", 5_000);

      main.input.send("\x1b[F");
      await main.screen.waitForText("subagent:echo", 5_000);
      await main.screen.waitForText("delegated reply", 5_000);
      main.input.send("\x1b[H");
      await main.screen.waitForText("Click to expand", 5_000);

      main.input.type("[");
      await main.screen.waitForText("older-se", 5_000);
      await main.screen.waitForText("No conversation content", 5_000);
      expect(main.screen.snapshot()).toContain("[2/2]");

      main.input.send("\x1b");
      await main.screen.waitForIdlePrompt(5_000);
      expect(main.screen.snapshot()).not.toContain("Click to expand");

      const emptyRoot = await mkdtemp(join(tmpdir(), "eve-tui-traces-empty-"));
      try {
        const empty = bootTracesRunner(emptyRoot, "TUI traces empty");
        try {
          await empty.screen.waitForIdlePrompt(5_000);
          empty.input.type("/traces");
          empty.input.enter();
          await empty.screen.waitForText("No local traces yet.", 5_000);
          empty.input.type("q");
          await empty.screen.waitForIdlePrompt(5_000);
          empty.input.type("/exit");
          empty.input.enter();
          await withTimeout(empty.runPromise, 5_000, "empty /exit did not terminate");
        } finally {
          empty.input.ctrlC();
          empty.input.ctrlC();
          await empty.runPromise.catch(() => {});
          empty.session.close();
        }
      } finally {
        await rm(emptyRoot, { force: true, recursive: true });
      }

      main.input.type("/exit");
      main.input.enter();
      await withTimeout(main.runPromise, 5_000, "/exit did not terminate the runner");
    } finally {
      main.input.type("q");
      await main.screen.waitForIdlePrompt(1_000).catch(() => {});
      main.input.ctrlC();
      main.input.ctrlC();
      await main.runPromise.catch(() => {});
      main.session.close();
      await rm(appRoot, { force: true, recursive: true });
    }
  });
});
