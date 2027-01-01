import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, ChannelInstrumentationKey } from "#context/keys.js";
import type { TurnPosition } from "#harness/session-machine/view.js";
import {
  buildTelemetryRuntimeContext,
  snapshotInstrumentationRuntimeContext,
  type BuildTelemetryRuntimeContextInput,
} from "#instrumentation/runtime-context.js";
import type { RuntimeContextResolver } from "#instrumentation/tracing/eve/otel-declaration.js";
import type { HarnessSession } from "#harness/types.js";
import type { InstrumentationModelStartedInput } from "#public/instrumentation/index.js";
import { captureLogRecords } from "#testing/log-records.js";

const session: HarnessSession = {
  compaction: {},
  continuationToken: "http:test-session",
  history: [],
  sessionId: "test-session",
};

const emissionState: TurnPosition = {
  sessionStarted: true,
  sequence: 2,
  stepIndex: 1,
  turnId: "turn_2",
  runId: "run_1",
};

const messages: readonly ModelMessage[] = [{ content: "hello", role: "user" }];

const FRAMEWORK_KEYS = {
  "eve.environment": "test",
};

function build(
  overrides: Partial<BuildTelemetryRuntimeContextInput> = {},
): Record<string, unknown> | undefined {
  return buildTelemetryRuntimeContext({
    attempt: 0,
    capturesContent: false,
    emissionState,
    environment: "test",
    modelInput: { instructions: undefined, messages },
    providerResolvers: [() => undefined],
    session,
    ...overrides,
  });
}

describe("buildTelemetryRuntimeContext", () => {
  it("returns undefined when no instrumentation is authored", () => {
    expect(build({ providerResolvers: undefined })).toBeUndefined();
  });

  it("emits only environment context when the resolver returns no values", () => {
    expect(build()).toEqual(FRAMEWORK_KEYS);
  });

  it("exposes the active channel kind and metadata to the resolver", () => {
    const ctx = new ContextContainer();
    const resolver: RuntimeContextResolver = (input) => {
      if (input.channel.kind !== "channel:support") return undefined;
      return {
        "slack.user_id":
          typeof input.channel.metadata["triggeringUserId"] === "string"
            ? input.channel.metadata["triggeringUserId"]
            : "",
      };
    };
    ctx.set(ChannelInstrumentationKey, {
      kind: "channel:support",
      metadata: { triggeringUserId: "U999" },
    });

    const runtimeContext = build({
      context: snapshotInstrumentationRuntimeContext(ctx),
      providerResolvers: [resolver],
    });

    expect(runtimeContext).toEqual({
      "eve.environment": "test",
      "slack.user_id": "U999",
    });
  });

  it("withholds model content from hosted unknown-audience resolvers", () => {
    let captured: InstrumentationModelStartedInput | undefined;

    build({
      providerResolvers: [
        (input: InstrumentationModelStartedInput) => {
          captured = input;
          return {};
        },
      ],
    });

    expect(captured?.modelInput).toEqual({ instructions: undefined, messages: [] });
  });

  it("exposes model content when worker controls allow it", () => {
    const ctx = new ContextContainer();
    ctx.set(ChannelInstrumentationKey, {
      kind: "channel:public",
      metadata: { audience: "public" },
    });
    let captured: InstrumentationModelStartedInput | undefined;

    contextStorage.run(ctx, () =>
      build({
        capturesContent: true,
        providerResolvers: [
          (input: InstrumentationModelStartedInput) => {
            captured = input;
            return {};
          },
        ],
      }),
    );

    expect(captured?.modelInput.messages).toEqual(messages);
  });

  it("snapshots resolver input so mutating live context cannot change it", () => {
    const roles = ["admin"];
    const channelMetadata = { nested: { value: "original" }, triggeringUserId: "U999" };
    const ctx = new ContextContainer();
    ctx.set(ChannelInstrumentationKey, {
      kind: "channel:support",
      metadata: channelMetadata,
    });
    ctx.set(AuthKey, {
      attributes: { roles },
      authenticator: "jwt",
      principalId: "user-current",
      principalType: "user",
    });

    let captured: InstrumentationModelStartedInput | undefined;
    build({
      context: snapshotInstrumentationRuntimeContext(ctx),
      providerResolvers: [
        (input: InstrumentationModelStartedInput) => {
          captured = input;
          return {};
        },
      ],
    });

    roles.push("mutated");
    channelMetadata.nested.value = "mutated";

    expect(captured?.session.auth.current?.attributes.roles).toEqual(["admin"]);
    if (captured?.channel.kind !== "channel:support") {
      throw new Error("expected support channel");
    }
    expect(captured.channel.metadata).toMatchObject({ nested: { value: "original" } });
  });

  describe("runtimeContext resolvers", () => {
    it("emits framework keys when a resolver returns undefined", () => {
      const resolver: RuntimeContextResolver = () => undefined;
      const runtimeContext = build({ providerResolvers: [resolver] });

      expect(runtimeContext).toEqual(FRAMEWORK_KEYS);
    });

    it("merges a single resolver beneath framework keys", () => {
      const resolver: RuntimeContextResolver = () => ({ team: "platform" });
      const runtimeContext = build({ providerResolvers: [resolver] });

      expect(runtimeContext).toEqual({ ...FRAMEWORK_KEYS, team: "platform" });
    });

    it("merges multiple resolvers, later ones overriding earlier", () => {
      const first: RuntimeContextResolver = () => ({ env: "prod", team: "a" });
      const second: RuntimeContextResolver = () => ({ team: "b" });
      const runtimeContext = build({
        providerResolvers: [first, second],
      });

      expect(runtimeContext).toEqual({ ...FRAMEWORK_KEYS, env: "prod", team: "b" });
    });

    it("drops reserved eve.* keys from resolver results", () => {
      const logs = captureLogRecords();
      const resolver: RuntimeContextResolver = () =>
        ({ "eve.session.id": "override", team: "platform" }) as never;
      const runtimeContext = build({ providerResolvers: [resolver] });

      expect(runtimeContext).toEqual({ ...FRAMEWORK_KEYS, team: "platform" });
      expect(logs.records).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "ignoring reserved instrumentation runtime context key",
        }),
      );
    });

    it("continues when a resolver throws", () => {
      const logs = captureLogRecords();
      const failing: RuntimeContextResolver = () => {
        throw new Error("boom");
      };
      const healthy: RuntimeContextResolver = () => ({ team: "platform" });
      const runtimeContext = build({
        providerResolvers: [failing, healthy],
      });

      expect(runtimeContext).toEqual({ ...FRAMEWORK_KEYS, team: "platform" });
      expect(logs.records).toContainEqual(
        expect.objectContaining({
          level: "warn",
          message: "ignoring instrumentation projection after projector failure",
        }),
      );
    });

    it("isolates session auth and parent references across resolvers", () => {
      const sharedContext = {
        currentAuth: {
          attributes: { roles: ["admin"] },
          authenticator: "jwt",
          principalId: "user-current",
          principalType: "user" as const,
        },
        initiatorAuth: {
          attributes: { roles: ["starter"] },
          authenticator: "jwt",
          principalId: "user-initiator",
          principalType: "user" as const,
        },
        parent: {
          callId: "call-1",
          rootSessionId: "root-session",
          sessionId: "parent-session",
          turn: { id: "turn_0", sequence: 0 },
        },
      };

      const seenInSecond: {
        currentRoles?: unknown;
        initiatorRoles?: unknown;
        parentSessionId?: unknown;
      } = {};

      const mutating: RuntimeContextResolver = (input) => {
        if (input.session.auth.current !== null) {
          (input.session.auth.current.attributes.roles as string[]).push("tampered");
        }
        if (input.session.auth.initiator !== null) {
          (input.session.auth.initiator.attributes.roles as string[]).push("tampered");
        }
        if (input.session.parent !== undefined) {
          (input.session.parent as { sessionId: string }).sessionId = "tampered-parent";
        }
        return { first: true };
      };
      const observer: RuntimeContextResolver = (input) => {
        seenInSecond.currentRoles = input.session.auth.current?.attributes.roles;
        seenInSecond.initiatorRoles = input.session.auth.initiator?.attributes.roles;
        seenInSecond.parentSessionId = input.session.parent?.sessionId;
        return { second: true };
      };

      const runtimeContext = build({
        context: sharedContext,
        providerResolvers: [mutating, observer],
      });

      expect(runtimeContext).toEqual({ ...FRAMEWORK_KEYS, first: true, second: true });
      expect(seenInSecond).toEqual({
        currentRoles: ["admin"],
        initiatorRoles: ["starter"],
        parentSessionId: "parent-session",
      });
      expect(sharedContext.currentAuth.attributes.roles).toEqual(["admin"]);
      expect(sharedContext.initiatorAuth.attributes.roles).toEqual(["starter"]);
      expect(sharedContext.parent.sessionId).toBe("parent-session");
    });

    it("returns undefined when no resolvers are configured", () => {
      expect(build({ providerResolvers: undefined })).toBeUndefined();
      expect(build({ providerResolvers: [] })).toBeUndefined();
    });

    it("clones URL, Uint8Array, and ArrayBuffer parts in modelInput lazily without logging warnings", () => {
      const logs = captureLogRecords();
      let seenModelInput: InstrumentationModelStartedInput["modelInput"] | undefined;
      const bytes = new Uint8Array([1, 2, 3, 4]);
      const buf = new Uint8Array([5, 6]).buffer;
      const url = new URL("https://example.com/a.png");

      build({
        capturesContent: true,
        modelInput: {
          instructions: "Check files",
          messages: [
            {
              content: [
                { data: bytes, mediaType: "image/png", type: "file" },
                { data: buf, mediaType: "application/octet-stream", type: "file" },
              ],
              role: "user",
            },
            {
              content: [
                {
                  output: { data: { type: "url", url }, type: "file" },
                  toolCallId: "c1",
                  toolName: "show_image",
                  type: "tool-result",
                },
              ],
              role: "tool",
            },
          ] as never,
        },
        providerResolvers: [
          (input) => {
            seenModelInput = input.modelInput;
            return { ok: true };
          },
        ],
      });

      bytes[0] = 99;
      expect(logs.records).toEqual([]);
      expect(seenModelInput?.instructions).toBe("Check files");
      const userParts = (seenModelInput?.messages[0] as { content: Array<{ data: unknown }> })
        .content;
      expect(userParts[0]?.data).toBeInstanceOf(Uint8Array);
      expect(Array.from(userParts[0]?.data as Uint8Array)).toEqual([1, 2, 3, 4]);
      expect(userParts[1]?.data).toBeInstanceOf(ArrayBuffer);
      expect(Array.from(new Uint8Array(userParts[1]?.data as ArrayBuffer))).toEqual([5, 6]);
      const toolOutputUrl = (
        seenModelInput?.messages[1] as {
          content: Array<{ output: { data: { url: unknown } } }>;
        }
      ).content[0]?.output.data.url;
      expect(toolOutputUrl).toBeInstanceOf(URL);
      expect((toolOutputUrl as URL).href).toBe("https://example.com/a.png");

      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      build({
        capturesContent: true,
        modelInput: { instructions: undefined, messages: [cyclic] as never },
        providerResolvers: [() => ({ untouched: true })],
      });
      expect(logs.records).toEqual([]);
    });
  });
});
