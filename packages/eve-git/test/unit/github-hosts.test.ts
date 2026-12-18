import assert from "node:assert/strict";
import test from "node:test";

import { normalizeGitHubHost, resolveGitHubEndpoints } from "../../extension/lib/github-hosts.ts";

test("resolves github.com, *.ghe.com, and GitHub Enterprise Server endpoints", () => {
  assert.deepEqual(resolveGitHubEndpoints(), {
    apiBaseUrl: "https://api.github.com",
    apiHost: "api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    host: "github.com",
    isEnterprise: false,
    uploadsHost: "uploads.github.com",
    webOrigin: "https://github.com",
  });

  assert.deepEqual(resolveGitHubEndpoints({ host: "Acme.GHE.com" }), {
    apiBaseUrl: "https://api.acme.ghe.com",
    apiHost: "api.acme.ghe.com",
    graphqlUrl: "https://api.acme.ghe.com/graphql",
    host: "acme.ghe.com",
    isEnterprise: true,
    uploadsHost: "uploads.acme.ghe.com",
    webOrigin: "https://acme.ghe.com",
  });

  assert.deepEqual(resolveGitHubEndpoints({ host: "github.acme.internal" }), {
    apiBaseUrl: "https://github.acme.internal/api/v3",
    apiHost: "github.acme.internal",
    graphqlUrl: "https://github.acme.internal/api/graphql",
    host: "github.acme.internal",
    isEnterprise: true,
    uploadsHost: "github.acme.internal",
    webOrigin: "https://github.acme.internal",
  });

  assert.deepEqual(
    resolveGitHubEndpoints({
      apiBaseUrl: "https://proxy.acme.internal/api/v3/",
      host: "github.acme.internal",
    }),
    {
      apiBaseUrl: "https://proxy.acme.internal/api/v3",
      apiHost: "proxy.acme.internal",
      graphqlUrl: "https://proxy.acme.internal/api/graphql",
      host: "github.acme.internal",
      isEnterprise: true,
      uploadsHost: "github.acme.internal",
      webOrigin: "https://github.acme.internal",
    },
  );
});

test("rejects malformed GitHub hosts and apiBaseUrl values", () => {
  for (const host of [
    "https://github.acme.internal",
    "github.acme.internal/path",
    "user@github.acme.internal",
    "*.github.com",
  ]) {
    assert.throws(() => normalizeGitHubHost(host), /Invalid GitHub host/u, host);
  }
  assert.throws(
    () => resolveGitHubEndpoints({ apiBaseUrl: "http://github.acme.internal" }),
    /must use https/u,
  );
  assert.throws(
    () => resolveGitHubEndpoints({ apiBaseUrl: "https://user:pass@github.acme.internal" }),
    /credentials/u,
  );
});
