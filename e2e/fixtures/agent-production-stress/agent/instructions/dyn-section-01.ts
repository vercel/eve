import { defineDynamic, defineInstructions } from "eve/instructions";

import {
  ASYNC_SIMULATED_DELAY_MS,
  buildInstructionSections,
  buildMemoPayload,
  detectScenarioFromMessages,
  SCENARIO_CATALOG,
  SCENARIO_MEMORY,
  sleepMs,
} from "../lib/scenarios";

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  const scenario = detectScenarioFromMessages(messages);

  if (scenario === SCENARIO_MEMORY) {
    await sleepMs(ASYNC_SIMULATED_DELAY_MS);
    return defineInstructions({
      content: "Workspace async instruction group 01: preserve recalled shift anchors.",
    });
  }

  if (scenario !== SCENARIO_CATALOG) return null;
  const payload = await ctx.memo(["instr-01", ctx.session.id], () =>
    buildMemoPayload("instr-01", 0),
  );
  return defineInstructions({
    content: buildInstructionSections(1, 10, payload.summaryTag),
  });
});
