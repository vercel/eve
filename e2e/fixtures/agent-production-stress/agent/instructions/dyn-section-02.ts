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
      content: "Workspace async instruction group 02: honor conditional turn context overrides.",
    });
  }

  if (scenario !== SCENARIO_CATALOG) return null;
  const payload = await ctx.memo(["instr-02", ctx.session.id], () =>
    buildMemoPayload("instr-02", 0),
  );
  return defineInstructions({
    content: buildInstructionSections(2, 10, payload.summaryTag),
  });
});
