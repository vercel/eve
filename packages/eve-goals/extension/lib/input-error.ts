export class GoalInputError extends Error {
  override readonly name = "AgentInputError";
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status = 400, code?: string) {
    super(message);
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export function goalFailure(error: unknown) {
  if (!(error instanceof Error) || typeof (error as { status?: unknown }).status !== "number")
    throw error;
  const code = (error as { code?: unknown }).code;
  const result: { ok: false; error: string; code?: string } = {
    ok: false,
    error: error.message,
  };
  if (typeof code === "string") result.code = code;
  return result;
}
