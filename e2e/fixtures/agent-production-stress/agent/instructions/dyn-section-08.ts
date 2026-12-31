import { defineDynamic, defineInstructions } from "eve/instructions";

import {
  buildInstructionSections,
  buildMemoPayload,
  detectScenarioFromMessages,
  memoEpochFromMessages,
  SCENARIO_CATALOG,
} from "../lib/scenarios";

export default defineDynamic(async (ctx) => {
  const messages = await ctx.messages();
  if (detectScenarioFromMessages(messages) !== SCENARIO_CATALOG) return null;
  const epoch = memoEpochFromMessages(messages);
  const payload = await ctx.memo(["instr-08", epoch], () => buildMemoPayload("instr-08", epoch));
  return defineInstructions({
    content: buildInstructionSections(8, 10, payload.summaryTag),
    role: "user",
  });
});
