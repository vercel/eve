import type { SandboxConnection } from "#sandbox/provider.js";

const disposals = new WeakMap<SandboxConnection, () => Promise<void>>();
const reopeners = new WeakMap<SandboxConnection, () => SandboxConnection<object>>();

export function withSandboxConnectionDisposal<Connection extends SandboxConnection>(
  connection: Connection,
  dispose: () => Promise<void>,
  options?: { readonly reopen?: () => Connection },
): Connection {
  let pending: Promise<void> | undefined;
  disposals.set(connection, () => (pending ??= dispose()));
  if (options?.reopen !== undefined) {
    reopeners.set(connection, options.reopen as () => SandboxConnection<object>);
  }
  return connection;
}

export function sandboxConnectionDisposal(
  connection: SandboxConnection,
): (() => Promise<void>) | undefined {
  return disposals.get(connection);
}

export function sandboxConnectionReopener(
  connection: SandboxConnection,
): (() => SandboxConnection<object>) | undefined {
  return reopeners.get(connection);
}
