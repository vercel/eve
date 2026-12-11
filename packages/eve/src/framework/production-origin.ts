export const DEFAULT_HOST_PRODUCTION_PORT = 4274;

export interface HostProductionOriginResult {
  readonly kind: "configured" | "local";
  readonly origin: string;
}

function normalizeOrigin(origin: string): string {
  return new URL(origin).origin;
}

export function resolveHostProductionOrigin(input: {
  readonly originEnv: string;
  readonly portEnv: string;
  readonly portOffset?: number;
}): HostProductionOriginResult {
  const configuredOrigin = process.env[input.originEnv];
  if (configuredOrigin !== undefined && configuredOrigin.trim().length > 0) {
    return {
      kind: "configured",
      origin: normalizeOrigin(configuredOrigin.trim()),
    };
  }

  const configuredPort = process.env[input.portEnv];
  let basePort = DEFAULT_HOST_PRODUCTION_PORT;
  if (configuredPort !== undefined && configuredPort.trim().length > 0) {
    const trimmedPort = configuredPort.trim();
    const port = Number.parseInt(trimmedPort, 10);
    if (String(port) !== trimmedPort || port < 1 || port > 65_535) {
      throw new Error(`${input.portEnv} must be an integer between 1 and 65535.`);
    }
    basePort = port;
  }

  const port = basePort + (input.portOffset ?? 0);
  if (port < 1 || port > 65_535) {
    throw new Error(`${input.portEnv} plus the eve agent count exceeds 65535.`);
  }

  return {
    kind: "local",
    origin: `http://127.0.0.1:${String(port)}`,
  };
}
