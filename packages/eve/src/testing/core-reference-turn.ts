import type {
  CoreAgentInput,
  CoreSessionHandle,
  CoreSessionOptions,
  SessionStorage,
} from "../embed/core-entry.js";

type CoreModel = Exclude<NonNullable<CoreAgentInput["model"]>, string>;
type CoreModelV3 = Extract<CoreModel, { readonly specificationVersion: "v3" }>;
type CoreStreamResult = Awaited<ReturnType<CoreModelV3["doStream"]>>;
type CoreStreamPart = CoreStreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

export interface CoreReferenceEntry {
  readonly createCoreSession: (options: CoreSessionOptions) => CoreSessionHandle;
  readonly memory: () => SessionStorage;
}

export interface CoreReferenceHelloResult {
  readonly calls: number;
  readonly eventTypes: readonly string[];
  readonly isError: boolean;
  readonly openInteractions: number;
  readonly output: unknown;
  readonly settledTurns: number;
  readonly status: string;
}

export async function runCoreReferenceHelloTurn(
  core: CoreReferenceEntry,
): Promise<CoreReferenceHelloResult> {
  let calls = 0;

  const model: CoreModelV3 = {
    specificationVersion: "v3",
    provider: "core-reference",
    modelId: "scripted-hello",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("Expected streaming model call.");
    },
    async doStream() {
      calls += 1;
      const chunks: readonly CoreStreamPart[] = [
        { id: "t1", type: "text-start" },
        { delta: "hello", id: "t1", type: "text-delta" },
        { id: "t1", type: "text-end" },
        {
          finishReason: { raw: "stop", unified: "stop" },
          type: "finish",
          usage: {
            inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 5, total: 5 },
            outputTokens: { reasoning: 0, text: 1, total: 1 },
          },
        },
      ];
      return {
        stream: new ReadableStream<CoreStreamPart>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
      };
    },
  };

  const session = core.createCoreSession({
    agent: {
      defaultTools: false,
      instructions: "Reply concisely.",
      model,
      modelContextWindowTokens: 128_000,
    },
    now: () => 1_000,
    sessionId: "reference-hello",
    storage: core.memory(),
  });

  try {
    const done = await session.send("Say hello.");
    const eventTypes: string[] = [];
    for await (const event of session.stream({ follow: false })) {
      eventTypes.push(event.type);
    }
    return {
      calls,
      eventTypes,
      isError: done.settledTurn?.isError === true,
      openInteractions: done.openInteractionIds.length,
      output: done.settledTurn?.output,
      settledTurns: eventTypes.filter((type) => type === "turn.settled").length,
      status: done.status,
    };
  } finally {
    session.close();
  }
}

export function assertCoreReferenceHelloResult(result: CoreReferenceHelloResult): void {
  const failures: string[] = [];
  if (result.status !== "idle") failures.push(`status=${result.status}`);
  if (result.calls !== 1) failures.push(`calls=${result.calls}`);
  if (result.settledTurns !== 1) failures.push(`settledTurns=${result.settledTurns}`);
  if (result.isError) failures.push("isError=true");
  if (result.openInteractions !== 0) {
    failures.push(`openInteractions=${result.openInteractions}`);
  }
  if (result.output !== "hello") {
    failures.push(`output=${JSON.stringify(result.output)}`);
  }
  if (failures.length > 0) {
    throw new Error(
      `Reference hello turn failed (${failures.join(", ")}): ${JSON.stringify(result)}`,
    );
  }
}
