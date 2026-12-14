import { createCoreSession } from "../../packages/eve-core/src/index.ts";
const model = {
  specificationVersion: "v3",
  provider: "local",
  modelId: "probe",
  supportedUrls: {},
  async doGenerate() {
    throw new Error("Unexpected non-streaming call");
  },
  async doStream() {
    return {
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "a" });
          controller.enqueue({ type: "text-delta", id: "a", delta: "hello" });
          controller.enqueue({ type: "text-end", id: "a" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
          });
          controller.close();
        },
      }),
    };
  },
};
const session = createCoreSession({
  agent: { instructions: "Say hello.", model, modelContextWindowTokens: 128000 },
});
try {
  const result = await session.send("go");
  if (result.settledTurn?.output !== "hello") throw new Error("Unexpected session output");
  console.log(result.settledTurn.output);
} finally {
  session.close();
}
