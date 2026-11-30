import type { SandboxConnection } from "#sandbox/provider.js";

const CONNECTION_DISPOSALS_GLOBAL_KEY = Symbol.for("eve.sandbox.connection-disposals");

type ConnectionDisposalsGlobal = typeof globalThis & {
  [CONNECTION_DISPOSALS_GLOBAL_KEY]?: WeakMap<SandboxConnection<object>, () => Promise<void>>;
};

const disposals = ((globalThis as ConnectionDisposalsGlobal)[CONNECTION_DISPOSALS_GLOBAL_KEY] ??=
  new WeakMap<SandboxConnection<object>, () => Promise<void>>());

export function withSandboxConnectionDisposal<Connection extends SandboxConnection<object>>(
  connection: Connection,
  dispose: () => Promise<void>,
): Connection {
  let pending: Promise<void> | undefined;
  disposals.set(connection, () => (pending ??= dispose()));
  return connection;
}

export function sandboxConnectionDisposal(
  connection: SandboxConnection<object>,
): (() => Promise<void>) | undefined {
  return disposals.get(connection);
}
