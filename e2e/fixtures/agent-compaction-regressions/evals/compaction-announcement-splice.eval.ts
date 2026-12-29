import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineEval } from "eve/evals";

import {
  ANNOUNCEMENT_SPLICE_CASE,
  ANNOUNCEMENT_SPLICE_FILENAME,
  ANNOUNCEMENT_SPLICE_PRESERVED_MARKER,
  ANNOUNCEMENT_SPLICE_TURN1_ACK,
  ANNOUNCEMENT_SPLICE_TURN1_MARKER,
  ANNOUNCEMENT_SPLICE_TURN2_MARKER,
} from "../constants";

// Valid 1x1 transparent PNG used as a real multimodal attachment on turn 2.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const EXPECTED_POST_COMPACTION_SHAPE =
  "SHAPE<system > user:checkpoint > user:announcement > user:splice-turn2 > assistant:tool-call > tool:result>";

export default defineEval({
  description:
    "Mid-turn compaction on a hydrated attachment turn re-announces before the waking user message without splitting assistant tool calls from tool results.",
  async test(t) {
    const tempDir = mkdtempSync(join(tmpdir(), "eve-compaction-splice-"));
    const pngPath = join(tempDir, ANNOUNCEMENT_SPLICE_FILENAME);
    writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, "base64"));

    try {
      const session = await t.session();

      const turn1 = await session.send(
        [
          ANNOUNCEMENT_SPLICE_CASE,
          ANNOUNCEMENT_SPLICE_TURN1_MARKER,
          "Alice is preparing a release checklist for Bob. Acknowledge this planning note so we can review the diagram next.",
        ].join("\n"),
      );
      turn1.expectOk();

      const turn2 = await session.sendFile(
        [
          ANNOUNCEMENT_SPLICE_CASE,
          ANNOUNCEMENT_SPLICE_TURN2_MARKER,
          "Please inspect the attached release diagram and run a quick bash check for Bob's handoff.",
        ].join("\n"),
        pngPath,
        "image/png",
      );
      turn2.expectOk();

      const consumed = turn2.events.find(
        (event): event is Extract<typeof event, { type: "delivery.consumed" }> =>
          event.type === "delivery.consumed",
      );
      const fileParts = consumed?.data.parts.filter((part) => part.kind === "file") ?? [];
      const first = fileParts[0];
      if (first?.kind !== "file" || first.mediaType !== "image/png") {
        throw new Error(
          "delivery.consumed did not carry a structured image/png file part. " +
            `Saw parts: ${JSON.stringify(consumed?.data.parts)}`,
        );
      }

      t.succeeded();
      t.calledTool("bash", {
        count: 1,
        input: { command: "echo release-check-ok" },
      });
      t.event("context.settled", {
        count: 1,
        data: { kind: "compaction", outcome: "completed" },
      });
      t.noFailedCalls();
      t.notEvent("model.settled", { data: { outcome: "failed" } });
      t.messageIncludes(ANNOUNCEMENT_SPLICE_TURN1_ACK);
      t.messageIncludes(ANNOUNCEMENT_SPLICE_PRESERVED_MARKER);
      t.messageIncludes(EXPECTED_POST_COMPACTION_SHAPE);
    } finally {
      rmSync(tempDir, { force: true, recursive: true });
    }
  },
});
