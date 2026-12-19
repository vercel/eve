import assert from "node:assert/strict";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { gitHubAppTokenProvider } from "../../extension/lib/github-app-auth.ts";

function createKeyPair() {
  const generated = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey: generated.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: generated.publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

test("gitHubAppTokenProvider mints and caches repository-scoped installation tokens with RS256 JWTs", async () => {
  const { privateKey, publicKey } = createKeyPair();
  const requests: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const provider = gitHubAppTokenProvider({
    appId: 4242,
    host: "github.acme.internal",
    privateKey,
    fetch: async (input, init) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get("authorization");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method: init?.method ?? "GET", auth, body });
      if (url.endsWith("/repos/acme/widgets/installation")) {
        return Response.json({ id: 9001 });
      }
      if (url.endsWith("/app/installations/9001/access_tokens")) {
        return Response.json({ expires_at: "2099-01-01T00:00:00Z", token: "ghs_scoped_token" });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const first = await provider({
    owner: "acme",
    name: "widgets",
    repository: "acme/widgets",
    permissions: ["contents:write", "pull_requests:write"],
  });
  const second = await provider({
    owner: "acme",
    name: "widgets",
    repository: "acme/widgets",
    permissions: ["pull_requests:write", "contents:write"],
  });

  assert.equal(first, "ghs_scoped_token");
  assert.equal(second, "ghs_scoped_token");
  assert.equal(requests.length, 2);
  assert.equal(
    requests[0]!.url,
    "https://github.acme.internal/api/v3/repos/acme/widgets/installation",
  );
  assert.equal(
    requests[1]!.url,
    "https://github.acme.internal/api/v3/app/installations/9001/access_tokens",
  );
  assert.deepEqual(requests[1]!.body, {
    permissions: { contents: "write", pull_requests: "write" },
    repositories: ["widgets"],
  });

  const jwt = requests[0]!.auth?.replace(/^Bearer /u, "") ?? "";
  const [header, payload, signature] = jwt.split(".");
  assert.ok(header && payload && signature);
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  assert.equal(
    verifier.verify(createPublicKey(publicKey), Buffer.from(signature, "base64url")),
    true,
  );
  assert.equal(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).iss, "4242");
});

test("gitHubAppTokenProvider falls back from org to user installation lookup for owner-only targets", async () => {
  const { privateKey } = createKeyPair();
  const urls: string[] = [];
  const provider = gitHubAppTokenProvider({
    appId: "7",
    privateKey,
    fetch: async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/orgs/octocat/installation")) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      if (url.endsWith("/users/octocat/installation")) {
        return Response.json({ id: 55 });
      }
      if (url.endsWith("/app/installations/55/access_tokens")) {
        return Response.json({ expires_at: "2099-01-01T00:00:00Z", token: "ghs_owner_token" });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const token = await provider({ owner: "octocat", name: null, repository: null });
  assert.equal(token, "ghs_owner_token");
  assert.deepEqual(urls, [
    "https://api.github.com/orgs/octocat/installation",
    "https://api.github.com/users/octocat/installation",
    "https://api.github.com/app/installations/55/access_tokens",
  ]);
});

test("gitHubAppTokenProvider rejects malformed permission strings", async () => {
  const { privateKey } = createKeyPair();
  const provider = gitHubAppTokenProvider({
    appId: 1,
    privateKey,
    fetch: async () => Response.json({ id: 1 }),
  });

  await assert.rejects(
    async () =>
      await provider({
        owner: "acme",
        name: "web",
        repository: "acme/web",
        permissions: ["invalid"],
      }),
    /Expected "<scope>:<level>"/u,
  );
});
