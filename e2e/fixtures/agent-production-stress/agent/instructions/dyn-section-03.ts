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
  const payload = await ctx.memo(["instr-03", ctx.session.id], () =>
    buildMemoPayload("instr-03", 0),
  );
  return defineInstructions({
    content: buildInstructionSections(3, 10, payload.summaryTag),
  });
});
