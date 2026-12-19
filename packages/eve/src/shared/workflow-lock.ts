export interface WorkflowLockOptions {
  readonly concurrency?: number;
  readonly lease?: string | number;
}

export function sanitizeWorkflowLockOptions(options: unknown): WorkflowLockOptions | undefined {
  if (options === undefined) return undefined;
  if (options === null || typeof options !== "object") {
    throw new TypeError("lock() expects an options object: { concurrency, lease }");
  }
  const record = options as Record<string, unknown>;
  for (const name of Object.keys(record)) {
    if (name !== "concurrency" && name !== "lease") {
      throw new RangeError("lock(): unknown option. The options are concurrency and lease.");
    }
  }
  return {
    ...(record.concurrency !== undefined && { concurrency: record.concurrency as number }),
    ...(record.lease !== undefined && { lease: record.lease as string | number }),
  };
}
