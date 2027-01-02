/** Ready response from the workflow or world health endpoint. */
export interface HealthResult {
  host?: "workflow" | "world";
  ok: true;
  status: "ready";
  workflowId?: string;
}
