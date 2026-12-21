import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";

import { createCoreSession, memory, type CoreSessionOptions } from "#embed/core-session.js";
import type { ActorDeliverResult } from "#hosts/fenced/fenced-actor.js";
import { markMockModel } from "#internal/mock-model-identity.js";

export const usage = {
  inputTokens: {
    cacheRead: undefined,
    cacheWrite: undefined,
    noCache: 1,
    total: 1,
  },
  outputTokens: {
    reasoning: undefined,
    text: 1,
    total: 1,
  },
};

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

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
      options: LanguageModelV4CallOptions,
      callIndex: number,
    ) => ScriptedTurn | Promise<ScriptedTurn>);

export interface ScriptedModelHandle {
  readonly calls: LanguageModelV4CallOptions[];
  readonly model: MockLanguageModelV4;
  callCount(): number;
}

function makeUsage(customUsage?: ScriptedUsage) {
  const input = customUsage?.inputTokens ?? 10;
  const output = customUsage?.outputTokens ?? 5;
  return {
    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: input, total: input },
    outputTokens: { reasoning: 0, text: output, total: output },
  };
}

function serializeInput(input: unknown): string {
  return typeof input === "string" ? input : JSON.stringify(input);
}

export function textStreamResult(text: string, customUsage?: ScriptedUsage): StreamResult {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        { id: "answer", type: "text-start" },
        { delta: text, id: "answer", type: "text-delta" },
        { id: "answer", type: "text-end" },
        {
          finishReason: { raw: undefined, unified: "stop" },
          type: "finish",
          usage: customUsage === undefined ? usage : makeUsage(customUsage),
        },
      ] satisfies StreamPart[],
    }),
  };
}

export function toolCallStreamResult(
  call: {
    readonly input: string;
    readonly toolCallId: string;
    readonly toolName: string;
  },
  customUsage?: ScriptedUsage,
): StreamResult {
  return toolCallsStreamResult([call], "tool-calls", customUsage);
}

export function toolCallsStreamResult(
  calls: readonly {
    readonly input: string;
    readonly toolCallId: string;
    readonly toolName: string;
  }[],
  finishReason: "length" | "other" | "tool-calls" = "tool-calls",
  customUsage?: ScriptedUsage,
): StreamResult {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        ...calls.map((call) => ({ ...call, type: "tool-call" as const })),
        {
          finishReason: { raw: undefined, unified: finishReason },
          type: "finish",
          usage: customUsage === undefined ? usage : makeUsage(customUsage),
        },
      ] satisfies StreamPart[],
    }),
  };
}

export function scriptedStreamResult(
  turn: Exclude<ScriptedTurn, { readonly error: Error }>,
  callIndex = 1,
  chunkDelayInMs: number | null = 0,
): { readonly stream: ReadableStream<LanguageModelV4StreamPart> } {
  const delays = { chunkDelayInMs, initialDelayInMs: chunkDelayInMs };
  if (typeof turn === "string") {
    return scriptedStreamResult({ text: turn }, callIndex, chunkDelayInMs);
  }
  if ("text" in turn) {
    const id = `t-${callIndex}`;
    const unified = turn.finishReason ?? "stop";
    const chunks: LanguageModelV4StreamPart[] = [
      { type: "stream-start", warnings: [] },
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
  const chunks: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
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
        options: LanguageModelV4CallOptions,
        callIndex: number,
      ) => ScriptedTurn | Promise<ScriptedTurn>),
  options?: {
    readonly chunkDelayInMs?: number | null;
    readonly modelId?: string;
    readonly provider?: string;
  },
): ScriptedModelHandle {
  const calls: LanguageModelV4CallOptions[] = [];
  const model = new MockLanguageModelV4({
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
  readonly calls: readonly LanguageModelV4CallOptions[];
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

export type EdgePrompt = LanguageModelV4CallOptions["prompt"];
export type EdgeStreamResult = StreamResult;

export interface EdgeToolCall {
  readonly input?: unknown;
  readonly toolCallId?: string;
  readonly toolName: string;
}

export function streamChunks(chunks: readonly LanguageModelV4StreamPart[]): EdgeStreamResult {
  return {
    stream: simulateReadableStream({ chunks: [...chunks] }) as EdgeStreamResult["stream"],
  };
}

export function heldStream(
  before: readonly LanguageModelV4StreamPart[],
  release: Promise<void>,
  after: readonly LanguageModelV4StreamPart[],
  abortSignal?: AbortSignal,
): EdgeStreamResult {
  return {
    stream: new ReadableStream<LanguageModelV4StreamPart>({
      async start(controller) {
        for (const chunk of before) controller.enqueue(chunk);
        if (abortSignal === undefined) {
          await release;
        } else {
          if (abortSignal.aborted) {
            controller.error(abortSignal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          let onAbort!: () => void;
          const aborted = new Promise<"aborted">((resolve) => {
            onAbort = () => resolve("aborted");
            abortSignal.addEventListener("abort", onAbort, { once: true });
          });
          const winner = await Promise.race([release.then(() => "released" as const), aborted]);
          abortSignal.removeEventListener("abort", onAbort);
          if (winner === "aborted") {
            controller.error(abortSignal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
        }
        for (const chunk of after) controller.enqueue(chunk);
        controller.close();
      },
    }) as EdgeStreamResult["stream"],
  };
}

export function finishChunk(
  unified: "content-filter" | "stop" | "tool-calls",
): LanguageModelV4StreamPart {
  return {
    finishReason: { raw: undefined, unified },
    type: "finish",
    usage,
  };
}

export function heldReply(
  text: string,
  release: Promise<void>,
  before?: string,
  abortSignal?: AbortSignal,
): EdgeStreamResult {
  const lead: LanguageModelV4StreamPart[] = [
    { type: "stream-start", warnings: [] },
    { id: "held", type: "text-start" },
  ];
  if (before !== undefined) {
    lead.push({ delta: before, id: "held", type: "text-delta" });
  }
  return heldStream(
    lead,
    release,
    [
      { delta: text, id: "held", type: "text-delta" },
      { id: "held", type: "text-end" },
      finishChunk("stop"),
    ],
    abortSignal,
  );
}

export function scriptedEdgeModel(
  script: (
    prompt: {
      readonly results: readonly {
        readonly output: unknown;
        readonly toolCallId: string;
        readonly toolName: string;
      }[];
      readonly said: (words: string) => boolean;
      readonly users: number;
    },
    raw: EdgePrompt,
    abortSignal?: AbortSignal,
  ) => EdgeStreamResult | readonly EdgeToolCall[] | string,
): LanguageModel {
  let count = 0;
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ abortSignal, prompt }) => {
        const users = prompt.filter((m) => m.role === "user");
        const lastUser = users.at(-1);
        const lastIdx = lastUser === undefined ? -1 : prompt.lastIndexOf(lastUser);
        const text = JSON.stringify(lastUser?.content ?? "");
        const results = prompt
          .slice(lastIdx + 1)
          .flatMap((m) =>
            m.role === "tool"
              ? m.content.flatMap((p) =>
                  p.type === "tool-result"
                    ? [{ output: p.output, toolCallId: p.toolCallId, toolName: p.toolName }]
                    : [],
                )
              : [],
          );
        const next = script(
          { results, said: (w) => text.includes(w), users: users.length },
          prompt,
          abortSignal,
        );
        if (typeof next === "string") return textStreamResult(next);
        if (Array.isArray(next)) {
          return toolCallsStreamResult(
            next.map((c: EdgeToolCall) => ({
              input: JSON.stringify(c.input ?? {}),
              toolCallId: c.toolCallId ?? `call_${count++}`,
              toolName: c.toolName,
            })),
          );
        }
        return next as EdgeStreamResult;
      },
      modelId: "scripted",
      provider: "eve-test",
    }),
  );
}
