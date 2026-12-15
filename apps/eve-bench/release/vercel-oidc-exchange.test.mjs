import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { exchangeVercelToken } from "./vercel-oidc-exchange.mjs";

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    return await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test("exchanges the GitHub OIDC token using Vercel's documented grant", async () => {
  const requests = [];
  const token = await withServer(
    async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push({
        url: request.url,
        method: request.method,
        authorization: request.headers.authorization,
        body,
      });
      response.setHeader("content-type", "application/json");
      if (request.url === "/oidc") response.end(JSON.stringify({ value: "github-id-token" }));
      else response.end(JSON.stringify({ access_token: "short-lived-vercel-token" }));
    },
    async (origin) =>
      exchangeVercelToken({
        teamId: "team_fixture",
        env: {
          ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/oidc`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "github-request-token",
        },
        vercelApi: origin,
      }),
  );

  assert.equal(token, "short-lived-vercel-token");
  assert.equal(requests[0].authorization, "Bearer github-request-token");
  const exchange = new URLSearchParams(requests[1].body);
  assert.equal(exchange.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange");
  assert.equal(exchange.get("client_id"), "cl_inrfNy8noLlhRrGbPEm0z47woXNcJVZ0");
  assert.equal(exchange.get("subject_token"), "github-id-token");
  assert.equal(exchange.get("team_id_or_slug"), "team_fixture");
});

test("reports Vercel exchange HTTP failures without inventing a token", async () => {
  await withServer(
    (request, response) => {
      if (request.url === "/oidc") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ value: "github-id-token" }));
        return;
      }
      response.statusCode = 403;
      response.end("policy did not match");
    },
    async (origin) => {
      await assert.rejects(
        exchangeVercelToken({
          teamId: "team_fixture",
          env: {
            ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/oidc`,
            ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
          },
          vercelApi: origin,
        }),
        /Vercel OIDC token exchange failed with HTTP 403: policy did not match/u,
      );
    },
  );
});

test("missing GitHub OIDC environment gives actionable authentication guidance", async () => {
  await assert.rejects(
    exchangeVercelToken({ teamId: "team_fixture", env: {} }),
    /permissions: id-token: write.*Vercel team OIDC policy.*vercel-token/u,
  );
});
