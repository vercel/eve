/**
 * What the agent and its evals share. The fixture is a realistic support agent: dynamic
 * instructions that look things up, inline tools that call slow services, a remote MCP connection
 * that needs a token, a subagent, and a sandbox. Every external call is a fixed delay (`LATENCY_MS`),
 * and the mock model streams with provider-like timing (`MODEL_DELAY`), so what the benchmark
 * measures beyond them is eve's own overhead on that shape of turn.
 */

/** Simulated service latency, per call, in milliseconds. */
export const LATENCY_MS = {
  /** Selecting the session's model tier (dynamic model, once per session). */
  modelRoute: 15,
  /** Resolving the researcher subagent definition (dynamic subagent, once per session). */
  dynamicSubagent: 15,
  /** The tenant's policy, looked up once per session (a system instruction). */
  tenantPolicy: 25,
  /** Recalled memory, looked up once per turn (a user-role instruction). */
  recall: 40,
  /** Checking account entitlements (dynamic tool, once per session + per call). */
  entitlements: 20,
  /** Loading the tenant's dynamic skill playbook (once per session). */
  skill: 20,
  /** The CRM's account lookup (an inline tool). */
  lookupAccount: 80,
  /** The docs search (an inline tool). */
  searchDocs: 120,
  /** The billing invoice lookup (a deferred tool). */
  lookupInvoice: 40,
  /** Each durable step inside the escalation workflow tool. */
  escalationStep: 25,
  /** Executing an approved refund. */
  issueRefund: 30,
  /** The ticket system, reached over MCP (the tool behind the loopback connection). */
  getTicket: 60,
  /** Minting the MCP connection's token. */
  token: 30,
} as const;

/** Provider-like timing for the mock model's two kinds of step. */
export const MODEL_DELAY = {
  /** A step that plans tool calls: time to first token, then each part 150 ms apart. */
  toolStep: { betweenPartsMs: 150, firstChunkMs: 300 },
  /** A step that writes the reply. */
  replyStep: { firstChunkMs: 250 },
} as const;

/** The connection the agent uses to reach its own MCP channel, standing in for a remote service. */
export const TICKETS_CONNECTION = "tickets";

/** Stable instance identity for the loopback tickets connection. */
export const SERVICE_ID = "support-router";
export const MCP_PATH = "/eve/v1/mcp";

/** This deployment's MCP channel: the deployment itself on Vercel, the local server elsewhere. */
export function selfMcpUrl(): string {
  const deploymentHost = process.env.VERCEL_URL;
  const host = deploymentHost
    ? `https://${deploymentHost}`
    : (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000");
  return `${host}${process.env.EVE_PUBLIC_ROUTE_PREFIX ?? ""}${MCP_PATH}`;
}

/** Lets self-calls reach a protected preview deployment of this fixture. */
export function previewBypassHeaders(): Record<string, string> {
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return bypass ? { "x-vercel-protection-bypass": bypass } : {};
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The reply a support turn ends with, so evals can check the turn ran to the end. */
export const supportReply = (accountId: string) =>
  `Resolved for ${accountId}: plan, docs, and ticket checked.`;
/** The reply after a delegation. */
export const delegationReply = (topic: string) => `Research on ${topic} is in.`;
/** The reply after a sandbox turn. */
export const sandboxReply = (accountId: string) => `Notes for ${accountId} saved and checked.`;
/** The reply after checking dynamic entitlements and loading static + dynamic skills. */
export const dynamicAndSkillsReply = (accountId: string) =>
  `Entitlements and playbooks verified for ${accountId}.`;
/** The reply after discovering and calling a deferred billing tool. */
export const discoveryReply = (invoiceId: string) => `Invoice ${invoiceId} verified as paid.`;
/** The reply after a durable workflow-tool escalation. */
export const workflowToolReply = (accountId: string) =>
  `Escalation ESC-${accountId} filed durably.`;
/** The reply after an approved refund. */
export const approvalReply = (invoiceId: string) => `Refund for ${invoiceId} approved and issued.`;
/** The reply after compaction. */
export const compactionReply = (accountId: string) => `Continued ${accountId} after compaction.`;
