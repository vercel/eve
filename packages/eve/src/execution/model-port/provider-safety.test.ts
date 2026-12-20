import { describe, expect, it } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import { buildGatewayAttributionHeaders } from "#internal/gateway-model.js";
import { gatewayAgentTag } from "#execution/model-port/call/model.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import {
  mergeGatewayTranscriptSuppression,
  mergeProviderSafetyIdentifier,
  resolveCallProviderOptions,
} from "#execution/model-port/provider-safety.js";
import { invocationOwnerKey } from "#execution/invocation/metadata.js";

const auth: SessionAuthContext = {
  attributes: { email: "user@example.com" },
  authenticator: "oidc",
  issuer: "https://issuer.example.com",
  principalId: "user_123",
  principalType: "user",
  subject: "subject_123",
};

describe("mergeProviderSafetyIdentifier", () => {
  it("preserves an authored OpenAI safety identifier", () => {
    const providerOptions = {
      gateway: { caching: "auto" },
      openai: { safetyIdentifier: "authored", store: false },
    };

    expect(mergeProviderSafetyIdentifier("openai", providerOptions, auth)).toEqual(providerOptions);
  });

  it("treats an authored OpenAI null as explicit", () => {
    const providerOptions = { openai: { safetyIdentifier: null } };

    expect(mergeProviderSafetyIdentifier("openai", providerOptions, auth)).toEqual(providerOptions);
  });

  it("sets the OpenAI safety identifier while preserving other options", () => {
    const result = mergeProviderSafetyIdentifier(
      "openai",
      {
        gateway: { caching: "auto" },
        openai: { store: false },
      },
      auth,
    );

    expect(result).toEqual({
      gateway: { caching: "auto" },
      openai: {
        safetyIdentifier: invocationOwnerKey(auth),
        store: false,
      },
    });
    expect(JSON.stringify(result)).not.toContain(auth.principalId);
  });

  it("preserves an authored Anthropic user ID", () => {
    const providerOptions = {
      anthropic: {
        metadata: { userId: "authored" },
        thinking: { type: "adaptive" },
      },
    };

    expect(mergeProviderSafetyIdentifier("anthropic", providerOptions, auth)).toEqual(
      providerOptions,
    );
  });

  it("sets the Anthropic user ID while preserving other options", () => {
    const result = mergeProviderSafetyIdentifier(
      "anthropic",
      {
        gateway: { caching: "auto" },
        anthropic: { thinking: { type: "adaptive" } },
      },
      auth,
    );

    expect(result).toEqual({
      gateway: { caching: "auto" },
      anthropic: {
        metadata: { userId: invocationOwnerKey(auth) },
        thinking: { type: "adaptive" },
      },
    });
    expect(JSON.stringify(result)).not.toContain(auth.principalId);
  });

  it("does not add a safety identifier for another provider", () => {
    const providerOptions = { google: { structuredOutputs: true } };

    expect(mergeProviderSafetyIdentifier("google", providerOptions, auth)).toBe(providerOptions);
  });

  it("does not add a safety identifier without an active caller", () => {
    const providerOptions = { anthropic: { thinking: { type: "adaptive" } } };

    expect(mergeProviderSafetyIdentifier("anthropic", providerOptions, null)).toBe(providerOptions);
  });
});

describe("resolveCallProviderOptions", () => {
  const openai: ModelProfile = {
    anthropicCache: undefined,
    filesOutsideToolResults: false,
    gateway: false,
    googleSearchDropsTools: false,
    nativeCompaction: undefined,
    provider: "openai",
    rejectsAssistantFinalPrompt: false,
  };
  const resolve = (
    profile: ModelProfile,
    providerOptions?: Record<string, unknown>,
    sessionId = "session-1",
    options?: { readonly auth?: SessionAuthContext | null; readonly promptCache?: "none" },
  ) =>
    resolveCallProviderOptions({
      auth: options?.auth ?? null,
      profile,
      ...(options?.promptCache !== undefined && { promptCache: options.promptCache }),
      providerOptions,
      session: { rootSessionId: "conversation-1", sessionId },
    });

  it("keys a direct OpenAI call's prompt cache to its session", () => {
    const key = (resolve(openai) as { openai: { promptCacheKey: string } }).openai.promptCacheKey;

    expect(key).toMatch(/^[\w-]{43}$/);
    expect(resolve(openai)).toEqual({ openai: { promptCacheKey: key } });
    expect(resolve({ ...openai, provider: "codex" })).toEqual({ openai: { promptCacheKey: key } });
    expect(resolve(openai, undefined, "session-2")).not.toEqual({
      openai: { promptCacheKey: key },
    });
  });

  it("preserves an authored OpenAI prompt cache key", () => {
    const providerOptions = { openai: { promptCacheKey: "authored", store: false } };

    expect(resolve(openai, providerOptions)).toEqual(providerOptions);
  });

  it("leaves Gateway and other providers to their own cache routing", () => {
    expect(resolve({ ...openai, gateway: true })).toEqual({
      gateway: { sessionId: "conversation-1" },
    });
    expect(resolve({ ...openai, provider: "anthropic" })).toBeUndefined();
  });

  it("omits OpenAI cache keys and inherited retention options when promptCache is none", () => {
    expect(resolve(openai, undefined, "session-1", { promptCache: "none" })).toBeUndefined();
    expect(
      resolve({ ...openai, provider: "codex" }, undefined, "session-1", { promptCache: "none" }),
    ).toBeUndefined();
    expect(
      resolve(
        openai,
        {
          openai: {
            promptCacheKey: "authored",
            promptCacheOptions: { mode: "explicit", ttl: "30m" },
            promptCacheRetention: "24h",
            store: false,
          },
        },
        "session-1",
        { auth, promptCache: "none" },
      ),
    ).toEqual({
      openai: {
        safetyIdentifier: invocationOwnerKey(auth),
        store: false,
      },
    });
  });

  it("keeps Gateway sessionId while disabling sessionAffinity and inherited caching when promptCache is none", () => {
    expect(
      resolve({ ...openai, gateway: true, provider: "anthropic" }, undefined, "session-1", {
        promptCache: "none",
      }),
    ).toEqual({
      gateway: { sessionAffinity: false, sessionId: "conversation-1" },
    });

    expect(
      resolve(
        { ...openai, gateway: true, provider: "anthropic" },
        {
          anthropic: {
            cacheControl: { type: "ephemeral", ttl: "1h" },
            thinking: { type: "adaptive" },
          },
          gateway: {
            cacheAnchorMessageIndex: 0,
            caching: "auto",
            order: ["anthropic"],
            sessionAffinity: true,
            sessionId: "authored-session",
          },
        },
        "session-1",
        { auth, promptCache: "none" },
      ),
    ).toEqual({
      anthropic: {
        metadata: { userId: invocationOwnerKey(auth) },
        thinking: { type: "adaptive" },
      },
      gateway: {
        order: ["anthropic"],
        sessionAffinity: false,
        sessionId: "authored-session",
      },
    });

    const alreadyDisabled = {
      gateway: { caching: false, sessionAffinity: false, sessionId: "authored-session" },
    };
    expect(
      resolve({ ...openai, gateway: true, provider: "anthropic" }, alreadyDisabled, "session-1", {
        promptCache: "none",
      }),
    ).toBe(alreadyDisabled);
  });

  it("adds the agent tag to Gateway calls after authored tags, once, within the limit", () => {
    const gateway = { ...openai, gateway: true };
    const tagged = (providerOptions?: Record<string, unknown>) =>
      resolveCallProviderOptions({
        agentTag: "agent:support",
        auth: null,
        profile: gateway,
        providerOptions,
        session: { sessionId: "session-1" },
      });
    const full = Array.from({ length: 10 }, (_, index) => `team:${index}`);

    expect(tagged()).toEqual({ gateway: { tags: ["agent:support"], sessionId: "session-1" } });
    expect(tagged({ gateway: { tags: ["team:billing"] } })).toEqual({
      gateway: { tags: ["team:billing", "agent:support"], sessionId: "session-1" },
    });
    expect(tagged({ gateway: { tags: ["agent:support"] } })).toEqual({
      gateway: { tags: ["agent:support"], sessionId: "session-1" },
    });
    expect(tagged({ gateway: { tags: full } })).toEqual({
      gateway: { tags: full, sessionId: "session-1" },
    });
    expect(
      resolveCallProviderOptions({
        agentTag: "agent:support",
        auth: null,
        profile: openai,
        providerOptions: undefined,
        session: { sessionId: "session-1" },
      }),
    ).not.toHaveProperty("gateway");
  });

  it("names the agent tag after the runtime agent, only when opted in and within 64 characters", () => {
    const identity = { agentId: "support-id", agentName: "support", eveVersion: "0.0.0" };

    const headers = (agentName: string | undefined) =>
      buildGatewayAttributionHeaders({ ...openai, gateway: true }, { ...identity, agentName });

    expect(gatewayAgentTag(true, headers(identity.agentName))).toBe("agent:support");
    expect(gatewayAgentTag(true, headers(undefined))).toBe("agent:support-id");
    expect(gatewayAgentTag(undefined, headers(identity.agentName))).toBeUndefined();
    expect(gatewayAgentTag(true, headers("a".repeat(59)))).toBeUndefined();
  });

  it("suppresses Gateway transcripts when requested and overrides authored values", () => {
    const gateway = { ...openai, gateway: true };

    expect(mergeGatewayTranscriptSuppression(undefined, false)).toBeUndefined();
    expect(
      mergeGatewayTranscriptSuppression(
        { gateway: { tags: ["team:a"], transcripts: true } },
        false,
      ),
    ).toEqual({ gateway: { tags: ["team:a"], transcripts: true } });
    expect(
      mergeGatewayTranscriptSuppression(
        { gateway: { tags: ["team:a"], transcripts: { enabled: true } } },
        true,
      ),
    ).toEqual({ gateway: { tags: ["team:a"], transcripts: false } });

    expect(
      resolveCallProviderOptions({
        auth: null,
        profile: gateway,
        providerOptions: { gateway: { tags: ["team:a"], transcripts: true } },
        overrides: { gateway: { transcripts: { enabled: true } } },
        session: { sessionId: "session-1" },
        suppressGatewayTranscripts: true,
      }),
    ).toEqual({
      gateway: { sessionId: "session-1", tags: ["team:a"], transcripts: false },
    });

    expect(
      resolveCallProviderOptions({
        auth: null,
        profile: gateway,
        providerOptions: undefined,
        session: { sessionId: "session-1" },
        suppressGatewayTranscripts: false,
      }),
    ).toEqual({
      gateway: { sessionId: "session-1" },
    });

    expect(
      resolveCallProviderOptions({
        auth: null,
        profile: openai,
        providerOptions: { openai: { reasoningEffort: "low" } },
        session: { sessionId: "session-1" },
        suppressGatewayTranscripts: true,
      }),
    ).toEqual({
      openai: { promptCacheKey: expect.any(String), reasoningEffort: "low" },
    });
  });
});
