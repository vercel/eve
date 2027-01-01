import { describe, expect, it } from "vitest";

import {
  gitHubGitBrokerNetworkPolicy,
  gitHubRemoteUrl,
  isFullGitSha,
  isValidGitRef,
  normalizeGitHubWebBaseUrl,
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
  });

  it("supports GitHub Enterprise Server and Data Residency webBaseUrl values", () => {
    expect(
      gitHubRemoteUrl({
        owner: "acme",
        repo: "web",
        webBaseUrl: "https://github.acme.internal/",
      }),
    ).toBe("https://github.acme.internal/acme/web.git");

    const authorization = `Basic ${Buffer.from("x-access-token:secret").toString("base64")}`;
    expect(gitHubGitBrokerNetworkPolicy("secret", "https://github.acme.internal")).toEqual({
      allow: {
        "*": [],
        "github.acme.internal": [{ transform: [{ headers: { Authorization: authorization } }] }],
      },
    });
    expect(gitHubGitBrokerNetworkPolicy("secret", "https://acme.ghe.com")).toEqual({
      allow: {
        "*": [],
        "acme.ghe.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
        "codeload.acme.ghe.com": [{ transform: [{ headers: { Authorization: authorization } }] }],
      },
    });

    expect(() => normalizeGitHubWebBaseUrl("http://github.acme.internal")).toThrow(
      /must use https/u,
    );
    expect(() => normalizeGitHubWebBaseUrl("https://user:pass@github.acme.internal")).toThrow(
      /credentials/u,
    );
  });
});
