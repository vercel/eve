import { afterEach, describe, expect, it, vi } from "vitest";

import type { SessionAuthContext } from "#context/keys.js";
import { dynamicEvaluate } from "#dynamic/definition.js";
import { normalizeDynamicSubagentAgentConfig } from "#runtime/subagents/dynamic-agent-config.js";

import selfModification from "../../extension.js";
import remoteModifyAgent from "./agent.js";

const authorizedPrincipal: SessionAuthContext = {
  attributes: {},
  authenticator: "photon",
  principalId: "owner@example.com",
  principalType: "user",
};

const otherPrincipal: SessionAuthContext = {
  attributes: {},
  authenticator: "photon",
  principalId: "guest@example.com",
  principalType: "user",
};

const savedEnvironment = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnvironment };
});

function createContext(
  principal: SessionAuthContext | null = authorizedPrincipal,
  steeredBy?: readonly SessionAuthContext[],
) {
  return {
    channel: { kind: "photon", metadata: {} },
    memo: async <T>(_key: unknown, fn: () => Promise<T>) => await fn(),
    messages: async () => [],
    model: { id: "google/gemini-4-neon" },
    session: {
      auth: {
        current: principal,
        initiator: principal,
        ...(steeredBy !== undefined && { steeredBy }),
      },
      id: "session",
    },
    turn: { id: "turn-1" },
  } as never;
}

describe("self-modification remote agent", () => {
  it("returns a dynamic subagent definition accepted by normalizeDynamicSubagentAgentConfig", async () => {
    delete process.env.EVE_DEV;
    process.env.EVE_SELF_MODIFICATION_GITHUB_TOKEN = "ghp_test_token";
    selfModification({
      authorize: () => true,
      credentials: { pat: true },
      model: "anthropic/claude-sonnet-5",
      reasoning: "medium",
      source: {
        git: { directory: ".", repository: "github.com/vercel/eve" },
      },
      target: { branch: "main" },
    });

    const value = await dynamicEvaluate(remoteModifyAgent)(createContext());
    expect(value).not.toBeNull();

    const normalized = await normalizeDynamicSubagentAgentConfig({
      modelMetadata: async () =>
        ({
          fetchedAt: null,
          models: [
            {
              providers: [
                {
                  contextWindowTokens: 200_000,
                  provider: "anthropic",
                  providerModelId: "claude-sonnet-5",
                },
              ],
              slug: "anthropic/claude-sonnet-5",
            },
          ],
          providerAliases: {},
        }) as never,
      name: "self-modification-remote__modify",
      state: { get: () => undefined } as never,
      value,
    });

    expect(normalized.model).toMatchObject({ id: "anthropic/claude-sonnet-5" });
    expect(normalized.reasoning).toBe("medium");
  });

  it("returns null when the caller is not authorized", async () => {
    delete process.env.EVE_DEV;
    process.env.EVE_SELF_MODIFICATION_GITHUB_TOKEN = "ghp_test_token";
    selfModification({
      authorize: () => false,
      credentials: { pat: true },
      source: {
        git: { directory: ".", repository: "github.com/vercel/eve" },
      },
      target: { branch: "main" },
    });

    await expect(dynamicEvaluate(remoteModifyAgent)(createContext())).resolves.toBeNull();
  });

  it("returns null without calling authorize while another participant steers the turn", async () => {
    delete process.env.EVE_DEV;
    process.env.EVE_SELF_MODIFICATION_GITHUB_TOKEN = "ghp_test_token";
    const authorize = vi.fn(() => true);
    selfModification({
      authorize,
      credentials: { pat: true },
      source: {
        git: { directory: ".", repository: "github.com/vercel/eve" },
      },
      target: { branch: "main" },
    });

    await expect(
      dynamicEvaluate(remoteModifyAgent)(createContext(authorizedPrincipal, [otherPrincipal])),
    ).resolves.toBeNull();
    expect(authorize).not.toHaveBeenCalled();
  });
});
