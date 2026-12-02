const EVE_SVELTEKIT_PRODUCTION_ORIGIN_ENV = "EVE_SVELTEKIT_PRODUCTION_ORIGIN";
const EVE_SVELTEKIT_PRODUCTION_PORT_ENV = "EVE_SVELTEKIT_PRODUCTION_PORT";
const DEFAULT_EVE_SVELTEKIT_PRODUCTION_PORT = 4274;

function readLocalProductionPort(): number {
  const configuredPort = process.env[EVE_SVELTEKIT_PRODUCTION_PORT_ENV];
  if (configuredPort === undefined || configuredPort.trim().length === 0) {
    return DEFAULT_EVE_SVELTEKIT_PRODUCTION_PORT;
  }

  const port = Number.parseInt(configuredPort, 10);
  if (String(port) !== configuredPort.trim() || port < 1 || port > 65_535) {
    throw new Error(`${EVE_SVELTEKIT_PRODUCTION_PORT_ENV} must be an integer between 1 and 65535.`);
  }

  return port;
}

export function resolveProductionOrigin(): string {
  const configuredOrigin = process.env[EVE_SVELTEKIT_PRODUCTION_ORIGIN_ENV];
  if (configuredOrigin !== undefined && configuredOrigin.trim().length > 0) {
    return new URL(configuredOrigin.trim()).origin;
  }

  return `http://127.0.0.1:${String(readLocalProductionPort())}`;
}
