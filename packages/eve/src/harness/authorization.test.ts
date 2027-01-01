import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { SessionIdKey } from "#context/keys.js";
import { deserializeValidatedCoreEntries, serializeCoreEntries } from "#context/serialize.js";
import { resolveWorkflowCallbackBaseUrl } from "#execution/workflow-callback-url.js";
import {
  PendingAuthorizationResultKey,
  type NamedAuthorizationResult,
} from "#harness/authorization.js";
import {
  CallbackBaseUrlKey,
  consumeAuthorizationResult,
  getHookUrl,
} from "#execution/hitl/authorization-attempts.js";
import {
  withSignIns,
  signInAttemptKey,
  resolveActiveAuthorizationChallenges,
  supersededChallenges,
} from "#harness/hitl/sign-ins.js";

import type { ConnectionPrincipal } from "#shared/connection-types.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("authorization callback URLs", () => {
  it("omits the automation protection secret from sign-in callback URLs and mints a high-entropy token", () => {
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "secret value");
    const ctx = new ContextContainer();
    ctx.set(CallbackBaseUrlKey, "https://agent.example.com");
    ctx.set(SessionIdKey, "session-1");

    const first = getHookUrl("linear", "attempt-1", ctx);
    const second = getHookUrl("linear", "attempt-1", ctx);
    expect(first).toMatch(
      /^https:\/\/agent\.example\.com\/eve\/v1\/connections\/linear\/callback\/attempt-1\/eve%3Asign-in%3Av1%3Asession%3Asession-1%3A[0-9a-f]{48}$/u,
    );
    expect(second).not.toBe(first);
  });

  it("omits the automation protection secret from production sign-in callback URLs", () => {
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "secret value");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "agent.example.com");
    const ctx = new ContextContainer();
    ctx.set(CallbackBaseUrlKey, resolveWorkflowCallbackBaseUrl("https://agent-abc123.vercel.app"));
    ctx.set(SessionIdKey, "session-1");

    expect(getHookUrl("linear", "attempt-1", ctx, "fixedsecret123")).toBe(
      "https://agent.example.com/eve/v1/connections/linear/callback/attempt-1/eve%3Asign-in%3Av1%3Asession%3Asession-1%3Afixedsecret123",
    );
  });
});

describe("authorization callback results", () => {
  it("consumes each callback result once", () => {
    const ctx = new ContextContainer();
    ctx.set(PendingAuthorizationResultKey, [
      {
        attemptId: "attempt-notion",
        callback: { method: "GET", params: { code: "notion-code" } },
        hookUrl: "https://agent.example.com/notion",
        name: "notion",
        principal: { type: "app" },
      },
      {
        attemptId: "attempt-linear",
        callback: { method: "GET", params: { code: "linear-code" } },
        hookUrl: "https://agent.example.com/linear",
        name: "linear",
        principal: { type: "app" },
      },
    ]);

    expect(consumeAuthorizationResult("notion", undefined, ctx)).toMatchObject({
      callback: { params: { code: "notion-code" } },
    });
    expect(ctx.get(PendingAuthorizationResultKey)).toMatchObject([{ name: "linear" }]);
    expect(consumeAuthorizationResult("notion", undefined, ctx)).toBeUndefined();
    expect(consumeAuthorizationResult("linear", undefined, ctx)).toMatchObject({
      callback: { params: { code: "linear-code" } },
    });
    expect(ctx.has(PendingAuthorizationResultKey)).toBe(false);
    expect(consumeAuthorizationResult("linear", undefined, ctx)).toBeUndefined();
  });

  it("does not confuse same-named tool and connection callbacks", () => {
    const ctx = new ContextContainer();
    ctx.set(PendingAuthorizationResultKey, [
      {
        callback: { method: "GET", params: { code: "tool-code" } },
        hookUrl: "https://agent.example.com/tool",
        name: "linear",
        principal: { type: "app" },
      },
      {
        callback: { method: "GET", params: { code: "connection-code" } },
        hookUrl: "https://agent.example.com/connection",
        instanceId: "connection:linear-account",
        name: "linear",
        principal: { type: "app" },
      },
    ]);

    expect(() => consumeAuthorizationResult("linear", "connection:other-account", ctx)).toThrow(
      "resolved connection changed while sign-in was pending",
    );
    expect(consumeAuthorizationResult("linear", undefined, ctx)).toMatchObject({
      callback: { params: { code: "tool-code" } },
    });
    expect(consumeAuthorizationResult("linear", "connection:linear-account", ctx)).toMatchObject({
      callback: { params: { code: "connection-code" } },
    });
  });

  it("preserves external, internal, and omitted source across durable serialization", async () => {
    const results: readonly NamedAuthorizationResult[] = [
      {
        attemptId: "attempt-ext",
        callback: { method: "GET", params: { code: "ext-code" } },
        hookUrl: "https://agent.example.com/ext",
        name: "linear",
        principal: { type: "app" },
        resume: { phase: "design", prototype: "v1" },
        source: "external",
      },
      {
        attemptId: "attempt-int",
        callback: { method: "GET", params: { code: "int-code" } },
        hookUrl: "https://agent.example.com/int",
        name: "github",
        principal: { type: "app" },
        source: "internal",
      },
      {
        attemptId: "attempt-none",
        callback: { method: "GET", params: { code: "plain-code" } },
        hookUrl: "https://agent.example.com/plain",
        name: "notion",
        principal: { type: "app" },
      },
    ];

    const ctx = new ContextContainer();
    ctx.set(PendingAuthorizationResultKey, results);

    const serialized = serializeCoreEntries(ctx);
    const restored = await deserializeValidatedCoreEntries(serialized);

    expect(restored.get(PendingAuthorizationResultKey)).toEqual(results);
  });

  it("drops serialized pending authorization results with invalid source", async () => {
    const base = {
      callback: { method: "GET", params: { code: "code" } },
      hookUrl: "https://agent.example.com/cb",
      name: "linear",
      principal: { type: "app" },
    };

    const restored = await deserializeValidatedCoreEntries({
      [PendingAuthorizationResultKey.name]: [
        { ...base, attemptId: "bad-source-str", source: "invalid" },
        { ...base, attemptId: "bad-source-null", source: null },
        { ...base, attemptId: "bad-source-num", source: 42 },
        {
          ...base,
          attemptId: "valid-ext",
          resume: { phase: "design", prototype: "v1" },
          source: "external",
        },
      ],
    });

    expect(restored.get(PendingAuthorizationResultKey)).toEqual([
      {
        ...base,
        attemptId: "valid-ext",
        resume: { phase: "design", prototype: "v1" },
        source: "external",
      },
    ]);
  });
});

function candidateChallenge(name: string, candidateId: string) {
  return {
    candidateId,
    challenge: { url: `https://idp.example/${candidateId}` },
    hookUrl: `https://eve.example/${candidateId}`,
    name,
  };
}

describe("pending authorization state", () => {
  it("merges concurrent candidate challenges by authorization name", () => {
    const first = withSignIns([], [candidateChallenge("candidate-1:github", "candidate-1")]);
    const second = withSignIns(first, [candidateChallenge("candidate-2:github", "candidate-2")]);

    expect(second).toEqual([
      expect.objectContaining({ candidateId: "candidate-1", name: "candidate-1:github" }),
      expect.objectContaining({ candidateId: "candidate-2", name: "candidate-2:github" }),
    ]);
  });

  it("replaces a repeated challenge without duplicating it", () => {
    const first = withSignIns([], [candidateChallenge("candidate-1:github", "candidate-1")]);
    const second = withSignIns(first, [
      {
        ...candidateChallenge("candidate-1:github", "candidate-1"),
        hookUrl: "https://eve.example/refreshed",
      },
    ]);

    expect(second).toEqual([expect.objectContaining({ hookUrl: "https://eve.example/refreshed" })]);
  });

  it("clears by candidate ID", () => {
    expect(signInAttemptKey(candidateChallenge("github", "candidate-1"))).toBe("candidate-1");
  });
});

describe("pending authorization attempts", () => {
  const challenge = (
    name: string,
    attemptId: string,
    principal: ConnectionPrincipal = { type: "app" },
  ) => ({
    attemptId,
    challenge: { url: `https://idp.example/${attemptId}` },
    hookUrl: `https://agent.example/${attemptId}`,
    name,
    principal,
  });

  it("keeps same-name attempts owned by different principals", () => {
    const userA = { id: "user-a", issuer: "idp", type: "user" } as const;
    const userB = { id: "user-b", issuer: "idp", type: "user" } as const;
    const first = withSignIns([], [challenge("linear", "linear-a", userA)]);
    const second = withSignIns(first, [challenge("linear", "linear-b", userB)]);

    expect(second).toEqual([
      challenge("linear", "linear-a", userA),
      challenge("linear", "linear-b", userB),
    ]);
  });

  it("merges distinct names and replaces only the same name", () => {
    const first = withSignIns(
      [],
      [challenge("linear", "linear-1"), challenge("github", "github-1")],
    );
    const replaced = withSignIns(first, [challenge("linear", "linear-2")]);

    expect(replaced).toEqual([challenge("github", "github-1"), challenge("linear", "linear-2")]);
  });

  it("keeps only the latest same-scope challenge from one batch", () => {
    const userA = { id: "user-a", issuer: "idp", type: "user" } as const;
    const userB = { id: "user-b", issuer: "idp", type: "user" } as const;
    const first = challenge("linear", "linear-a-1", userA);
    const otherPrincipal = challenge("linear", "linear-b", userB);
    const latest = challenge("linear", "linear-a-2", userA);
    const active = resolveActiveAuthorizationChallenges([first, otherPrincipal, latest]);

    expect(active).toEqual([otherPrincipal, latest]);
    expect(withSignIns([], [first, otherPrincipal, latest])).toEqual([otherPrincipal, latest]);
  });

  it("shows one sign-in per Vercel Connect grant across tools and connections", () => {
    const alice = { id: "alice", issuer: "idp", type: "user" } as const;
    const bob = { id: "bob", issuer: "idp", type: "user" } as const;
    const grant = (name: string, attemptId: string, principal: ConnectionPrincipal = alice) => ({
      ...challenge(name, attemptId, principal),
      grant: "linear/myagent",
    });
    const pending = withSignIns([], [grant("linear", "connection")]);
    const listTool = grant("list_issues__linear_myagent", "list-tool");
    const createTool = grant("create_issue__linear_myagent", "create-tool");
    const bobTool = grant("create_issue__linear_myagent", "bob-tool", bob);
    const approval = { ...grant("candidate-1:linear", "approval"), candidateId: "candidate-1" };

    expect(resolveActiveAuthorizationChallenges([listTool, createTool, bobTool, approval])).toEqual(
      [createTool, bobTool, approval],
    );
    expect(supersededChallenges(pending, [createTool])).toEqual([grant("linear", "connection")]);
  });

  it("clears by exact attempt identity", () => {
    const state = withSignIns(
      [],
      [challenge("linear", "linear-2"), challenge("github", "github-1")],
    );

    expect(state.filter((c) => signInAttemptKey(c) !== "linear-1")).toEqual(state);
    expect(state.filter((c) => signInAttemptKey(c) !== "linear-2")).toEqual([
      challenge("github", "github-1"),
    ]);
  });
});
