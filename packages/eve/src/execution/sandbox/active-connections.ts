import { toErrorMessage } from "#shared/errors.js";

interface ActiveSandboxConnection {
  stop(): Promise<void>;
}

const activeConnections = new Map<string, ActiveSandboxConnection>();
const keyOf = (input: { readonly providerName: string; readonly sessionId: string }) =>
  `${input.providerName}\0${input.sessionId}`;

export function trackActiveSandboxConnection(input: {
  readonly connection: ActiveSandboxConnection;
  readonly providerName: string;
  readonly sessionId: string;
}): void {
  activeConnections.set(keyOf(input), input.connection);
}

export function untrackActiveSandboxConnection(input: {
  readonly connection?: ActiveSandboxConnection;
  readonly providerName: string;
  readonly sessionId: string;
}): void {
  const key = keyOf(input);
  if (input.connection === undefined || activeConnections.get(key) === input.connection) {
    activeConnections.delete(key);
  }
}

export async function shutdownActiveSandboxConnections(input?: {
  readonly log?: (message: string) => void;
}): Promise<void> {
  const entries = [...activeConnections.entries()];
  activeConnections.clear();
  const results = await Promise.allSettled(entries.map(([, conn]) => conn.stop()));
  for (const [index, result] of results.entries()) {
    if (result.status === "rejected") {
      input?.log?.(
        `failed to shut down sandbox "${entries[index]?.[0] ?? "unknown"}": ${toErrorMessage(result.reason)}`,
      );
    }
  }
}
