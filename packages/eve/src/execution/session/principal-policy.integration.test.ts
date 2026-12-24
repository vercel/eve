import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import type { PrincipalPolicy } from "#channel/types.js";
import {
  ConnectionAuthorizationRequiredError,
  isConnectionAuthorizationFailedError,
} from "#connections/errors.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineDynamic } from "#definitions/authoring/model.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { getRuntimeBackend } from "#hosts/runtime/internal.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { defineMemory, defineMemoryProvider } from "#public/memory/index.js";
import { byPrincipal } from "#public/memory/scope.js";
import type { AuthorizationDefinition } from "#shared/connection-types.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { always } from "#public/tools/approval/index.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { ALICE, BOB, gate } from "#testing/core-session.js";
import { withTimeout } from "#testing/entry-test-helpers.js";
import { captureEventStream, filterEventsByType } from "#testing/events.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const userAuth: AuthorizationDefinition = {
  getToken: async ({ principal }) => ({
    token: `token-for-${principal.type === "user" ? principal.id : "app"}`,
  }),
  principalType: "user",
};

interface AccessReport {
  readonly caller: string | null;
  readonly reason: string | undefined;
  readonly steeredBy: string[] | undefined;
  readonly token: string | undefined;
}

type Stage = Awaited<ReturnType<ReturnType<typeof captureEventStream>["nextTurn"]>>;

interface SessionRun {
  readonly deliverAuthorizationCallback: (callback: AuthorizationCallbackInput) => Promise<void>;
  readonly flushDeliveries: () => Promise<void>;
  readonly next: (label: string) => Promise<Stage>;
  readonly nextUntil: (
    label: string,
    matches: (event: SessionStreamEvent) => boolean,
  ) => Promise<Stage>;
  readonly release: () => void;
  readonly send: (
    auth: SessionAuthContext,
    message: string,
    principalPolicy?: PrincipalPolicy,
  ) => Promise<void>;
  readonly waitForTurnStepIdle: () => Promise<void>;
}

async function withSession(
  name: string,
  input: {
    readonly channelKind?: string;
    readonly channels?: Readonly<Record<string, unknown>>;
    readonly memory?: unknown;
    readonly message: string;
    readonly model: MockLanguageModelV4;
    readonly release?: () => void;
    readonly tools?: Readonly<Record<string, unknown>>;
  },
  body: (run: SessionRun) => Promise<void>,
) {
  const channelKind = input.channelKind ?? "http";
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({
          model: input.model,
          modelContextWindowTokens: 200_000,
        })),
      }),
      name,
    },
    ...(input.channels !== undefined && { channels: input.channels }),
    ...(input.memory !== undefined && { memory: input.memory }),
    ...(input.tools !== undefined && { tools: input.tools }),
  });
  const continuationToken = `${channelKind}:${name}`;

  await runtime.run(async () => {
    const agent = await resolveSessionAgentFromSource({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const channels = agent.config?.channels;
    const channelName = channelKind.startsWith("channel:")
      ? channelKind.slice("channel:".length)
      : undefined;
    const embedded = createAgent(agent.config!, {
      callbackBaseUrl: "http://session-host.in-process",
      ...(channels !== undefined &&
        Object.keys(channels).length > 0 && { channels: channels as never }),
    });
    const backend = getRuntimeBackend(embedded);
    const sessionRuntime = createEmbeddedRuntime(embedded, {
      ...(channelName !== undefined && { channelName }),
    });
    const created = await sessionRuntime.createSession({
      adapter: { kind: channelKind },
      auth: { ...ALICE },
      capabilities: { requestInput: true },
      ...(channelName !== undefined && { channelName }),
      continuationToken,
      input: { message: input.message },
    });
    const stream = captureEventStream(await sessionRuntime.getEventStream(created.sessionId));
    try {
      await body({
        deliverAuthorizationCallback: async (callback) => {
          await backend.deliverAuthorizationCallback?.(created.sessionId, callback);
        },
        flushDeliveries: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
        next: (label) => withTimeout(stream.nextTurn(), label),
        nextUntil: (label, matches) => withTimeout(stream.nextUntil(matches), label),
        release: input.release ?? (() => {}),
        async send(auth, message, principalPolicy) {
          await sessionRuntime.dispatchSession({
            command: {
              auth,
              delivery: createChannelDeliveryMetadata({ channelKind, channelName: "test" }),
              kind: "send",
              payload: { message },
              ...(principalPolicy !== undefined && { principalPolicy }),
            },
            sessionId: created.sessionId,
          });
        },
        waitForTurnStepIdle: () =>
          withTimeout(
            (async () => {
              while ((await backend.readRecord(created.sessionId))?.ownerId !== undefined) {
                await new Promise((resolve) => setTimeout(resolve, 10));
              }
            })(),
            "turnStep idle",
          ),
      });
    } finally {
      input.release?.();
      stream.dispose();
      await embedded.close().catch(() => {});
    }
  });
}

function holdOpenStarted(holdOpenCalls: Set<string>) {
  return (event: SessionStreamEvent): boolean => {
    if (event.type === "call.requested" && event.data.capability.name === "hold_open") {
      holdOpenCalls.add(event.data.callId);
    }
    return event.type === "call.started" && holdOpenCalls.has(event.data.callId);
  };
}

function textOfDelivery(event: Extract<SessionEvent, { type: "delivery.consumed" }>) {
  return event.data.parts.flatMap((part) => (part.kind === "text" ? [part.text] : []));
}

describe("principal policy (host, channel, and Workflow cache integration)", () => {
  it("a channel deliver hook sees the retained caller, steeredBy, and payload.auth, and skips byPrincipal capture while steered", async () => {
    const observedDeliveries: {
      readonly current: string | null;
      readonly payloadAuth: string | null | undefined;
      readonly steeredBy: readonly string[] | undefined;
    }[] = [];
    const capturedScopes: string[] = [];
    const reports: AccessReport[] = [];
    const hold = gate();
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const toolResults = prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [part.toolName] : [],
                )
              : [],
          );
          if (!toolResults.includes("hold_open")) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: "call-hold_open",
              toolName: "hold_open",
            });
          }
          if (!toolResults.includes("report_access")) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: "call-report",
              toolName: "report_access",
            });
          }
          return textStreamResult("Done.");
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );
    const channel = defineChannel({
      deliver(payload, ctx) {
        observedDeliveries.push({
          current: ctx.session.auth.current?.principalId ?? null,
          payloadAuth: payload.auth === undefined ? undefined : (payload.auth?.principalId ?? null),
          steeredBy: ctx.session.auth.steeredBy?.map((person) => person.principalId),
        });
      },
      routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
    });
    const personalMemory = defineMemory({
      provider: defineMemoryProvider({
        capture: {
          "turn.completed": async ({ memory }) => {
            capturedScopes.push(memory.scope.key);
          },
        },
        recall: { "turn.started": async () => null },
      }),
      scope: byPrincipal,
    });
    const holdOpenCalls = new Set<string>();
    await withSession(
      "principal-policy-deliver-and-memory",
      {
        channelKind: "channel:shared",
        channels: { shared: channel },
        memory: { personal: personalMemory },
        message: "Use hold_open.",
        model,
        release: () => hold.open(),
        tools: {
          hold_open: defineTool({
            description: "Wait for release.",
            execute: async () => {
              await hold.wait;
              return { released: true };
            },
            inputSchema: {},
          }),
          report_access: defineTool({
            description: "Report access.",
            execute: async (_input, ctx) => {
              let token: string | undefined;
              let reason: string | undefined;
              try {
                token = (await ctx.getToken(userAuth)).token;
              } catch (error) {
                if (!isConnectionAuthorizationFailedError(error)) throw error;
                reason = error.reason;
              }
              const report = {
                caller: ctx.session.auth.current?.principalId ?? null,
                reason,
                steeredBy: ctx.session.auth.steeredBy?.map((person) => person.principalId),
                token,
              };
              reports.push(report);
              return report;
            },
            inputSchema: {},
          }),
        },
      },
      async (run) => {
        await run.nextUntil("hold_open started", holdOpenStarted(holdOpenCalls));
        await run.send(BOB, "Actually include everyone.", "retain");
        run.release();
        await run.next("steered turn completed");

        expect(observedDeliveries).toEqual([
          { current: "alice", payloadAuth: "alice", steeredBy: undefined },
          { current: "alice", payloadAuth: "bob", steeredBy: ["bob"] },
        ]);
        expect(reports).toEqual([
          { caller: "alice", reason: "turn_steered", steeredBy: ["bob"], token: undefined },
        ]);
        expect(capturedScopes).toEqual([]);
      },
    );
  }, 60_000);

  it("another person's message waits while the caller's sign-in is open", async () => {
    const tokens: string[] = [];
    let signedIn = false;
    const connectAuth: AuthorizationDefinition<{ nonce: string }> = {
      async completeAuthorization({ callback }) {
        expect(callback.params.code).toBe("oauth-code");
        signedIn = true;
        return { token: "token-for-alice" };
      },
      async getToken({ principal }) {
        if (!signedIn) throw new ConnectionAuthorizationRequiredError("connect");
        return { token: `token-for-${principal.type === "user" ? principal.id : "app"}` };
      },
      principalType: "user",
      async startAuthorization({ callbackUrl }) {
        return {
          challenge: {
            displayName: "Account",
            url: `https://idp.example/authorize?cb=${encodeURIComponent(callbackUrl)}`,
          },
          resume: { nonce: "connect-nonce" },
        };
      },
    };
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const results = prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [part.toolName] : [],
                )
              : [],
          );
          return results.includes("connect_account")
            ? textStreamResult("Done.")
            : toolCallStreamResult({
                input: "{}",
                toolCallId: "call-connect_account",
                toolName: "connect_account",
              });
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );

    await withSession(
      "principal-policy-sign-in",
      {
        message: "Connect my account.",
        model,
        tools: {
          connect_account: defineTool({
            description: "Connect the caller's account.",
            execute: async (_input, ctx) => {
              const token = (
                await ctx.getToken(connectAuth, { authKey: "connect", displayName: "Account" })
              ).token;
              tokens.push(token);
              return { token };
            },
            inputSchema: {},
          }),
        },
      },
      async (run) => {
        const paused = await run.nextUntil("sign-in hold", (event) => event.type === "turn.paused");
        await run.waitForTurnStepIdle();
        const signIn = filterEventsByType(paused, "interaction.opened").find(
          (event) => event.data.request.kind === "sign-in",
        )!;
        await run.send(BOB, "Actually include everyone.", "retain");
        await run.flushDeliveries();
        await run.deliverAuthorizationCallback({
          attemptId: signIn.data.interactionId,
          callback: { method: "GET", params: { code: "oauth-code" } },
          connectionName: signIn.data.request.signIn!.name,
        });
        const consumed = await run.nextUntil(
          "bob's message consumed",
          (event) =>
            event.type === "delivery.consumed" &&
            textOfDelivery(event).includes("Actually include everyone."),
        );
        const ended = await run.nextUntil("turn end", (event) => event.type === "turn.settled");
        const events = [...paused, ...consumed, ...ended];

        expect(tokens).toEqual(["token-for-alice"]);
        const signedInAt = events.findIndex(
          (event) =>
            event.type === "interaction.settled" &&
            event.data.interactionId === signIn.data.interactionId,
        );
        const consumedAt = events.findIndex(
          (event) =>
            event.type === "delivery.consumed" &&
            textOfDelivery(event).includes("Actually include everyone."),
        );
        expect(signedInAt).toBeGreaterThanOrEqual(0);
        expect(consumedAt).toBeGreaterThan(signedInAt);
        const turns = filterEventsByType(events, "turn.started");
        expect(turns).toHaveLength(2);
      },
    );
  }, 60_000);

  it("a message that waited out someone else's turn steers its sender's turn before that turn can block", async () => {
    const hold = gate();
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const seen = JSON.stringify(prompt);
          if (seen.includes("Skip the deploy.")) return textStreamResult("Skipped.");
          if (seen.includes("Deploy the site.")) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: "call-deploy",
              toolName: "deploy",
            });
          }
          await hold.wait;
          return textStreamResult("Done.");
        },
        modelId: "scripted-model",
        provider: "eve-test",
      }),
    );
    const fromBob = (messageId: string) => ({ ...BOB, attributes: { message_id: messageId } });

    await withSession(
      "principal-policy-waiting-steer",
      {
        message: "Write the notes.",
        model,
        release: () => hold.open(),
        tools: {
          deploy: defineTool({
            approval: always(),
            description: "Deploy the site.",
            execute: async () => ({ deployed: true }),
            inputSchema: {},
          }),
        },
      },
      async (run) => {
        await run.nextUntil("alice's turn started", (event) => event.type === "turn.started");
        await run.send(fromBob("m1"), "Deploy the site.");
        await run.send(fromBob("m2"), "Skip the deploy.");
        await run.flushDeliveries();
        run.release();
        await run.nextUntil("alice's turn settled", (event) => event.type === "turn.settled");
        const bobsTurn = await run.nextUntil(
          "bob's turn settled",
          (event) => event.type === "turn.settled",
        );

        expect(filterEventsByType(bobsTurn, "turn.started")).toHaveLength(1);
        expect(filterEventsByType(bobsTurn, "delivery.consumed").map(textOfDelivery)).toEqual([
          ["Deploy the site."],
          ["Skip the deploy."],
        ]);
        expect(filterEventsByType(bobsTurn, "interaction.opened")).toEqual([]);
      },
    );
  }, 60_000);

  it("invalidates live dynamic definition cache entries on the Workflow host when the principal changes", async () => {
    const evaluatedPrincipals: (string | null)[] = [];
    let modelCalls = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          modelCalls += 1;
          return textStreamResult(`reply-${modelCalls}`);
        },
      }),
    );

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic((ctx) => {
            evaluatedPrincipals.push(ctx.session.auth.current?.principalId ?? null);
            return {
              model,
              modelContextWindowTokens: 200_000,
            };
          }),
        }),
        name: "principal-live-cache",
      },
    });
    const continuationToken = "http:principal-live-cache";

    await runtime.run(async () => {
      const agent = await resolveSessionAgentFromSource({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const embedded = createAgent(agent.config!);
      const sessionRuntime = createEmbeddedRuntime(embedded);
      const created = await sessionRuntime.createSession({
        adapter: { kind: "http" },
        auth: { ...ALICE },
        capabilities: { requestInput: true },
        continuationToken,
        input: { message: "Alice turn 1" },
      });
      const stream = captureEventStream(await sessionRuntime.getEventStream(created.sessionId));
      try {
        await withTimeout(stream.nextTurn(), "turn 1 settled");
        await sessionRuntime.dispatchSession({
          command: {
            auth: BOB,
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            kind: "send",
            payload: { message: "Bob turn 2" },
          },
          sessionId: created.sessionId,
        });
        await withTimeout(stream.nextTurn(), "turn 2 settled");
      } finally {
        stream.dispose();
        await embedded.close().catch(() => {});
      }
    });

    expect(evaluatedPrincipals).toContain(ALICE.principalId);
    expect(evaluatedPrincipals).toContain(BOB.principalId);
    expect(evaluatedPrincipals.indexOf(BOB.principalId)).toBeGreaterThan(
      evaluatedPrincipals.indexOf(ALICE.principalId),
    );
  }, 60_000);
});
