import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";

import { FILE_MEMORY_FACT, FILE_MEMORY_PHRASE, MEMORY_GATE_HEADER } from "../../agent/constants.js";

const MEMORY_HEADERS = { [MEMORY_GATE_HEADER]: "1" };

export default defineEval({
  description: "Header-gated fileMemory() persists across sessions without affecting other evals.",
  async test(t) {
    const s1 = await t.session({ headers: MEMORY_HEADERS });
    const saved = await s1.send("CANARY_MEMORY_SAVE", { headers: MEMORY_HEADERS });
    saved.expectOk();
    saved.calledTool("file__save_memory", {
      count: 1,
      input: { text: FILE_MEMORY_FACT },
      status: "completed",
    });
    saved.messageIncludes("CANARY_MEMORY_SAVED");

    const s2 = await t.session({ headers: MEMORY_HEADERS });
    const recalled = await s2.send("CANARY_MEMORY_RECALL", { headers: MEMORY_HEADERS });
    recalled.expectOk();
    recalled.usedNoTools();
    recalled.messageIncludes(FILE_MEMORY_PHRASE);
    await t.require(recalled.sessionId === saved.sessionId, equals(false));
  },
});
