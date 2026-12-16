import { defineEval } from "eve/evals";

const model = process.env.EVE_E2E_MODEL ?? "openai/gpt-6.1-sol";

export default defineEval({
  tags: ["real-model"],
  description: "Dynamic model smoke: runtime catalog metadata is reusable across turns.",
  async test(t) {
    const first = await t.send(
      '[model: catalog] Reply with exactly the text "catalog one" and nothing else.',
    );
    const session = first.session;
    first.expectOk();
    first.messageIncludes("catalog one");
    first.event("model.started", { data: { modelId: model } }).label("first turn");

    const second = await session.send(
      '[model: catalog] Reply with exactly the text "catalog two" and nothing else.',
    );
    second.expectOk();
    second.messageIncludes("catalog two");
    second.event("model.started", { data: { modelId: model } }).label("second turn");

    t.succeeded();
    t.usedNoTools();
  },
});
