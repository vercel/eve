export interface WorkflowRunRecord {
  readonly attributes?: Readonly<Record<string, string | undefined>>;
  readonly createdAt: Date;
  readonly expiredAt?: Date;
  readonly runId: string;
  readonly status: string;
}

export async function readWorkflowWorldRun(
  sessionId: string,
  params?: { readonly resolveData: "none" },
): Promise<WorkflowRunRecord | undefined> {
  const { readWorldRun } = await import("#hosts/workflow/invocation/owned-run.js");
  return await readWorldRun(sessionId, params);
}
