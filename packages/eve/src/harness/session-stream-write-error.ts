export class SessionStreamWriteError extends Error {
  constructor(cause: unknown) {
    super(
      `A session stream write failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name =
      cause instanceof Error && cause.name === "AbortError"
        ? "AbortError"
        : "SessionStreamWriteError";
  }
}

export function findSessionStreamWriteError(error: unknown): SessionStreamWriteError | undefined {
  const seen = new Set<unknown>();
  for (let current = error; typeof current === "object" && current !== null;) {
    if (current instanceof SessionStreamWriteError) return current;
    if (seen.has(current)) return undefined;
    seen.add(current);
    current = (current as { readonly cause?: unknown }).cause;
  }
  return undefined;
}

export function throwIfSessionStreamDead(error: unknown): void {
  const dead = findSessionStreamWriteError(error);
  if (dead !== undefined) throw dead;
}
