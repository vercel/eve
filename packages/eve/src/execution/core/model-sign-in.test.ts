import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { mergeCoreHost, type HostPorts } from "#context/core-host.js";
import { ScheduleIdKey } from "#context/keys.js";
import {
  parseSignInCallbackSecret,
  readSignInCallbackSecret,
  recordSignInCallbackSecret,
  revokeSignInCallbackSecret,
} from "#execution/connections/sign-in-secret.js";
import {
  RecordSignInCallbackSecretKey,
  RevokeSignInCallbackSecretKey,
} from "#execution/hitl/authorization-attempts.js";
import { registerInProcessRun } from "#execution/hosts.js";
import { eveModelErrorsPort } from "#execution/model-port/call/gateway-errors.js";
import { registerSemanticErrorRules } from "#execution/model-port/semantic-errors/index.js";
import { GATEWAY_RULES } from "#execution/model-port/semantic-errors/rules/gateway.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { type DefinedModel, defineModel } from "#models/definition.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { interactions } from "#protocol/session-projection/public-view.js";
import type { AuthorizationDefinition, TokenResult } from "#shared/connection-types.js";
import {
  defineHarness,
  type Harness,
  type HarnessModelContext,
} from "#shared/harness-definition.js";
import {
  ALICE,
  coreTestSession,
  ofType,
  signInCallback,
  withAuthPorts,
} from "#testing/core-session.js";
import { textStreamResult, toolCallStreamResult, usage } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const FIRST = "Summarize today's issues.";
const BILLING_SIGN_IN = "eve__model__oauth_billing";
const SUMMARY_REFUSAL = "Your team (acme-test) has restricted access to this provider.";

beforeAll(() => {
  registerSemanticErrorRules(GATEWAY_RULES);
});

interface BillingOptions {
  readonly bigFirstAnswer?: boolean;
  readonly refuseSummary?: boolean;
  readonly rejectStaleOnlyInSummary?: boolean;
}

interface BillingProvider {
  completes(): number;
  evictions: number;
  readonly model: DefinedModel;
  onStart?: () => Promise<void>;
  options: BillingOptions;
  readonly prompts: unknown[];
  starts(): number;
  readonly summaryTokens: string[];
  readonly tokensSeen: string[];
}

function billingProvider(
  initial: {
    readonly token?: string;
    readonly refresh?: string;
    readonly failCompletion?: string;
    readonly rejectEveryToken?: boolean;
    readonly verifyState?: boolean;
    readonly outage?:
      | "getToken"
      | "refresh"
      | "start"
      | "create"
      | "create-output"
      | "create-async";
  } = {},
): BillingProvider {
  let stored = initial.token;
  let issued = 0;
  let starts = 0;
  let completes = 0;
  const auth = {
    principalType: "user",
    vercelConnect: { connector: "oauth/billing" },
    async getToken(): Promise<TokenResult> {
      if (
        initial.outage === "getToken" ||
        (initial.outage === "refresh" && billing.evictions > 0)
      ) {
        throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
      }
      if (stored === undefined) throw new ConnectionAuthorizationRequiredError("billing");
      return { token: stored };
    },
    async evict() {
      billing.evictions += 1;
      stored = initial.refresh;
    },
    async startAuthorization({ callbackUrl }) {
      starts += 1;
      if (initial.outage === "start") {
        throw Object.assign(new Error("fetch failed"), { code: "ECONNREFUSED" });
      }
      await billing.onStart?.();
      return {
        challenge: {
          displayName: "Billing",
          url: `https://idp.example/authorize?cb=${callbackUrl}`,
        },
        resume: { nonce: "billing-nonce" },
      };
    },
    async completeAuthorization({ callback, resume }): Promise<TokenResult> {
      completes += 1;
      if (initial.verifyState === true) {
        if (callback.params.state !== resume?.nonce) {
          throw new ConnectionAuthorizationFailedError("billing", {
            message: "OAuth state mismatch.",
            reason: "invalid_state",
            retryable: false,
          });
        }
        if (callback.params.error === "access_denied") {
          throw new ConnectionAuthorizationFailedError("billing", {
            message: "Sign-in was declined.",
            reason: "access_denied",
            retryable: false,
          });
        }
      }
      if (initial.failCompletion !== undefined) {
        throw new ConnectionAuthorizationFailedError("billing", {
          message: initial.failCompletion,
          reason: "no_key_saved",
          retryable: false,
        });
      }
      issued += 1;
      stored = `billing-token-${String(issued)}`;
      return { token: stored };
    },
  } satisfies AuthorizationDefinition<{ nonce: string }>;
  const billing: BillingProvider = {
    completes: () => completes,
    evictions: 0,
    model: defineModel({
      auth,
      create: ({ token }) => {
        if (initial.outage === "create") throw new Error("Missing billing region.");
        if (initial.outage === "create-output") return undefined as never;
        if (initial.outage === "create-async") {
          return Promise.resolve(billedModel(billing, token, false)) as never;
        }
        return billedModel(billing, token, initial.rejectEveryToken === true);
      },
      id: "billing/claude",
    }),
    options: {},
    prompts: [],
    starts: () => starts,
    summaryTokens: [],
    tokensSeen: [],
  };
  return billing;
}

function billedModel(billing: BillingProvider, token: string, rejectEveryToken: boolean) {
  const rejected = () => Object.assign(new Error("Unauthorized"), { statusCode: 401 });
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        const serialized = JSON.stringify(prompt);
        if (
          serialized.includes("previous checkpoint") ||
          serialized.includes("CONTEXT CHECKPOINT COMPACTION")
        ) {
          billing.summaryTokens.push(token);
          if (billing.options.refuseSummary === true) {
            throw gatewayRefusal("no_providers_available", SUMMARY_REFUSAL);
          }
          if (token === "stale-token") throw rejected();
          return textStreamResult("Checkpoint: Alice asked for today's issues.");
        }
        billing.tokensSeen.push(token);
        billing.prompts.push(prompt);
        if (rejectEveryToken) throw rejected();
        if (billing.options.bigFirstAnswer === true) {
          return billing.tokensSeen.length === 1
            ? bigStreamResult("Here is the summary.")
            : textStreamResult("Here is the summary.");
        }
        if (token === "stale-token" && billing.options.rejectStaleOnlyInSummary !== true) {
          throw rejected();
        }
        return textStreamResult("Here is the summary.");
      },
      modelId: "billed-model",
      provider: "eve-test",
    }),
  );
}

function plainModel() {
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async () => textStreamResult("Here is the answer."),
      modelId: "plain-model",
      provider: "eve-test",
    }),
  );
}

function rejectingModel() {
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async () => {
        throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
      },
      modelId: "docs-model",
      provider: "eve-test",
    }),
  );
}

function bigStreamResult(text: string): ReturnType<typeof textStreamResult> {
  const inputTokens = {
    cacheRead: undefined,
    cacheWrite: undefined,
    noCache: 200_000,
    total: 200_000,
  };
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        { id: "answer", type: "text-start" },
        { delta: text, id: "answer", type: "text-delta" },
        { id: "answer", type: "text-end" },
        {
          finishReason: { raw: undefined, unified: "stop" },
          type: "finish",
          usage: { ...usage, inputTokens },
        },
      ],
    }),
  };
}

function gatewayRefusal(type: string, message: string): Error {
  const body = { error: { message, type } };
  return Object.assign(new Error(message), {
    cause: Object.assign(new Error("[object Object]"), {
      data: body,
      name: "AI_APICallError",
      responseBody: JSON.stringify(body),
      statusCode: 403,
    }),
    name: "GatewayInternalServerError",
    statusCode: 403,
    type: "internal_server_error",
  });
}

function authorizationFailed(message: string) {
  return { error: { code: "MODEL_AUTHORIZATION_FAILED", message }, outcome: "failed" };
}

function refusedIn(ctx: HarnessModelContext): boolean {
  return interactions(ctx.view).some(
    (asked) =>
      asked.turnId === ctx.turn?.id &&
      asked.request.signIn?.grant === "oauth/billing" &&
      asked.status === "settled" &&
      asked.outcome !== "accepted",
  );
}

function userMessages(prompt: unknown): string[] {
  if (!Array.isArray(prompt)) return [];
  return prompt.flatMap((message: { role: string; content: unknown }) =>
    message.role !== "user" || !Array.isArray(message.content)
      ? []
      : message.content.flatMap((part: { type: string; text?: string }) =>
          part.type === "text" && part.text !== undefined ? [part.text] : [],
        ),
  );
}

function signInOpenedEvents(events: readonly SessionStreamEvent[]) {
  return ofType(events, "interaction.opened").filter((e) => e.data.request.kind === "sign-in");
}

function cardOutcome(events: readonly SessionStreamEvent[], interactionId: string) {
  return ofType(events, "interaction.settled").find((e) => e.data.interactionId === interactionId)
    ?.data.outcome;
}

function openModelSession(options: {
  readonly compactionModelId?: string;
  readonly harness?: Harness;
  readonly hostPorts?: HostPorts;
  readonly model?: string;
  readonly models: Readonly<Record<string, DefinedModel | MockLanguageModelV4>>;
  readonly scheduled?: boolean;
  readonly sessionId: string;
  readonly tools?: NonNullable<
    NonNullable<Parameters<typeof coreTestSession>[0]>["agent"]
  >["tools"];
}) {
  const extraPorts: HostPorts = mergeCoreHost(
    {
      ...(options.scheduled === true && {
        host: {
          stepLifecycle: {
            seedContext: (ctx) => ctx.set(ScheduleIdKey, "daily-summary"),
          },
        },
      }),
      provider: { modelErrors: eveModelErrorsPort },
    },
    options.hostPorts ?? {},
  );
  return coreTestSession({
    agent: {
      ...(options.compactionModelId !== undefined && {
        compaction: {
          model: { contextWindowTokens: 200_000, id: options.compactionModelId },
        },
      }),
      defaultTools: false,
      ...(options.harness !== undefined && { harness: options.harness }),
      model: options.model ?? "billing/claude",
      modelContextWindowTokens: 200_000,
      resolveModel: async (ref) => {
        const found = options.models[ref.id];
        if (found === undefined) throw new Error(`Unknown test model: ${ref.id}`);
        return found;
      },
      ...(options.tools !== undefined && { tools: options.tools }),
    },
    hostPorts: withAuthPorts(undefined, extraPorts),
    sessionId: options.sessionId,
  });
}

describe("a model that needs the caller's credential over coreTestSession", () => {
  it("asks before the first model call and answers in the same turn after sign-in", async () => {
    const billing = billingProvider();
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-basic",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const before = await session.readEvents();
    expect(signInOpenedEvents(before)[0]?.data.subject).toHaveProperty("turnId");
    expect(signIn?.request.signIn).toMatchObject({
      displayName: "Billing",
      grant: "oauth/billing",
      name: BILLING_SIGN_IN,
    });
    expect(ofType(before, "model.requested")).toHaveLength(0);

    const done = await session.completeAuthorization([
      signInCallback(signIn!, { code: "oauth-code" }),
    ]);
    expect(done.status).toBe("idle");
    const after = (await session.readEvents()).slice(before.length);
    expect(cardOutcome(after, signIn!.interactionId)).toBe("accepted");
    expect(ofType(after, "turn.started")).toHaveLength(0);
    expect(ofType(after, "turn.settled").at(-1)?.data).toMatchObject({ outcome: "completed" });
    expect(billing.tokensSeen).toEqual(["billing-token-1"]);
    expect(billing.evictions).toBe(0);
    expect(userMessages(billing.prompts.at(-1))).toEqual([FIRST]);
  });

  it("retries a rejected token once with a fresh one, without asking", async () => {
    const billing = billingProvider({ refresh: "fresh-token", token: "stale-token" });
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-retry-fresh",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("idle");
    const events = await session.readEvents();
    expect(signInOpenedEvents(events)).toEqual([]);
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject({ outcome: "completed" });
    expect(billing.tokensSeen).toEqual(["stale-token", "fresh-token"]);
    expect(billing.evictions).toBe(1);
  });

  it("asks again when the provider rejects the retried token, and answers after sign-in", async () => {
    const billing = billingProvider({ refresh: "stale-token", token: "stale-token" });
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-retry-asks",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    expect(ofType(await session.readEvents(), "model.settled")).toMatchObject([
      { data: { outcome: "abandoned" } },
    ]);

    expect(
      (await session.completeAuthorization([signInCallback(signIn!, { code: "oauth-code" })]))
        .status,
    ).toBe("idle");
    expect(billing.tokensSeen).toEqual(["stale-token", "stale-token", "billing-token-1"]);
    expect(billing.evictions).toBe(2);
  });

  it("asks when a compaction summary's token is rejected, and answers after sign-in", async () => {
    const billing = billingProvider({ refresh: "stale-token", token: "stale-token" });
    billing.options = { bigFirstAnswer: true, rejectStaleOnlyInSummary: true };
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-summary-rejected",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("idle");
    expect((await session.send("And yesterday's?", { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    expect(
      (await session.completeAuthorization([signInCallback(signIn!, { code: "oauth-code" })]))
        .status,
    ).toBe("idle");
    expect(billing.summaryTokens).toEqual(["stale-token", "stale-token", "billing-token-1"]);
  });

  it("fails only the turn when a team policy refuses a compaction summary on the person's credential", async () => {
    const billing = billingProvider({ token: "billing-token" });
    billing.options = { bigFirstAnswer: true, refuseSummary: true };
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-summary-refused",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("idle");
    await session.send("And yesterday's?", { auth: ALICE });
    const events = await session.readEvents();
    expect(billing.summaryTokens).toEqual(["billing-token"]);
    expect(ofType(events, "session.ended")).toEqual([]);
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject({
      error: { code: "MODEL_CALL_FAILED", message: SUMMARY_REFUSAL },
      outcome: "failed",
    });
  });

  it("leaves the person's credential alone when compaction.model rejects its own", async () => {
    const billing = billingProvider({ token: "billing-token" });
    billing.options = { bigFirstAnswer: true };
    let summaries = 0;
    const summaryModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          summaries += 1;
          throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
        },
      }),
    );
    const session = openModelSession({
      compactionModelId: "summary/model",
      models: { "billing/claude": billing.model, "summary/model": summaryModel },
      sessionId: "model-sign-in-compaction-model-rejected",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("idle");
    await session.send("And yesterday's?", { auth: ALICE });
    const events = await session.readEvents();
    expect(signInOpenedEvents(events)).toEqual([]);
    expect(billing.evictions).toBe(0);
    expect(summaries).toBe(1);
    expect(ofType(events, "session.ended")).toEqual([]);
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject({
      error: { code: "MODEL_CALL_FAILED" },
      outcome: "failed",
    });
  });

  it.each([
    ["a status alone", "model-sign-in-forbidden", undefined, "Forbidden"],
    [
      "a team policy",
      "model-sign-in-policy-refusal",
      "no_providers_available",
      "Your team (acme-test) has restricted access to this provider. Providers considered: mistral",
    ],
    [
      "a region restriction",
      "model-sign-in-region-refusal",
      "model_unavailable_in_region",
      "This model is not available in your region.",
    ],
  ])(
    "fails only the turn with the provider's message when it refuses the request with %s",
    async (_, sessionId, type, message) => {
      const refusing = defineModel({
        auth: { displayName: "Billing", getToken: async () => ({ token: "bob-token" }) },
        authKey: "refusing",
        create: () =>
          markMockModel(
            new MockLanguageModelV4({
              doStream: async () => {
                throw type === undefined
                  ? Object.assign(new Error(message), { statusCode: 403 })
                  : gatewayRefusal(type, message);
              },
            }),
          ),
        id: "refusing/model",
      });
      const session = openModelSession({
        model: "refusing/model",
        models: { "refusing/model": refusing },
        sessionId,
      });

      await session.send(FIRST, { auth: ALICE });
      const events = await session.readEvents();
      expect(ofType(events, "session.ended")).toEqual([]);
      expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject({
        error: { code: "MODEL_CALL_FAILED", message },
        outcome: "failed",
      });
    },
  );

  it("fails the turn on callback and between steps when a dynamic model throws", async () => {
    const billing = billingProvider();
    let throwsOnCallback = false;
    const sCallback = openModelSession({
      harness: defineHarness({
        model(ctx, below) {
          if (ctx.purpose === "compaction") return below();
          if (throwsOnCallback) throw new Error("Selection service down.");
          return "billing/claude";
        },
      }),
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-throw-callback",
    });

    expect((await sCallback.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await sCallback.pending();
    throwsOnCallback = true;
    await sCallback.completeAuthorization([signInCallback(signIn!, { code: "oauth-code" })]);
    const cbEvents = await sCallback.readEvents();
    expect(ofType(cbEvents, "turn.settled").at(-1)?.data).toMatchObject({
      error: { code: "REACTION_FAILED", message: "Selection service down." },
      outcome: "failed",
    });
    expect(ofType(cbEvents, "session.ended")).toEqual([]);
    expect(billing.tokensSeen).toEqual([]);

    let throwsBetween = false;
    const tokens: string[] = [];
    const own = defineModel({
      auth: { getToken: async () => ({ token: "alice-token" }) },
      authKey: "own",
      create: ({ token }) =>
        markMockModel(
          new MockLanguageModelV4({
            doStream: async () => {
              tokens.push(token);
              return toolCallStreamResult({ input: "{}", toolCallId: "c1", toolName: "lookup" });
            },
          }),
        ),
      id: "own/model",
    });
    const sBetween = openModelSession({
      harness: defineHarness({
        model(ctx, below) {
          if (ctx.purpose === "compaction") return below();
          if (throwsBetween) throw new Error("Selection service down.");
          return "own/model";
        },
      }),
      model: "own/model",
      models: { "own/model": own },
      sessionId: "model-sign-in-throw-between",
      tools: {
        lookup: defineTool({
          description: "Lookup.",
          execute: () => {
            throwsBetween = true;
            return { found: true };
          },
          inputSchema: z.object({}),
        }),
      },
    });

    await sBetween.send(FIRST, { auth: ALICE });
    const betweenEvents = await sBetween.readEvents();
    expect(ofType(betweenEvents, "turn.settled").at(-1)?.data).toMatchObject({
      error: { code: "REACTION_FAILED", message: "Selection service down." },
      outcome: "failed",
    });
    expect(ofType(betweenEvents, "session.ended")).toEqual([]);
    expect(tokens).toEqual(["alice-token"]);
  });

  it("replaces a token a manual compaction's summary rejects, and compacts", async () => {
    const billing = billingProvider({ refresh: "fresh-token", token: "stale-token" });
    billing.options = { rejectStaleOnlyInSummary: true };
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-manual-compact",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("idle");
    await session.compact();
    const events = await session.readEvents();
    expect(ofType(events, "context.settled").at(-1)?.data).toMatchObject({
      kind: "compaction",
      outcome: "completed",
    });
    expect(billing.evictions).toBe(1);
    expect(billing.summaryTokens).toEqual(["stale-token", "fresh-token"]);
  });

  it.each(["has no credential", "fails to build"] as const)(
    "compacts with compaction.model when the turn model %s",
    async (breakage) => {
      let broken = false;
      const summaries: number[] = [];
      const turnModel = defineModel({
        auth: {
          getToken: async () => {
            if (broken && breakage === "has no credential") {
              throw new ConnectionAuthorizationRequiredError("own");
            }
            return { token: "alice-token" };
          },
        },
        authKey: "own",
        create: () => {
          if (broken && breakage === "fails to build") throw new Error("Missing billing region.");
          return plainModel();
        },
        id: "own/model",
      });
      const summaryModel = markMockModel(
        new MockLanguageModelV4({
          doStream: async () => {
            summaries.push(1);
            return textStreamResult("Checkpoint: Alice asked for today's issues.");
          },
        }),
      );
      const session = openModelSession({
        compactionModelId: "summary/model",
        model: "own/model",
        models: { "own/model": turnModel, "summary/model": summaryModel },
        sessionId: `model-sign-in-compaction-${breakage.replaceAll(" ", "-")}`,
      });

      expect((await session.send(FIRST, { auth: ALICE })).status).toBe("idle");
      broken = true;
      await session.compact();
      expect(summaries).toEqual([1]);
    },
  );

  it("replaces a token the provider's stream rejects, and answers", async () => {
    let stored = "stale-token";
    let evictions = 0;
    const tokens: string[] = [];
    const streamed = defineModel({
      auth: {
        evict: async () => {
          evictions += 1;
          stored = "fresh-token";
        },
        getToken: async () => ({ token: stored }),
      },
      authKey: "streamed",
      create: ({ token }) =>
        markMockModel(
          new MockLanguageModelV4({
            doStream: async () => {
              tokens.push(token);
              if (token === "fresh-token") return textStreamResult("Here is the answer.");
              return {
                stream: simulateReadableStream({
                  chunks: [
                    { type: "stream-start" as const, warnings: [] },
                    {
                      error: Object.assign(new Error("Unauthorized"), { statusCode: 401 }),
                      type: "error" as const,
                    },
                  ],
                }),
              };
            },
          }),
        ),
      id: "streamed/model",
    });
    const session = openModelSession({
      model: "streamed/model",
      models: { "streamed/model": streamed },
      sessionId: "model-sign-in-stream-rejection",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("idle");
    expect(evictions).toBe(1);
    expect(tokens).toEqual(["stale-token", "fresh-token"]);
  });

  it("answers with the new selection when it changes before the callback", async () => {
    const billing = billingProvider();
    let switched = false;
    const session = openModelSession({
      harness: defineHarness({
        model(ctx, below) {
          if (ctx.purpose === "compaction") return below();
          return switched ? "plain/model" : "billing/claude";
        },
      }),
      models: { "billing/claude": billing.model, "plain/model": plainModel() },
      sessionId: "model-sign-in-switched",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    switched = true;
    const done = await session.completeAuthorization([
      signInCallback(signIn!, { code: "oauth-code" }),
    ]);
    expect(done.status).toBe("idle");
    expect(cardOutcome(await session.readEvents(), signIn!.interactionId)).toBe("accepted");
    expect(billing.tokensSeen).toEqual([]);
  });

  it.each([
    [
      "auth fails before the model call",
      { outage: "getToken" },
      "MODEL_CREDENTIAL_FAILED",
      "eve couldn't get the Oauth billing credential.",
    ],
    [
      "auth fails while it opens the sign-in",
      { outage: "start" },
      "MODEL_CREDENTIAL_FAILED",
      "eve couldn't get the Oauth billing credential.",
    ],
    [
      "auth fails while it replaces a rejected token",
      { outage: "refresh", token: "stale-token" },
      "MODEL_CREDENTIAL_FAILED",
      "eve couldn't get the Oauth billing credential.",
    ],
    [
      "create throws",
      { outage: "create", token: "billing-token" },
      "MODEL_CREATE_FAILED",
      "eve couldn't build the model from the Oauth billing credential.",
    ],
    [
      "create returns no model",
      { outage: "create-output", token: "billing-token" },
      "MODEL_CREATE_FAILED",
      "eve couldn't build the model from the Oauth billing credential.",
    ],
    [
      "create returns a promise",
      { outage: "create-async", token: "billing-token" },
      "MODEL_CREATE_FAILED",
      "eve couldn't build the model from the Oauth billing credential.",
    ],
  ] as const)(
    "%s: fails the turn with its own code and keeps the session",
    async (label, initial, code, message) => {
      const billing = billingProvider(initial);
      const session = openModelSession({
        models: { "billing/claude": billing.model },
        sessionId: `model-sign-in-outage-${label.replaceAll(" ", "-")}`,
      });

      await session.send(FIRST, { auth: ALICE });
      const events = await session.readEvents();
      expect(signInOpenedEvents(events)).toEqual([]);
      expect(ofType(events, "session.ended")).toEqual([]);
      expect(billing.evictions).toBeLessThanOrEqual(1);
      expect(ofType(events, "model.settled").map((e) => e.data.outcome)).not.toContain("abandoned");
      expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject({
        error: { code, message },
        outcome: "failed",
      });
    },
  );

  it("fails a scheduled turn without asking", async () => {
    const billing = billingProvider();
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      scheduled: true,
      sessionId: "model-sign-in-scheduled",
    });

    await session.send(FIRST, { auth: ALICE });
    const events = await session.readEvents();
    expect(signInOpenedEvents(events)).toEqual([]);
    expect(billing.starts()).toBe(0);
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject(
      authorizationFailed("A scheduled turn can't ask for the Oauth billing sign-in."),
    );
  });

  it("fails the turn when the provider rejects the token from sign-in", async () => {
    const billing = billingProvider({ rejectEveryToken: true });
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-reject-after-signin",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const before = (await session.readEvents()).length;
    await session.completeAuthorization([signInCallback(signIn!, { code: "oauth-code" })]);
    const after = (await session.readEvents()).slice(before);
    expect(signInOpenedEvents(after)).toEqual([]);
    expect(billing.starts()).toBe(1);
    expect(ofType(after, "model.settled").map((e) => e.data.outcome)).toEqual(["failed"]);
    expect(ofType(after, "turn.settled").at(-1)?.data).toMatchObject(
      authorizationFailed("Billing rejected the credential from the sign-in."),
    );
  });
});

describe("a model sign-in that ends without a credential over coreTestSession", () => {
  it("settles the card declined, fails the turn, and asks again on the next turn", async () => {
    const billing = billingProvider();
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-declined",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn1] = await session.pending();
    const before = (await session.readEvents()).length;
    await session.completeAuthorization([signInCallback(signIn1!, { error: "access_denied" })]);
    const after = (await session.readEvents()).slice(before);
    expect(cardOutcome(after, signIn1!.interactionId)).toBe("declined");
    expect(ofType(after, "model.requested")).toHaveLength(0);
    expect(ofType(after, "turn.settled").at(-1)?.data).toMatchObject(
      authorizationFailed("The Billing sign-in ended without a credential."),
    );

    expect((await session.send("Try again.", { auth: ALICE })).status).toBe("parked");
    const [signIn2] = await session.pending();
    expect(
      (await session.completeAuthorization([signInCallback(signIn2!, { code: "oauth-code" })]))
        .status,
    ).toBe("idle");
    expect(userMessages(billing.prompts.at(-1))).toEqual([FIRST, "Try again."]);
  });

  it("answers with another model on decline, and asks again on the next turn", async () => {
    const billing = billingProvider();
    const session = openModelSession({
      harness: defineHarness({
        model(ctx, below) {
          if (ctx.purpose === "compaction") return below();
          return refusedIn(ctx) ? "plain/model" : "billing/claude";
        },
      }),
      models: { "billing/claude": billing.model, "plain/model": plainModel() },
      sessionId: "model-sign-in-fallback",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const done = await session.completeAuthorization([
      signInCallback(signIn!, { error: "access_denied" }),
    ]);
    expect(done.status).toBe("idle");
    expect(cardOutcome(await session.readEvents(), signIn!.interactionId)).toBe("declined");
    expect(billing.tokensSeen).toEqual([]);

    expect((await session.send("Try again.", { auth: ALICE })).status).toBe("parked");
    expect((await session.pending())[0]?.request.kind).toBe("sign-in");
  });

  it("steers when a message arrives while the sign-in starts", async () => {
    const billing = billingProvider({ refresh: "stale-token", token: "stale-token" });
    const session = openModelSession({
      harness: defineHarness({
        model(ctx, below) {
          if (ctx.purpose === "compaction") return below();
          return refusedIn(ctx) ? "plain/model" : "billing/claude";
        },
      }),
      models: { "billing/claude": billing.model, "plain/model": plainModel() },
      sessionId: "model-sign-in-steered-start",
    });
    let steered: ReturnType<typeof session.send> | undefined;
    billing.onStart = async () => {
      billing.onStart = undefined;
      steered = session.send("Only the open ones.", { auth: ALICE });
      await session.waitPending();
    };

    const done = await session.send(FIRST, { auth: ALICE });
    await steered;
    expect(done.status).toBe("idle");
    const events = await session.readEvents();
    expect(ofType(events, "interaction.settled").map((e) => e.data.outcome)).toEqual(["withdrawn"]);
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject({ outcome: "completed" });
    expect(billing.starts()).toBe(1);
    expect(billing.tokensSeen).toEqual(["stale-token", "stale-token"]);
  });

  it("shows the provider's own failure message", async () => {
    const billing = billingProvider({ failCompletion: "Save your API key first." });
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-provider-message",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    await session.completeAuthorization([signInCallback(signIn!, { code: "oauth-code" })]);
    const events = await session.readEvents();
    expect(cardOutcome(events, signIn!.interactionId)).toBe("accepted");
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject(
      authorizationFailed("Billing: Save your API key first."),
    );
  });

  it("cancels the turn when the person cancels it during the sign-in", async () => {
    const billing = billingProvider();
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-cancel",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    await session.cancel();
    const events = await session.readEvents();
    expect(ofType(events, "model.requested")).toHaveLength(0);
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject({ outcome: "cancelled" });
  });

  it("withdraws the sign-in when a message arrives, and fails the turn without a fallback", async () => {
    const billing = billingProvider();
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-withdrawn",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn1] = await session.pending();
    await session.send("Only the open ones.", { auth: ALICE });
    const events = await session.readEvents();
    expect(cardOutcome(events, signIn1!.interactionId)).toBe("withdrawn");
    expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject(
      authorizationFailed("The Billing sign-in ended without a credential."),
    );

    expect((await session.send("Try again.", { auth: ALICE })).status).toBe("parked");
    const [signIn2] = await session.pending();
    expect(
      (await session.completeAuthorization([signInCallback(signIn2!, { code: "oauth-code" })]))
        .status,
    ).toBe("idle");
    expect(userMessages(billing.prompts.at(-1))).toEqual([
      FIRST,
      expect.stringContaining("Sign-in to Billing was cancelled"),
      "Only the open ones.",
      "Try again.",
    ]);
  });

  it("settles an external access_denied callback on a model sign-in as declined without calling completeAuthorization", async () => {
    const billing = billingProvider({ verifyState: true });
    const session = openModelSession({
      models: { "billing/claude": billing.model },
      sessionId: "model-sign-in-external-declined",
    });

    expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const before = (await session.readEvents()).length;
    await session.completeAuthorization([
      {
        ...signInCallback(signIn!, { error: "access_denied" }),
        source: "external",
      },
    ]);
    const after = (await session.readEvents()).slice(before);
    expect(cardOutcome(after, signIn!.interactionId)).toBe("declined");
    expect(billing.completes()).toBe(0);
    expect(ofType(after, "model.requested")).toHaveLength(0);
    expect(ofType(after, "turn.settled").at(-1)?.data).toMatchObject(
      authorizationFailed("The Billing sign-in ended without a credential."),
    );
  });

  it.each([
    ["unverified code", { code: "unverified-code", state: "wrong-state" }],
    ["provider error with invalid state", { error: "server_error", state: "wrong-state" }],
  ] as const)(
    "does not prematurely settle a model sign-in as accepted on an external callback with invalid state (%s)",
    async (label, params) => {
      const billing = billingProvider({ verifyState: true });
      const session = openModelSession({
        models: { "billing/claude": billing.model },
        sessionId: `model-sign-in-external-bad-state-${label.replaceAll(" ", "-")}`,
      });

      expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
      const [signIn] = await session.pending();
      const before = (await session.readEvents()).length;
      await session.completeAuthorization([
        {
          ...signInCallback(signIn!, params),
          source: "external",
        },
      ]);
      const after = (await session.readEvents()).slice(before);
      const settled = ofType(after, "interaction.settled").filter(
        (event) => event.data.interactionId === signIn!.interactionId,
      );
      expect(settled).toHaveLength(1);
      expect(settled[0]?.data).toMatchObject({
        outcome: "failed",
        reason: "invalid_state",
      });
      expect(billing.completes()).toBe(1);
      expect(billing.tokensSeen).toEqual([]);
      expect(ofType(after, "model.requested")).toHaveLength(0);
    },
  );

  it.each([
    [
      "cancelling",
      "model-sign-in-revoke-cancel",
      async (session: ReturnType<typeof openModelSession>) => {
        await session.cancel();
      },
    ],
    [
      "steering",
      "model-sign-in-revoke-steer",
      async (session: ReturnType<typeof openModelSession>) => {
        await session.send("Only the open ones.", { auth: ALICE });
      },
    ],
    [
      "ending",
      "model-sign-in-revoke-end",
      async (session: ReturnType<typeof openModelSession>) => {
        await session.end();
      },
    ],
  ] as const)(
    "revokes a pending sign-in callback secret when %s the session",
    async (_label, sessionId, finish) => {
      const unregister = registerInProcessRun(sessionId, () => ({
        attributes: {},
        createdAt: new Date(),
        runId: sessionId,
        status: "running",
      }));
      try {
        const billing = billingProvider();
        const session = openModelSession({
          hostPorts: {
            host: {
              stepLifecycle: {
                seedContext: (ctx) => {
                  ctx.setVirtualContext(
                    RecordSignInCallbackSecretKey,
                    ({ attemptId, connectionName, secret, sessionId: sid }) =>
                      recordSignInCallbackSecret(sid, secret, { attemptId, connectionName }),
                  );
                  ctx.setVirtualContext(
                    RevokeSignInCallbackSecretKey,
                    ({ secret, sessionId: sid }) => revokeSignInCallbackSecret(sid, secret),
                  );
                },
              },
            },
          },
          models: { "billing/claude": billing.model },
          sessionId,
        });

        expect((await session.send(FIRST, { auth: ALICE })).status).toBe("parked");
        const [signIn] = await session.pending();
        const parsed = parseSignInCallbackSecret(signIn!.request.signIn!.callbackUrl!);
        expect(parsed).toBeDefined();
        expect(await readSignInCallbackSecret(parsed!.sessionId, parsed!.secret)).toMatchObject({
          active: true,
          attemptId: signIn!.interactionId,
        });

        await finish(session);
        expect(await readSignInCallbackSecret(parsed!.sessionId, parsed!.secret)).toBeUndefined();
      } finally {
        unregister();
      }
    },
  );

  it.each([
    [
      "has none",
      "model-sign-in-no-flow",
      () => Promise.reject(new ConnectionAuthorizationRequiredError("docs")),
      "The turn got no Docs API credential.",
    ],
    [
      "sees the provider reject it twice",
      "model-sign-in-no-flow-rejected",
      () => Promise.resolve({ token: "docs-token" }),
      "Docs API rejected the credential.",
    ],
  ])(
    "fails the turn without a card when a credential without a sign-in flow %s",
    async (_case, sessionId, getToken: () => Promise<TokenResult>, message) => {
      const docs = defineModel({
        auth: { displayName: "Docs API", getToken },
        authKey: "docs",
        create: () => rejectingModel(),
        id: "docs/reader",
      });
      const session = openModelSession({
        model: "docs/reader",
        models: { "docs/reader": docs },
        sessionId,
      });

      await session.send(FIRST, { auth: ALICE });
      const events = await session.readEvents();
      expect(signInOpenedEvents(events)).toEqual([]);
      expect(ofType(events, "turn.settled").at(-1)?.data).toMatchObject(
        authorizationFailed(message),
      );
    },
  );
});
