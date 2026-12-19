import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { Experimental_DecisionMockModelV4, MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { workflowStepHost } from "#testing/session-host/in-process-host.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

import { auto } from "./auto.js";

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

function scriptedModel(name: string, modelId: string, log: string[]) {
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }: { prompt: LanguageModelV4Prompt }) => {
        log.push(`call:${name}`);
        return prompt.at(-1)?.role === "tool"
          ? textStreamResult(`Done by ${name}.`)
          : toolCallStreamResult({
              input: "{}",
              toolCallId: `call-${log.length}`,
              toolName: "lookup",
            });
      },
      modelId,
      provider: "openai",
    }),
  );
}

async function until(log: readonly string[], entry: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (log.filter((value) => value === entry).length < count) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${count}× "${entry}". Log: ${log.join(", ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function nextUntil(
  reader: ReadableStreamDefaultReader<SessionStreamEvent>,
  matches: (event: SessionStreamEvent) => boolean,
): Promise<SessionStreamEvent[]> {
  const collected: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    collected.push(next.value);
    if (matches(next.value)) return collected;
  }
  throw new Error("Session stream closed before expected event.");
}

async function runTwoTurns(): Promise<{ readonly log: string[]; readonly decisions: string[] }> {
  const log: string[] = [];
  const decisions: string[] = [];
  const decider = new Experimental_DecisionMockModelV4({
    doDecide: async ({ state }) => {
      const serialized = JSON.stringify(state);
      decisions.push(serialized);
      const part = state[0];
      const routing = (part?.type === "json" ? part.value : undefined) as
        | { readonly messages: readonly { readonly text: string }[] }
        | undefined;
      const latest = routing?.messages.at(-1)?.text ?? "";
      return {
        answers: {
          route: { choice: latest.includes("difficult") ? "large" : "small", type: "choice" },
        },
        usage: { inputTokens: 1, outputTokens: 1 },
        warnings: [],
      };
    },
    modelId: "decider",
  });
  const agent = await createAgent({
    appRoot: "/virtual/eve-memory-app",
    defaultTools: false,
    model: auto({
      model: decider,
      options: {
        large: {
          description: "Difficult work",
          model: scriptedModel("large", "gpt-5.5", log),
          modelContextWindowTokens: 200_000,
        },
        small: {
          description: "Routine work",
          model: scriptedModel("small", "gpt-5.5-mini", log),
          modelContextWindowTokens: 200_000,
        },
      },
    }),
    name: "auto-routing",
    sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    tools: {
      lookup: defineTool({
        description: "Look something up.",
        execute: async () => {
          log.push("tool:lookup");
          if (log.filter((entry) => entry === "tool:lookup").length === 1) {
            await until(log, "steered", 1);
          }
          return { found: true };
        },
        inputSchema: {},
      }),
    },
  });
  const continuationToken = "http:auto-routing";
  const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
  try {
    const handle = await runtime.createSession({
      adapter: { kind: "http", state: {} },
      auth: ALICE,
      continuationToken,
      input: { message: "Alice needs a routine summary." },
    });
    const reader = handle.events.getReader();
    try {
      await until(log, "tool:lookup", 1);
      await runtime.dispatchContinuation({
        command: {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Actually, make it a difficult one." },
        },
        continuationToken,
      });
      log.push("steered");
      await nextUntil(reader, (event) => event.type === "turn.settled");
      await runtime.dispatchContinuation({
        command: {
          auth: ALICE,
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          kind: "send",
          payload: { message: "Bob needs a difficult investigation." },
        },
        continuationToken,
      });
      await nextUntil(reader, (event) => event.type === "turn.settled");
    } finally {
      reader.releaseLock();
    }
  } finally {
    await runtime.dispose();
  }
  return { decisions, log };
}

function expectCallsPerTurn(log: readonly string[]): void {
  const calls = log.filter((entry) => entry.startsWith("call:"));
  const firstLarge = calls.indexOf("call:large");
  expect(calls.slice(0, firstLarge)).toEqual(["call:small", "call:small", "call:small"]);
  expect(calls.slice(firstLarge)).toEqual(["call:large", "call:large"]);
}

describe("auto() as the agent's model", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("decides once per turn, steered or not, and each turn's calls reach its model", async () => {
    const { decisions, log } = await runTwoTurns();

    expect(decisions).toHaveLength(2);
    expect(decisions[0]).not.toContain("Actually");
    expect(decisions[1]).toContain("Alice needs a routine summary.");
    expect(decisions[1]).toContain("Done by small.");
    expectCallsPerTurn(log);
  });

  it("rebuilds the chosen model in a fresh process without deciding again", async () => {
    vi.stubEnv("EVE_DEFINITIONS_COLD", "1");
    const { decisions, log } = await runTwoTurns();

    expect(decisions).toHaveLength(2);
    expectCallsPerTurn(log);
  });

  it("uses the model a fresh process's evaluation chooses when it differs from the session's", async () => {
    vi.stubEnv("EVE_DEFINITIONS_COLD", "1");
    const log: string[] = [];
    let builds = 0;
    const small = scriptedModel("small", "gpt-5.5-mini", log);
    const large = scriptedModel("large", "gpt-5.5", log);
    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      defaultTools: false,
      model: defineDynamic(() => {
        builds += 1;
        log.push("build");
        return { model: builds === 1 ? small : large, modelContextWindowTokens: 200_000 };
      }),
      name: "model-drift",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: {
        lookup: defineTool({
          description: "Look something up.",
          execute: async () => ({ found: true }),
          inputSchema: {},
        }),
      },
    });
    const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
    try {
      await runtime.createSession({
        adapter: { kind: "http", state: {} },
        auth: ALICE,
        continuationToken: "http:model-drift",
        input: { message: "Alice needs a routine summary." },
      });
      await until(log, "call:large", 1);
    } finally {
      await runtime.dispose();
    }

    const calls = log.filter((entry) => entry === "build" || entry.startsWith("call:"));
    expect(calls.slice(0, 2)).toEqual(["build", "call:small"]);
    expect(calls.slice(2, 5)).toEqual(["build", "build", "call:large"]);
  });
});
