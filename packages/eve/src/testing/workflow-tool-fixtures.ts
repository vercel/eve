import { createHook, sleep as workflowSleep } from "#compiled/@workflow/core/index.js";

import type {
  WorkflowServeContext,
  WorkflowServeReceive,
  WorkflowStepToolContext,
  WorkflowToolContext,
} from "#tools/workflow-definition.js";
import {
  ensureTestWorkflowId,
  stampedWorkflowBody,
} from "#testing/workflow-fixtures/stamped-workflow-body.js";
import type { WorkflowBody } from "#tools/workflow-body.js";
import { defineChannel, POST } from "#channels/index.js";

export interface DeployInput {
  readonly service: string;
}

export async function deployServiceWorkflow(
  input: DeployInput,
  ctx: WorkflowToolContext,
): Promise<{ readonly callId: string; readonly plan: string; readonly sessionId: string }> {
  "use workflow";

  const plan = await planDeployStep(input.service);
  return { callId: ctx.callId, plan, sessionId: ctx.session.id };
}

export function deployServiceBody(): WorkflowBody {
  return stampedWorkflowBody(deployServiceWorkflow, async (input, ctx) => ({
    callId: ctx.callId,
    plan: `plan:${input.service}`,
    sessionId: ctx.session.id,
  }));
}

export async function sandboxPrepareWorkflow(input: DeployInput, ctx: WorkflowToolContext) {
  "use workflow";
  return await prepareSandboxStep(input.service, ctx);
}

async function prepareSandboxStep(service: string, ctx: WorkflowStepToolContext) {
  "use step";
  const sandbox = await ctx.getSandbox();
  const seed = await sandbox.readTextFile({ path: "/workspace/seed.txt" });
  await sandbox.writeTextFile({ content: `prepared:${service}`, path: "/workspace/prepared.txt" });
  return { seed };
}

export async function* confirmDeployWorkflow(input: DeployInput, ctx: WorkflowToolContext) {
  "use workflow";

  return yield* confirmDeploy(input, ctx);
}

export function confirmDeployBody(): WorkflowBody {
  return stampedWorkflowBody(confirmDeployWorkflow, confirmDeploy);
}

async function* confirmDeploy(
  input: DeployInput,
  ctx: WorkflowToolContext,
): AsyncGenerator<string, { readonly approved: boolean; readonly service: string }> {
  const plan = await planDeployStep(input.service);
  yield "awaiting approval";
  const answer = await ctx.ask({
    display: "confirmation",
    options: [
      { id: "approve", label: "Deploy", style: "primary" },
      { id: "cancel", label: "Cancel" },
    ],
    prompt: `Apply ${plan}?`,
  });
  yield "approval received";
  const approved = answer.status === "answered" && answer.optionId === "approve";
  return { approved, service: input.service };
}

export async function waitingForCleanupWorkflow(): Promise<void> {
  "use workflow";
  await workflowSleep("1h");
}

export function waitingForCleanupBody(): WorkflowBody {
  return stampedWorkflowBody(
    waitingForCleanupWorkflow as (input: unknown, ctx: WorkflowToolContext) => Promise<void>,
    async (_input: unknown, ctx: WorkflowToolContext) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_600_000).unref();
        ctx.abortSignal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    },
  );
}

export async function answerWithResponderWorkflow(
  _input: DeployInput,
  ctx: WorkflowToolContext,
): Promise<string> {
  "use workflow";

  const answer = await ctx.ask({
    display: "confirmation",
    options: [{ id: "approve", label: "Approve" }],
    prompt: "Apply this change?",
  });
  return JSON.stringify({ answer, runStartPrincipal: ctx.session.auth.current?.principalId });
}

async function returnAskAnswer(_input: DeployInput, ctx: WorkflowToolContext) {
  return await ctx.ask({
    display: "confirmation",
    options: [{ id: "approve", label: "Approve" }],
    prompt: "Apply this change?",
  });
}

export async function returnAskAnswerWorkflow(input: DeployInput, ctx: WorkflowToolContext) {
  "use workflow";

  return await returnAskAnswer(input, ctx);
}

export function returnAskAnswerBody(): WorkflowBody {
  return stampedWorkflowBody(returnAskAnswerWorkflow, returnAskAnswer);
}

export async function* reportingDeployWorkflow(input: DeployInput) {
  "use workflow";

  return yield* reportingDeploy(input);
}

export function reportingDeployBody(): WorkflowBody {
  return stampedWorkflowBody(reportingDeployWorkflow, reportingDeploy);
}

async function* reportingDeploy(
  input: DeployInput,
): AsyncGenerator<string, { readonly plan: string }> {
  const plan = await planDeployStep(input.service);
  yield `planned ${input.service}`;
  return { plan };
}

async function planDeployStep(service: string): Promise<string> {
  "use step";

  return `plan:${service}`;
}

export async function holdUntilAbortedWorkflow(
  input: DeployInput,
  ctx: WorkflowToolContext,
): Promise<{ readonly held: boolean }> {
  "use workflow";
  try {
    await holdStep(ctx.abortSignal);
    return { held: true };
  } finally {
    await releaseStep(input.service);
  }
}

async function holdStep(signal: AbortSignal): Promise<void> {
  "use step";

  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(resolve, 60_000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

async function releaseStep(service: string): Promise<string> {
  "use step";

  return `released ${service}`;
}

export async function receiveDelegatedResultWorkflow(token: string): Promise<unknown> {
  "use workflow";
  using result = createHook<unknown>({ token });
  return await result;
}

async function reportCaller(_input: unknown, ctx: WorkflowToolContext) {
  return { caller: ctx.session.auth.current?.principalId ?? null };
}

export async function reportCallerWorkflow(input: unknown, ctx: WorkflowToolContext) {
  "use workflow";
  return await reportCaller(input, ctx);
}

export function reportCallerBody(): WorkflowBody {
  return stampedWorkflowBody(reportCallerWorkflow, reportCaller);
}

export async function sendThenSleepWorkflow(input: DeployInput, ctx: WorkflowToolContext) {
  "use workflow";
  const delivered = await sendSummary(ctx, input.service);
  await workflowSleep(1);
  return delivered;
}

async function sendSummary(ctx: WorkflowStepToolContext, userId: string) {
  "use step";
  const dm = defineChannel({ routes: [POST("/dm", async () => new Response("ok"))] });
  const delivery = await ctx.to(dm, { userId }).send("Here is the summary.", {
    auth: ctx.session.auth.current,
    idempotencyKey: `${ctx.session.id}:${ctx.callId}:summary`,
  });
  return { sessionId: delivery.sessionId };
}

export async function sendFromStepWorkflow(_input: unknown, ctx: WorkflowToolContext) {
  "use workflow";
  return await trySendNote(ctx);
}

async function trySendNote(ctx: WorkflowStepToolContext) {
  "use step";
  const dm = defineChannel({ routes: [POST("/dm", async () => new Response("ok"))] });
  try {
    ctx.to(dm, { userId: "alice" });
    return { refused: null };
  } catch (error) {
    return { refused: (error as Error).message };
  }
}

export async function napWorkflow(input: { readonly ms?: number }): Promise<{ slept: number }> {
  "use workflow";
  const ms = input.ms ?? 1_000;
  await workflowSleep(ms);
  return { slept: ms };
}

export async function echoServeWorkflow(
  receive: WorkflowServeReceive<{ readonly text: string }>,
  ctx: WorkflowServeContext,
): Promise<void> {
  "use workflow";
  let count = 0;
  for (let call = await receive(); call !== undefined; call = await receive()) {
    count += 1;
    ctx.reply({ count, text: call.input.text });
  }
}

for (const workflow of [
  deployServiceWorkflow,
  sandboxPrepareWorkflow,
  confirmDeployWorkflow,
  waitingForCleanupWorkflow,
  answerWithResponderWorkflow,
  returnAskAnswerWorkflow,
  reportingDeployWorkflow,
  holdUntilAbortedWorkflow,
  receiveDelegatedResultWorkflow,
  reportCallerWorkflow,
  sendThenSleepWorkflow,
  sendFromStepWorkflow,
  napWorkflow,
  echoServeWorkflow,
]) {
  ensureTestWorkflowId(workflow);
}
