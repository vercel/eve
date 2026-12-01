import { ConnectError, ConnectorInstallationRequiredError, getToken } from "@vercel/connect";
import { defineHook } from "eve/hooks";
import type { SandboxSession } from "eve/sandbox";

import extension from "../extension.ts";
import { authenticateVercel } from "../lib/credentials.ts";

type GetToken = typeof getToken;

export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      await authenticateTurn(extension.config, () => ctx.getSandbox());
    },
  },
});

export async function authenticateTurn(
  config: typeof extension.config,
  getSandbox: () => Promise<SandboxSession>,
  getConnectToken: GetToken = getToken,
): Promise<void> {
  const { vercel } = config;
  if (vercel === undefined) return;
  const sandbox = await getSandbox();

  let token: string;
  try {
    token = await getConnectToken(vercel.connector, { subject: { type: "app" } });
    if (token.length === 0) throw new Error("Connect returned an empty token");
  } catch (error) {
    throw connectTokenError(vercel.connector, error);
  }
  await authenticateVercel(sandbox, {
    token,
    delivery: vercel.delivery,
    broker: config.broker,
  });
}

function connectTokenError(connector: string, error: unknown): Error {
  const kind =
    error instanceof ConnectorInstallationRequiredError
      ? "connector installation is required"
      : error instanceof ConnectError
        ? "Connect rejected the token request"
        : "Connect token request failed";
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`${kind} for ${JSON.stringify(connector)}: ${detail}`, { cause: error });
}
