import { vercelOidc as outboundVercelOidc } from "eve/agents/auth";
import { defineDynamic, defineMcpClientConnection } from "eve/connections";

import { LATENCY_MS, SERVICE_ID, previewBypassHeaders, selfMcpUrl, sleep } from "../lib/fixture";

const getOidcHeaders = outboundVercelOidc();
const LOCAL_LOOPBACK_TOKEN = crypto.randomUUID();
const isHostedVercel = () =>
  Boolean(process.env.VERCEL) && process.env.VERCEL_ENV !== "development";

// A remote MCP server that needs a token, standing in for a ticket system: the agent's own MCP
// channel, over HTTP. Resolved per session so the URL is this deployment's, not the build host's.
export default defineDynamic(() =>
  defineMcpClientConnection({
    auth: {
      async getToken() {
        await sleep(LATENCY_MS.token);
        if (!isHostedVercel()) {
          return { expiresAt: Date.now() + 10 * 60_000, token: LOCAL_LOOPBACK_TOKEN };
        }
        const { headers } = await getOidcHeaders();
        const authorization = headers.authorization;
        if (!authorization?.startsWith("Bearer ")) {
          throw new Error(
            "Expected Bearer authorization header from eve/agents/auth vercelOidc().",
          );
        }
        return {
          expiresAt: Date.now() + 10 * 60_000,
          token: authorization.slice("Bearer ".length),
        };
      },
    },
    description: "The ticket system: customers' open support tickets.",
    headers: async () => {
      const headers = previewBypassHeaders();
      if (!isHostedVercel()) {
        return headers;
      }
      const oidc = await getOidcHeaders();
      const trustedIdp = oidc.headers["x-vercel-trusted-oidc-idp-token"];
      if (trustedIdp !== undefined) {
        headers["x-vercel-trusted-oidc-idp-token"] = trustedIdp;
      }
      return headers;
    },
    // One service account behind the token, for every session.
    instanceKey: SERVICE_ID,
    tools: { allow: ["get_ticket"] },
    url: selfMcpUrl(),
  }),
);
