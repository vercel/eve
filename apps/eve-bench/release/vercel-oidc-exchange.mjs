#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const VERCEL_VCR_CLIENT_ID = "cl_inrfNy8noLlhRrGbPEm0z47woXNcJVZ0";

export async function exchangeVercelToken({
  teamId,
  env = process.env,
  fetchImpl = fetch,
  vercelApi = "https://api.vercel.com",
} = {}) {
  if (!teamId) throw new Error("vercel-team-id is required for Vercel OIDC token exchange");
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new Error(
      "GitHub OIDC context is unavailable. Set permissions: id-token: write and configure a matching Vercel team OIDC policy, or pass vercel-token.",
    );
  }

  const oidcResponse = await fetchImpl(requestUrl, {
    headers: { Authorization: `Bearer ${requestToken}`, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!oidcResponse.ok) {
    throw new Error(
      `GitHub OIDC token request failed with HTTP ${oidcResponse.status}: ${truncate(await oidcResponse.text())}`,
    );
  }
  const oidc = await oidcResponse.json();
  if (!oidc || typeof oidc.value !== "string" || !oidc.value) {
    throw new Error("GitHub OIDC token response did not include value");
  }

  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    client_id: VERCEL_VCR_CLIENT_ID,
    subject_token_type: ID_TOKEN_TYPE,
    requested_token_type: ACCESS_TOKEN_TYPE,
    team_id_or_slug: teamId,
    subject_token: oidc.value,
  });
  const exchange = await fetchImpl(`${vercelApi}/login/oauth/token`, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(30_000),
  });
  if (!exchange.ok) {
    throw new Error(
      `Vercel OIDC token exchange failed with HTTP ${exchange.status}: ${truncate(await exchange.text())}`,
    );
  }
  const payload = await exchange.json();
  if (!payload || typeof payload.access_token !== "string" || !payload.access_token) {
    throw new Error("Vercel OIDC token exchange response did not include access_token");
  }
  return payload.access_token;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [teamId] = argv;
  const token = await exchangeVercelToken({ teamId, env });
  process.stdout.write(`::add-mask::${token}\n`);
  if (!env.GITHUB_ENV)
    throw new Error("GITHUB_ENV is unavailable; cannot export the exchanged Vercel token");
  await appendFile(
    env.GITHUB_ENV,
    `VERCEL_TOKEN<<__EVE_BENCH_TOKEN__\n${token}\n__EVE_BENCH_TOKEN__\n`,
  );
}

function truncate(value) {
  const compact = String(value).trim();
  return compact.length <= 1_000 ? compact : `${compact.slice(0, 1_000)}…`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
