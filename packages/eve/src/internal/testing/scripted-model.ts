import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";

import { createCoreSession, memory, type CoreSessionOptions } from "#embed/core-session.js";
import type { ActorDeliverResult } from "#execution/core-actors/fenced-actor.js";

export interface ScriptedToolCall {
  readonly id?: string;
  readonly input: unknown;
  readonly name: string;
}

export interface ScriptedUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export type ScriptedTurn =
  | string
  | {
      readonly finishReason?: "length" | "other" | "stop";
      readonly text: string;
      readonly usage?: ScriptedUsage;
    }
  | {
      readonly finishReason?: "length" | "other" | "tool-calls";
      readonly toolCall: ScriptedToolCall;
      readonly usage?: ScriptedUsage;
    }
  | {
      readonly finishReason?: "length" | "other" | "tool-calls";
      readonly toolCalls: readonly ScriptedToolCall[];
      readonly usage?: ScriptedUsage;
    }
  | {
      readonly error: Error;
    };

export type ScriptedModelStep =
  | ScriptedTurn
  | ((
      options: LanguageModelV3CallOptions,
      callIndex: number,
    ) => ScriptedTurn | Promise<ScriptedTurn>);

export interface ScriptedModelHandle {
  readonly calls: LanguageModelV3CallOptions[];
  readonly model: MockLanguageModelV3;
  callCount(): number;
}

function makeUsage(usage?: ScriptedUsage) {
  const input = usage?.inputTokens ?? 10;
  const output = usage?.outputTokens ?? 5;
  return {
    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: input, total: input },
    outputTokens: { reasoning: 0, text: output, total: output },
  };
}

function serializeInput(input: unknown): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

export function scriptedStreamResult(
  turn: Exclude<ScriptedTurn, { readonly error: Error }>,
  callIndex = 1,
  chunkDelayInMs: number | null = 0,
): { readonly stream: ReadableStream<LanguageModelV3StreamPart> } {
  const delays = { chunkDelayInMs, initialDelayInMs: chunkDelayInMs };
  if (typeof turn === "string") {
    return scriptedStreamResult({ text: turn }, callIndex, chunkDelayInMs);
  }
  if ("text" in turn) {
    const id = `t-${callIndex}`;
    const unified = turn.finishReason ?? "stop";
    const chunks: LanguageModelV3StreamPart[] = [
      { id, type: "text-start" },
      { delta: turn.text, id, type: "text-delta" },
      { id, type: "text-end" },
      {
        finishReason: { raw: unified, unified },
        type: "finish",
        usage: makeUsage(turn.usage),
      },
    ];
    return { stream: simulateReadableStream({ chunks, ...delays }) };
  }
  const calls = "toolCall" in turn ? [turn.toolCall] : turn.toolCalls;
  const unified = turn.finishReason ?? "tool-calls";
  const chunks: LanguageModelV3StreamPart[] = [
    ...calls.map((call, index) => ({
      input: serializeInput(call.input),
      toolCallId: call.id ?? `call-${callIndex}-${index + 1}`,
      toolName: call.name,
      type: "tool-call" as const,
    })),
    {
      finishReason: { raw: unified === "tool-calls" ? "tool_calls" : unified, unified },
      type: "finish",
      usage: makeUsage(turn.usage),
    },
  ];
  return { stream: simulateReadableStream({ chunks, ...delays }) };
}

export function createScriptedModel(
  steps:
    | readonly ScriptedModelStep[]
    | ((
        options: LanguageModelV3CallOptions,
        callIndex: number,
      ) => ScriptedTurn | Promise<ScriptedTurn>),
  options?: {
    readonly chunkDelayInMs?: number | null;
    readonly modelId?: string;
    readonly provider?: string;
  },
): ScriptedModelHandle {
  const calls: LanguageModelV3CallOptions[] = [];
  const model = new MockLanguageModelV3({
    ...(options?.modelId !== undefined && { modelId: options.modelId }),
    ...(options?.provider !== undefined && { provider: options.provider }),
    doStream: async (callOptions) => {
      calls.push(callOptions);
      const callIndex = calls.length;
      const resolved =
        typeof steps === "function"
          ? await steps(callOptions, callIndex)
          : await (async () => {
              const entry = steps[Math.min(callIndex - 1, steps.length - 1)];
              if (entry === undefined) {
                throw new Error(`Scripted model received unexpected call #${callIndex}.`);
              }
              return typeof entry === "function" ? await entry(callOptions, callIndex) : entry;
            })();
      if (typeof resolved === "object" && "error" in resolved) {
        throw resolved.error;
      }
      return scriptedStreamResult(resolved, callIndex, options?.chunkDelayInMs);
    },
  });

  return {
    callCount: () => calls.length,
    calls,
    model,
  };
}

export async function runCoreTurn(input: {
  readonly agent: Omit<CoreSessionOptions["agent"], "model"> & {
    readonly model?: CoreSessionOptions["agent"]["model"];
  };
  readonly message: string;
  readonly steps?: readonly ScriptedModelStep[];
  readonly session?: Omit<CoreSessionOptions, "agent">;
}): Promise<{
  readonly calls: readonly LanguageModelV3CallOptions[];
  readonly result: ActorDeliverResult;
}> {
  const scripted =
    input.agent.model === undefined ? createScriptedModel(input.steps ?? ["ok"]) : undefined;
  const session = createCoreSession({
    ...input.session,
    agent: {
      modelContextWindowTokens: 128_000,
      ...input.agent,
      model: input.agent.model ?? scripted!.model,
    },
    storage: input.session?.storage ?? memory(),
  });
  try {
    const result = await session.send(input.message);
    return {
      calls: scripted?.calls ?? [],
      result,
    };
  } finally {
    session.close();
  }
}
