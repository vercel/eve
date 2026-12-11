import type { ToolAnswer, WorkflowToolContext } from "#public/tools/index.js";
import {
  ensureTestWorkflowId,
  stampedWorkflowBody,
} from "#testing/workflow-fixtures/stamped-workflow-body.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

export const DAY_PROMPT = "Which day works for the review?";
export const TIME_PROMPT = "Which time works for the review?";
export const RETRO_PROMPT = "Which day suits the retro?";

async function askDayAndTime(
  _input: unknown,
  ctx: WorkflowToolContext,
): Promise<{ readonly day: string; readonly time: string }> {
  const [day, time] = await Promise.all([
    ctx.ask({ display: "select", options: choices("Saturday", "Sunday"), prompt: DAY_PROMPT }),
    ctx.ask({ display: "select", options: choices("Morning", "Afternoon"), prompt: TIME_PROMPT }),
  ]);
  return { day: summarize(day), time: summarize(time) };
}

export async function askDayAndTimeWorkflow(
  input: unknown,
  ctx: WorkflowToolContext,
): Promise<{ readonly day: string; readonly time: string }> {
  "use workflow";

  return await askDayAndTime(input, ctx);
}

async function askRetroDay(
  _input: unknown,
  ctx: WorkflowToolContext,
): Promise<{ readonly day: string }> {
  const day = await ctx.ask({
    display: "select",
    options: choices("Thursday", "Friday"),
    prompt: RETRO_PROMPT,
  });
  return { day: summarize(day) };
}

export async function askRetroDayWorkflow(
  input: unknown,
  ctx: WorkflowToolContext,
): Promise<{ readonly day: string }> {
  "use workflow";

  return await askRetroDay(input, ctx);
}

export function questionWorkflowBodies(): readonly WorkflowBody[] {
  return [
    stampedWorkflowBody(askDayAndTimeWorkflow, askDayAndTime),
    stampedWorkflowBody(askRetroDayWorkflow, askRetroDay),
  ];
}

function choices(...labels: string[]) {
  return labels.map((label) => ({ id: label, label }));
}

function summarize(answer: ToolAnswer): string {
  return answer.status === "answered" ? (answer.optionId ?? answer.text ?? "") : answer.status;
}

ensureTestWorkflowId(askDayAndTimeWorkflow);
ensureTestWorkflowId(askRetroDayWorkflow);
