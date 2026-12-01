import type { SandboxConnection } from "#sandbox/provider.js";

export interface SandboxConnectionPooling<
  Connection extends SandboxConnection = SandboxConnection<object>,
> {
  readonly isReusable?: () => boolean;
  readonly reopen: () => Connection;
}

const disposals = new WeakMap<SandboxConnection, () => Promise<void>>();
const poolings = new WeakMap<SandboxConnection, SandboxConnectionPooling>();

export function withSandboxConnectionDisposal<Connection extends SandboxConnection>(
  connection: Connection,
  dispose: () => Promise<void>,
  pooling?: SandboxConnectionPooling<Connection>,
): Connection {
  let pending: Promise<void> | undefined;
  disposals.set(connection, () => (pending ??= dispose()));
  if (pooling !== undefined) {
    poolings.set(connection, pooling as SandboxConnectionPooling);
  }
  return connection;
}

export function withSandboxConnectionPooling<Connection extends SandboxConnection>(
  connection: Connection,
  pooling: SandboxConnectionPooling<Connection>,
): Connection {
  poolings.set(connection, pooling as SandboxConnectionPooling);
  return connection;
}

export function sandboxConnectionDisposal(
  connection: SandboxConnection,
): (() => Promise<void>) | undefined {
  return disposals.get(connection);
}

export function sandboxConnectionPooling(
  connection: SandboxConnection,
): SandboxConnectionPooling | undefined {
  return poolings.get(connection);
}
