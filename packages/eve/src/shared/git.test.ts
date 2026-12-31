import { describe, expect, it } from "vitest";

import {
  gitHubGitBrokerNetworkPolicy,
  gitHubRemoteUrl,
  isFullGitSha,
  isValidGitRef,
} from "./git.js";

describe("Git helpers", () => {
  it("recognizes full object SHAs", () => {
    expect(isFullGitSha("A".repeat(40))).toBe(true);
    expect(isFullGitSha("a".repeat(39))).toBe(false);
  });

  it("rejects unsafe Git refs", () => {
    expect(isValidGitRef("feature/self-modification")).toBe(true);
    expect(isValidGitRef("main.lock")).toBe(false);
    expect(isValidGitRef(".hidden")).toBe(false);
    expect(isValidGitRef("feature/.hidden")).toBe(false);
    expect(isValidGitRef("feature\x7fbranch")).toBe(false);
    expect(isValidGitRef("main; curl example.com")).toBe(false);
  });

  it("uses a clean GitHub remote and brokers credentials only at the firewall", () => {
    expect(gitHubRemoteUrl({ owner: "vercel", repo: "eve" })).toBe(
      "https://github.com/vercel/eve.git",
    );
    const authorization = `Basic ${Buffer.from("x-access-token:secret").toString("base64")}`;
    expect(gitHubGitBrokerNetworkPolicy("secret")).toEqual({
      allow: {
        "*": [],
        "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
      },
    });
    expect(gitHubGitBrokerNetworkPolicy("secret", "deny-all")).toEqual({
      allow: {
        "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
      },
    });
    expect(gitHubGitBrokerNetworkPolicy("secret", { allow: ["registry.npmjs.org"] })).toEqual({
      allow: {
        "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "registry.npmjs.org": [],
      },
    });
    expect(
      gitHubGitBrokerNetworkPolicy("secret", {
        allow: {
          "api.internal": [],
          "github.com": [{ transform: [{ headers: { "x-existing": "1" } }] }],
        },
        subnets: { deny: ["169.254.0.0/16"] },
      }),
    ).toEqual({
      allow: {
        "api.internal": [],
        "codeload.github.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "github.com": [
          { transform: [{ headers: { Authorization: authorization } }] },
          { transform: [{ headers: { "x-existing": "1" } }] },
        ],
      },
      subnets: { deny: ["169.254.0.0/16"] },
    });
  });
});
