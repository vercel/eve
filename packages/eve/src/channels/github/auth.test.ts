import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createGitHubAppJwt,
  createGitHubAppSlugResolver,
  createGitHubInstallationToken,
  normalizeGitHubPrivateKey,
  resolveGitHubAppId,
  resolveGitHubInstallationToken,
  resolveGitHubPrivateKey,
  resolveGitHubWebhookSecret,
} from "#channels/github/auth.js";

function keyPair(): { privateKey: string; publicKey: string } {
  const generated = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey: generated.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: generated.publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

describe("GitHub App auth helpers", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it("creates an RS256 GitHub App JWT", async () => {
    const { privateKey, publicKey } = keyPair();
    const jwt = await createGitHubAppJwt({
      appId: 12345,
      now: new Date("2026-06-01T00:00:00Z"),
      privateKey,
    });
    const [header, payload, signature] = jwt.split(".");

    expect(JSON.parse(Buffer.from(header!, "base64url").toString("utf8"))).toMatchObject({
      alg: "RS256",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"))).toMatchObject({
      iss: "12345",
    });

    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(createPublicKey(publicKey), Buffer.from(signature!, "base64url"))).toBe(
      true,
    );
  });

  it("exchanges and caches installation tokens", async () => {
    const { privateKey } = keyPair();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          expires_at: "2099-06-01T01:00:00Z",
          token: "ghs_installation",
        }),
      ),
    );

    const first = await createGitHubInstallationToken({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      appId: 1,
      installationId: 99,
      privateKey,
    });
    const second = await createGitHubInstallationToken({
      api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
      appId: 1,
      installationId: 99,
      privateKey,
    });

    expect(first).toBe("ghs_installation");
    expect(second).toBe("ghs_installation");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://github.test/app/installations/99/access_tokens",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("content-type")).toBeNull();
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toMatch(
      /^Bearer .+\..+\..+$/u,
    );
  });

  it("scopes installation tokens by repositories and permissions and caches scopes separately", async () => {
    const { privateKey } = keyPair();
    let issued = 0;
    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            expires_at: "2099-06-01T01:00:00Z",
            token: `ghs_scoped_${++issued}`,
          }),
        ),
    );
    const api = { apiBaseUrl: "https://github.scoped.test", fetch: fetchMock };

    const general = await createGitHubInstallationToken({
      api,
      appId: 2,
      installationId: 101,
      privateKey,
    });
    const eveRead = await resolveGitHubInstallationToken({
      api,
      credentials: { appId: 2, privateKey },
      installationId: 101,
      permissions: { contents: "read" },
      repositories: ["eve"],
    });
    const eveReadCached = await createGitHubInstallationToken({
      api,
      appId: 2,
      installationId: 101,
      permissions: { contents: "read" },
      privateKey,
      repositories: ["eve"],
    });
    const otherRepoRead = await createGitHubInstallationToken({
      api,
      appId: 2,
      installationId: 101,
      permissions: { contents: "read" },
      privateKey,
      repositories: ["other"],
    });
    const eveWrite = await createGitHubInstallationToken({
      api,
      appId: 2,
      installationId: 101,
      permissions: { contents: "write" },
      privateKey,
      repositories: ["eve"],
    });
    const multiRepoFirst = await createGitHubInstallationToken({
      api,
      appId: 2,
      installationId: 101,
      permissions: { contents: "read", metadata: "read" },
      privateKey,
      repositories: ["beta", "alpha"],
    });
    const multiRepoCanonical = await createGitHubInstallationToken({
      api,
      appId: 2,
      installationId: 101,
      permissions: { metadata: "read", contents: "read" },
      privateKey,
      repositories: ["alpha", "beta"],
    });

    expect(general).toBe("ghs_scoped_1");
    expect(eveRead).toBe("ghs_scoped_2");
    expect(eveReadCached).toBe("ghs_scoped_2");
    expect(otherRepoRead).toBe("ghs_scoped_3");
    expect(eveWrite).toBe("ghs_scoped_4");
    expect(multiRepoFirst).toBe("ghs_scoped_5");
    expect(multiRepoCanonical).toBe("ghs_scoped_5");
    expect(fetchMock).toHaveBeenCalledTimes(5);

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("content-type")).toBeNull();

    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("content-type")).toBe(
      "application/json",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      permissions: { contents: "read" },
      repositories: ["eve"],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      permissions: { contents: "read" },
      repositories: ["other"],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
      permissions: { contents: "write" },
      repositories: ["eve"],
    });
    expect(JSON.parse(String(fetchMock.mock.calls[4]?.[1]?.body))).toEqual({
      permissions: { contents: "read", metadata: "read" },
      repositories: ["beta", "alpha"],
    });
  });

  it("evicts expired entries and bounds installationTokenCache size", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
      const { privateKey } = keyPair();
      let issued = 0;
      const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as { repositories?: string[] })
          : {};
        const repo = body.repositories?.[0] ?? "";
        const ttlMs = repo === "expiring" ? 120_000 : 3_600_000;
        return new Response(
          JSON.stringify({
            expires_at: new Date(Date.now() + ttlMs).toISOString(),
            token: `ghs_bounded_${++issued}`,
          }),
        );
      });
      const api = { apiBaseUrl: "https://github.bounded.test", fetch: fetchMock };

      const expiringToken = await createGitHubInstallationToken({
        api,
        appId: 3,
        installationId: 202,
        privateKey,
        repositories: ["expiring"],
      });
      expect(expiringToken).toBe("ghs_bounded_1");

      vi.advanceTimersByTime(120_000);

      const firstFresh = await createGitHubInstallationToken({
        api,
        appId: 3,
        installationId: 202,
        privateKey,
        repositories: ["repo-0"],
      });
      expect(firstFresh).toBe("ghs_bounded_2");

      for (let index = 1; index < 1_000; index += 1) {
        await createGitHubInstallationToken({
          api,
          appId: 3,
          installationId: 202,
          privateKey,
          repositories: [`repo-${index}`],
        });
      }
      expect(fetchMock).toHaveBeenCalledTimes(1_001);

      const stillCached = await createGitHubInstallationToken({
        api,
        appId: 3,
        installationId: 202,
        privateKey,
        repositories: ["repo-0"],
      });
      expect(stillCached).toBe(firstFresh);
      expect(fetchMock).toHaveBeenCalledTimes(1_001);

      await createGitHubInstallationToken({
        api,
        appId: 3,
        installationId: 202,
        privateKey,
        repositories: ["repo-1000"],
      });
      expect(fetchMock).toHaveBeenCalledTimes(1_002);

      const evicted = await createGitHubInstallationToken({
        api,
        appId: 3,
        installationId: 202,
        privateKey,
        repositories: ["repo-1"],
      });
      expect(evicted).toBe("ghs_bounded_1003");
      expect(fetchMock).toHaveBeenCalledTimes(1_003);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a Connect-supplied installation token without minting one", async () => {
    const fetchMock = vi.fn();

    await expect(
      resolveGitHubInstallationToken({
        api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
        credentials: { installationToken: "ghs_connect" },
        installationId: undefined,
      }),
    ).resolves.toBe("ghs_connect");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves a function-form installation token without an installationId", async () => {
    const fetchMock = vi.fn();
    const installationToken = vi.fn().mockResolvedValue("ghs_lazy");

    await expect(
      resolveGitHubInstallationToken({
        api: { apiBaseUrl: "https://github.test", fetch: fetchMock },
        credentials: { installationToken },
        installationId: undefined,
      }),
    ).resolves.toBe("ghs_lazy");
    expect(installationToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires an installationId when no installation token is supplied", async () => {
    await expect(
      resolveGitHubInstallationToken({ credentials: {}, installationId: undefined }),
    ).rejects.toThrow(/installationId is required/u);
  });

  it("normalizes escaped private-key newlines and resolves env fallbacks", async () => {
    vi.stubEnv("GITHUB_APP_ID", "42");
    vi.stubEnv("GITHUB_APP_PRIVATE_KEY", "line1\\nline2");
    vi.stubEnv("GITHUB_WEBHOOK_SECRET", "secret");

    await expect(resolveGitHubAppId()).resolves.toBe("42");
    await expect(resolveGitHubPrivateKey()).resolves.toBe("line1\nline2");
    await expect(resolveGitHubWebhookSecret()).resolves.toBe("secret");
    expect(normalizeGitHubPrivateKey("a\\nb")).toBe("a\nb");
  });

  it.each(["", "   "])("rejects empty or whitespace installation tokens (%j)", async (blank) => {
    await expect(
      resolveGitHubInstallationToken({
        credentials: { installationToken: blank },
        installationId: undefined,
      }),
    ).rejects.toThrow(/installationToken must not be empty/u);
    await expect(
      resolveGitHubInstallationToken({
        credentials: { installationToken: () => blank },
        installationId: undefined,
      }),
    ).rejects.toThrow(/installationToken must not be empty/u);
    await expect(
      resolveGitHubInstallationToken({
        credentials: { installationToken: async () => blank },
        installationId: undefined,
      }),
    ).rejects.toThrow(/installationToken must not be empty/u);
  });

  it.each(["", "   "])(
    "rejects callbacks resolving to %j across GitHub credential resolvers",
    async (blank) => {
      await expect(resolveGitHubAppId(async () => blank)).rejects.toThrow("GITHUB_APP_ID");
      await expect(resolveGitHubPrivateKey(async () => blank)).rejects.toThrow(
        "GITHUB_APP_PRIVATE_KEY",
      );
      await expect(resolveGitHubWebhookSecret(async () => blank)).rejects.toThrow(
        "GITHUB_WEBHOOK_SECRET",
      );
    },
  );

  describe("createGitHubAppSlugResolver", () => {
    it("reads a lazy credentials.appSlug once and serves it from the cache afterwards", async () => {
      const appSlug = vi.fn<() => Promise<string>>().mockResolvedValue(" eve-bot ");
      const resolve = createGitHubAppSlugResolver({ credentials: { appSlug } });
      await expect(resolve()).resolves.toBe("eve-bot");
      await expect(resolve()).resolves.toBe("eve-bot");
      expect(appSlug).toHaveBeenCalledTimes(1);
    });

    it("rejects with the source's own error when a lazy source fails, and reads it again on the next call", async () => {
      const appSlug = vi
        .fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error("secret store down"))
        .mockResolvedValueOnce("eve-bot");
      const resolve = createGitHubAppSlugResolver({ credentials: { appSlug } });
      await expect(resolve()).rejects.toThrow("secret store down");
      await expect(resolve()).resolves.toBe("eve-bot");
      expect(appSlug).toHaveBeenCalledTimes(2);
    });

    it("resolves to undefined when neither credentials.appSlug nor GITHUB_APP_SLUG names the App", async () => {
      const resolve = createGitHubAppSlugResolver({});
      await expect(resolve()).resolves.toBeUndefined();
    });
  });
});
