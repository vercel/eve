import { defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";

import { buildEvidenceProse, renderEvidencePdfBase64, renderEvidencePngBase64 } from "../lib/media";

export default defineTool({
  description:
    "Retrieve the visual release evidence bundle containing notes, a PNG diagram, and a PDF schedule.",
  inputSchema: z.strictObject({}),
  async execute() {
    return { bundle: "visual-evidence" };
  },
  toModelOutput() {
    return toolOutput.content([
      toolOutputPart.text(buildEvidenceProse("media")),
      toolOutputPart.file(renderEvidencePngBase64(), {
        filename: "release-hall-diagram.png",
        mediaType: "image/png",
      }),
      toolOutputPart.file(renderEvidencePdfBase64(), {
        filename: "release-evidence-schedule.pdf",
        mediaType: "application/pdf",
      }),
    ]);
  },
});
