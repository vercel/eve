import { defineDynamic, defineInstructions } from "eve/instructions";

import {
  buildInstructionSections,
  buildMemoPayload,
  detectScenarioFromMessages,
  SCENARIO_CATALOG,
} from "../lib/scenarios";

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  if (detectScenarioFromMessages(messages) !== SCENARIO_CATALOG) return null;
  const payload = await ctx.memo(["instr-05", ctx.session.id], () =>
    buildMemoPayload("instr-05", 0),
  );
  return defineInstructions({
    content: buildInstructionSections(5, 10, payload.summaryTag),
  });
});
