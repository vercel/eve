import type { WorkflowToolContext } from "eve/tools";
import { sleep as workflowSleep } from "eve/workflow";

import { LATENCY_MS, sleep } from "./fixture";

async function collectEscalationContext(accountId: string, ticketId: string): Promise<string> {
  "use step";
  await sleep(LATENCY_MS.escalationStep);
  return `${accountId}:${ticketId}:context`;
}

async function fileEscalation(context: string): Promise<{ readonly caseId: string }> {
  "use step";
  await sleep(LATENCY_MS.escalationStep);
  return { caseId: `ESC-${context.split(":")[0]}` };
}

export async function escalateTicket(
  { accountId, ticketId }: { accountId: string; ticketId: string },
  ctx: WorkflowToolContext,
) {
  "use workflow";
  const context = await collectEscalationContext(accountId, ticketId);
  await workflowSleep("25ms");
  const filed = await fileEscalation(context);
  return { ...filed, ticketId, tool: ctx.toolName };
}
