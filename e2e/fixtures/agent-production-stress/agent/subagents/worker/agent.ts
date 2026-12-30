import { defineAgent } from "eve";
import { mockModel } from "eve/evals";
import { defineDynamic } from "eve/models";

const workerModel = mockModel({
  modelId: "prod-stress-worker",
  respond(request) {
    const message = request.lastUserMessage ?? "";
    const match = /DELEGATE_TASK:([a-z0-9_-]+)/iu.exec(message);
    const taskTag = match?.[1] ?? "default";
    return `WORKER_RESULT:${taskTag}:ok`;
  },
});

export default defineAgent({
  description:
    "Deterministic worker subagent for multi-agent orchestrator fan-out stress scenarios.",
  model: defineDynamic(() => ({
    model: workerModel,
    modelContextWindowTokens: 1_000_000,
  })),
});
