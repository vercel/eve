import { e2eJudgeModel } from "@eve-e2e/config";
import { defineEvalConfig } from "eve/evals";

export default defineEvalConfig({
  judge: { model: e2eJudgeModel() },
  // Cap concurrent sandbox evals so parallel PR runs don't burst past the
  // shared Vercel Sandbox vCPU allocation limit.
  maxConcurrency: 4,
  // Evals run without a bound otherwise, so a missed turn would hold CI until its job limit.
  timeoutMs: 60_000,
});
