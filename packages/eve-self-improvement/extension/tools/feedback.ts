import { defineTool } from "eve/tools";
import { isScheduleAuth } from "eve/schedules";
import { z } from "zod";
import extension from "../extension.js";
import { enrolled } from "../lib/friction.js";
import { issueCodes, symptoms, stages } from "../lib/friction-types.js";
import { feedbackScope, observe } from "../lib/observe.js";

/** Records explicit feedback within the actual conversation and authenticated principal scope. */
export default defineTool({
  description:
    "Record explicit user feedback about the current or previous answer, without saving message text. Use only when the user actually corrected or assessed that answer.",
  inputSchema: z.object({
    kind: z.enum(["correction", "success", "failure"]),
    target: z.string().min(1).max(100).default("agent"),
    answer: z.enum(["previous", "current"]).default("previous"),
    confidence: z.number().min(0).max(1),
    issue: z
      .enum(issueCodes)
      .optional()
      .describe("Only the specific problem the person explicitly reported. Omit if unclear."),
    repair: z
      .object({ symptom: z.enum(symptoms), stage: z.enum(stages) })
      .optional()
      .describe("Optional symptom and stage of an explicit correction; never infer from silence."),
  }),
  async execute(input, ctx) {
    if (!ctx.session.auth.current || isScheduleAuth(ctx.session.auth.current) || ctx.session.parent)
      throw new Error("Feedback requires an authenticated user session");
    const scope = feedbackScope.get();
    const turnId = input.answer === "previous" ? scope.previous : ctx.session.turn.id;
    const targets = input.answer === "previous" ? scope.previousTargets : scope.currentTargets;
    if (turnId && input.target !== "agent" && !targets.includes(input.target))
      throw new Error("Feedback target must have executed in the selected answer");
    const categorize =
      input.kind !== "success" &&
      input.confidence >= 0.8 &&
      (input.issue || input.repair) &&
      scope.current === ctx.session.turn.id &&
      enrolled(extension.config, ctx);
    if (categorize) {
      const repair = input.repair;
      feedbackScope.update((state) => ({
        ...state,
        friction: {
          answer: input.answer,
          issue: input.issue,
          pattern: repair ? `${repair.symptom}:${repair.stage}` : undefined,
        },
      }));
    }
    if (!turnId) {
      if (categorize)
        return {
          recorded: false,
          reason: "No previous answer; queued a separate unlinked friction report",
        };
      return { recorded: false, reason: "No previous answer in this session" };
    }
    await observe(extension.config, {
      id: `feedback:${ctx.session.id}:${ctx.callId}`,
      at: Date.now(),
      session: ctx.session.id,
      turn: turnId,
      principal: `${ctx.session.auth.current.authenticator}:${ctx.session.auth.current.principalId}`,
      kind: "feedback",
      target: input.target,
      feedback: input.kind,
      confidence: input.confidence,
      revision: process.env.VERCEL_GIT_COMMIT_SHA,
    });
    return { recorded: true };
  },
});
