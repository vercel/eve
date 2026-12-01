#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { cliFailure, isMain } from "./cli.mjs";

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

  const idToken = await readToken(
    fetchImpl,
    requestUrl,
    {
      headers: { Authorization: `Bearer ${requestToken}`, Accept: "application/json" },
    },
    "GitHub OIDC token request",
    "GitHub OIDC token response",
    "value",
  );

  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    client_id: VERCEL_VCR_CLIENT_ID,
    subject_token_type: ID_TOKEN_TYPE,
    requested_token_type: ACCESS_TOKEN_TYPE,
    team_id_or_slug: teamId,
    subject_token: idToken,
  });
  return readToken(
    fetchImpl,
    `${vercelApi}/login/oauth/token`,
    { method: "POST", body },
    "Vercel OIDC token exchange",
    "Vercel OIDC token exchange response",
    "access_token",
  );
}

async function readToken(fetchImpl, url, options, operation, responseName, field) {
  const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(30_000) });
  if (!response.ok)
    throw new Error(
      `${operation} failed with HTTP ${response.status}: ${truncate(await response.text())}`,
    );
  const payload = await response.json();
  if (typeof payload?.[field] !== "string" || !payload[field])
    throw new Error(`${responseName} did not include ${field}`);
  return payload[field];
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

if (isMain(import.meta.url)) main().catch(cliFailure);
