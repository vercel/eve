import type { StaticImageData } from "next/image";
import supportStepCancel from "../../../templates/eve-support-agent-template/.github/step-imessage-cancel.png";
import supportStepTakeover from "../../../templates/eve-support-agent-template/.github/step-takeover-light.png";
import supportStepUpdate from "../../../templates/eve-support-agent-template/.github/step-imessage-update.png";
import supportHero from "../../../templates/eve-support-agent-template/.github/imessage.png";

/** Screenshots from template READMEs, keyed by file name without extension. */
export const templateImages: Record<string, StaticImageData> = {
  imessage: supportHero,
  "step-imessage-cancel": supportStepCancel,
  "step-imessage-update": supportStepUpdate,
  "step-takeover-light": supportStepTakeover,
};
