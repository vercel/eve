export const EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV =
  "EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION";
export const EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV = "EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION";
export const EVE_INTERNAL_WORLD_QUEUE_FUNCTION_ENV = "EVE_INTERNAL_WORLD_QUEUE_FUNCTION";

export type PrivateVercelFunctionKind = "schedule-queue" | "workflow-queue" | "world-queue";

export const PRIVATE_VERCEL_FUNCTION_ENV: Readonly<Record<PrivateVercelFunctionKind, string>> = {
  "schedule-queue": EVE_INTERNAL_SCHEDULE_CONSUMER_FUNCTION_ENV,
  "workflow-queue": EVE_INTERNAL_WORKFLOW_FLOW_FUNCTION_ENV,
  "world-queue": EVE_INTERNAL_WORLD_QUEUE_FUNCTION_ENV,
};

export function rejectUnlessPrivateFunction(kind: PrivateVercelFunctionKind): Response | undefined {
  return process.env[PRIVATE_VERCEL_FUNCTION_ENV[kind]] === "1"
    ? undefined
    : new Response(null, { status: 404 });
}
