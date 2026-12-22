import { describe, expect, it, vi } from "vitest";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanProcessor as OpenTelemetrySpanProcessor,
} from "@opentelemetry/sdk-trace-base";

import type { SpanProcessor } from "#instrumentation/tracing/eve/otel-configuration.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { setLogRecordSubscriber, type LogRecord } from "#context/logging.js";
import {
  AuthKey,
  InitiatorAuthKey,
  SessionIdKey,
  SteeredByKey,
  type SessionAuthContext,
} from "#context/keys.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { contentFilteringProcessor } from "#instrumentation/tracing/eve/content-span-processor.js";
import type { SpanExportContext } from "#instrumentation/tracing/eve/span-export-policy.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function recordingProcessor(): SpanProcessor & {
  readonly ended: unknown[];
  readonly started: unknown[];
} {
  const ended: unknown[] = [];
  const started: unknown[] = [];
  return {
    ended,
    forceFlush: () => Promise.resolve(),
    onEnd: (span) => {
      ended.push(span);
    },
    onStart: (span) => {
      started.push(span);
    },
    started,
    shutdown: () => Promise.resolve(),
  };
}

function span(attributes: Record<string, unknown>): unknown {
  return {
    attributes,
    spanContext: () => ({ spanId: "span", traceId: "trace" }),
  };
}

describe("contentFilteringProcessor", () => {
  it("forwards the span untouched when the destination declined nothing", () => {
    const downstream = recordingProcessor();
    const original = span({ "gen_ai.input.messages": "what the user said" });

    contentFilteringProcessor(downstream).onEnd(original as never);

    expect(downstream.ended).toEqual([original]);
  });

  it("forwards a copy without what the destination declined", () => {
    const downstream = recordingProcessor();

    contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true }),
    }).onEnd(
      span({
        "gen_ai.input.messages": "what the user said",
        "ai.response.text": "what the model said",
      }) as never,
    );

    expect((downstream.ended[0] as { attributes: unknown }).attributes).toEqual({
      "ai.response.text": "what the model said",
    });
  });

  it("drops the span when its policy throws", () => {
    const downstream = recordingProcessor();

    contentFilteringProcessor(downstream, {
      span: () => {
        throw new Error("policy failed");
      },
    }).onEnd(
      span({
        "gen_ai.input.messages": "what the user said",
        "service.name": "weather",
      }) as never,
    );

    expect(downstream.ended).toEqual([]);
  });

  it("drops the span when a redaction decision names no direction", () => {
    const downstream = recordingProcessor();

    contentFilteringProcessor(downstream, {
      span: () => ({ redact: true }) as never,
    }).onEnd(span({ "gen_ai.input.messages": "what the user said" }) as never);

    expect(downstream.ended).toEqual([]);
  });

  it("drops the span when one decision combines emission and redaction", () => {
    const downstream = recordingProcessor();

    contentFilteringProcessor(downstream, {
      span: () => ({ emit: true, redact: true, inputs: true }) as never,
    }).onEnd(span({ "gen_ai.input.messages": "what the user said" }) as never);

    expect(downstream.ended).toEqual([]);
  });

  it("reports the content policy visible to each destination", () => {
    const downstream = recordingProcessor();
    const original = span({
      "agent.trace.content.input": true,
      "agent.trace.content.output": true,
      "gen_ai.input.messages": "what the user said",
    });

    contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true }),
    }).onEnd(original as never);

    expect((downstream.ended[0] as { attributes: unknown }).attributes).toEqual({
      "agent.trace.content.input": false,
      "agent.trace.content.output": true,
    });
    expect((original as { attributes: unknown }).attributes).toEqual({
      "agent.trace.content.input": true,
      "agent.trace.content.output": true,
      "gen_ai.input.messages": "what the user said",
    });
  });

  it("leaves the original span's attributes in place for the other destinations", () => {
    const kept = recordingProcessor();
    const declined = recordingProcessor();
    const original = span({ "gen_ai.input.messages": "what the user said" });

    contentFilteringProcessor(declined, {
      span: () => ({ redact: true, inputs: true, outputs: true }),
    }).onEnd(original as never);
    kept.onEnd(original as never);

    expect((declined.ended[0] as { attributes: unknown }).attributes).toEqual({});
    expect((kept.ended[0] as { attributes: unknown }).attributes).toEqual({
      "gen_ai.input.messages": "what the user said",
    });
  });

  it("keeps the rest of the span surface reachable on the copy", () => {
    const downstream = recordingProcessor();

    contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true, outputs: true }),
    }).onEnd(span({ "gen_ai.input.messages": "what the user said" }) as never);

    expect((downstream.ended[0] as { spanContext: () => unknown }).spanContext()).toEqual({
      spanId: "span",
      traceId: "trace",
    });
  });

  it("withholds exception details when outputs are declined", () => {
    const downstream = recordingProcessor();
    const original = {
      ...(span({ "service.name": "weather" }) as object),
      events: [
        { attributes: { "exception.message": "private output" }, name: "exception" },
        { attributes: { detail: "private event data" }, name: "turn.completed" },
      ],
      status: { code: 2, message: "private failure detail" },
    };

    contentFilteringProcessor(downstream, {
      span: ({ name }) => ({ redact: true, outputs: name !== "metadata" }),
    }).onEnd(original as never);

    const visible = downstream.ended[0] as {
      events: unknown[];
      status: unknown;
    };
    expect(visible.events).toEqual([{ attributes: undefined, name: "turn.completed" }]);
    expect(visible.status).toEqual({ code: 2 });
    expect(original.events).toHaveLength(2);
    expect(original.status).toEqual({ code: 2, message: "private failure detail" });
  });

  it("redacts initial attributes before onStart without exposing the original", () => {
    const downstream = recordingProcessor();
    const original = span({
      "gen_ai.input.messages": "what the user said",
      "service.name": "weather",
    });

    contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true }),
    }).onStart(original as never, undefined as never);

    expect(downstream.started[0]).not.toBe(original);
    expect((downstream.started[0] as { attributes: unknown }).attributes).toEqual({
      "service.name": "weather",
    });
    expect((original as { attributes: unknown }).attributes).toHaveProperty(
      "gen_ai.input.messages",
      "what the user said",
    );
  });

  it("reuses and refreshes one facade from onStart through onEnd", () => {
    const downstream = recordingProcessor();
    const original = span({
      "gen_ai.input.messages": "what the user said",
      "service.name": "weather",
    }) as { attributes: Record<string, unknown> };
    const processor = contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true }),
    });

    processor.onStart(original as never, undefined as never);
    const retainedAttributes = (downstream.started[0] as { attributes: unknown }).attributes;
    original.attributes["ai.response.text"] = "what the model said";
    processor.onEnd(original as never);

    expect(downstream.started[0]).toBe(downstream.ended[0]);
    expect((downstream.ended[0] as { attributes: unknown }).attributes).toBe(retainedAttributes);
    expect((downstream.started[0] as { attributes: unknown }).attributes).toEqual({
      "ai.response.text": "what the model said",
      "service.name": "weather",
    });
  });

  it("keeps SDK methods bound to the original span", () => {
    let original: {
      attributes: Record<string, unknown>;
      fluent(): unknown;
      setAttribute(key: string, value: unknown): unknown;
      spanContext(): unknown;
    };
    original = {
      attributes: { "gen_ai.input.messages": "what the user said" },
      fluent() {
        return this;
      },
      setAttribute(key, value) {
        this.attributes[key] = value;
        return this;
      },
      spanContext() {
        if (this !== original) throw new Error("wrong span receiver");
        return { spanId: "span", traceId: "trace" };
      },
    };
    const downstream = recordingProcessor();
    const processor = contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true }),
    });

    processor.onStart(original as never, undefined as never);

    expect((downstream.started[0] as { spanContext(): unknown }).spanContext()).toEqual({
      spanId: "span",
      traceId: "trace",
    });
    expect((downstream.started[0] as { fluent(): unknown }).fluent()).toBe(downstream.started[0]);
    expect((downstream.started[0] as { valueOf(): unknown }).valueOf()).toBe(downstream.started[0]);
    const facade = downstream.started[0] as {
      attributes: Record<string, unknown>;
      setAttribute(key: string, value: unknown): unknown;
    };
    expect(facade.setAttribute("service.name", "weather")).toBe(facade);
    expect(facade.attributes["service.name"]).toBe("weather");
  });

  it("continues refreshing after a processor freezes the facade", () => {
    const downstream = recordingProcessor();
    const original = span({ "gen_ai.input.messages": "what the user said" }) as {
      attributes: Record<string, unknown>;
    };
    const processor = contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true }),
    });

    processor.onStart(original as never, undefined as never);
    Object.freeze(downstream.started[0]);
    original.attributes["ai.response.text"] = "what the model said";

    expect(() => processor.onEnd(original as never)).not.toThrow();
    expect((downstream.ended[0] as { attributes: unknown }).attributes).toEqual({
      "ai.response.text": "what the model said",
    });
  });

  it("facades a real OpenTelemetry span across both callbacks", () => {
    const downstream = recordingProcessor();
    const filtering = contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true }),
    });
    const provider = new BasicTracerProvider({
      spanProcessors: [filtering as OpenTelemetrySpanProcessor],
    });
    const span = provider.getTracer("test").startSpan("test", {
      attributes: { "gen_ai.input.messages": "what the user said" },
    });

    span.setAttribute("ai.response.text", "what the model said");
    span.end();

    expect(downstream.started[0]).toBe(downstream.ended[0]);
    expect((downstream.started[0] as { spanContext(): unknown }).spanContext()).toEqual(
      span.spanContext(),
    );
    expect((downstream.ended[0] as { attributes: unknown }).attributes).toEqual({
      "ai.response.text": "what the model said",
    });
  });

  it.each([
    ["public", true],
    ["private", false],
    ["unknown", false],
  ] as const)("retains content for the %s audience: %s", (audience, retained) => {
    const downstream = recordingProcessor();
    contentFilteringProcessor(downstream, {
      span: ({ audience }) =>
        audience === "public" ? { emit: true } : { redact: true, inputs: true, outputs: true },
    }).onEnd(
      span({
        "agent.channel.audience": audience,
        "gen_ai.input.messages": "input",
        "ai.response.text": "output",
      }) as never,
    );

    const expected: Record<string, unknown> = { "agent.channel.audience": audience };
    if (retained) {
      expected["gen_ai.input.messages"] = "input";
      expected["ai.response.text"] = "output";
    }
    expect((downstream.ended[0] as { attributes: Record<string, unknown> }).attributes).toEqual(
      expected,
    );
  });

  it("fails closed when audience attributes disagree", () => {
    const downstream = recordingProcessor();
    contentFilteringProcessor(downstream, {
      span: ({ audience }) =>
        audience === "public" ? { emit: true } : { redact: true, inputs: true, outputs: true },
    }).onEnd(
      span({
        "agent.channel.audience": "public",
        "gen_ai.input.messages": "private",
        "ai.settings.context.eve.channel.audience": "private",
      }) as never,
    );

    expect(
      (downstream.ended[0] as { attributes: Record<string, unknown> }).attributes,
    ).not.toHaveProperty("gen_ai.input.messages");
  });

  it("passes only attributes visible after earlier policy stages", () => {
    const downstream = recordingProcessor();
    const keys: string[] = [];

    contentFilteringProcessor(downstream, [
      { span: () => ({ redact: true, inputs: true }) },
      {
        attribute: ({ key }) => {
          keys.push(key);
          return { emit: true };
        },
      },
    ]).onEnd(
      span({
        "gen_ai.input.messages": "private input",
        "service.name": "weather",
      }) as never,
    );

    expect(keys).not.toContain("gen_ai.input.messages");
    expect(keys).toContain("service.name");
    expect((downstream.ended[0] as { attributes: unknown }).attributes).toEqual({
      "service.name": "weather",
    });
  });

  it("can drop an individual span", () => {
    const downstream = recordingProcessor();
    contentFilteringProcessor(downstream, {
      span: ({ name }) => ({ emit: name !== "private-work" }),
    }).onEnd({
      ...(span({}) as object),
      name: "private-work",
    } as never);

    expect(downstream.ended).toEqual([]);
  });

  it("can drop and replace individual attributes", () => {
    const downstream = recordingProcessor();
    contentFilteringProcessor(downstream, {
      attribute: ({ key }) =>
        key === "secret"
          ? { emit: false }
          : key === "email"
            ? { replace: true, value: "[redacted]" }
            : key === "ambiguous"
              ? ({ emit: false, replace: true, value: "replacement" } as never)
              : key === "missing"
                ? ({ replace: true } as never)
                : { emit: true },
    }).onEnd(
      span({
        ambiguous: "original",
        email: "ada@example.com",
        missing: "value",
        secret: "value",
      }) as never,
    );

    expect((downstream.ended[0] as { attributes: unknown }).attributes).toEqual({
      email: "[redacted]",
    });
  });

  it("preserves local trace session release through the wrapper", async () => {
    const releaseConversation = vi.fn(async () => true);
    const downstream: SpanProcessor & {
      releaseConversation(sessionId: string): Promise<boolean>;
    } = { ...recordingProcessor(), releaseConversation };
    const processor = contentFilteringProcessor(downstream, {
      span: () => ({ redact: true, inputs: true, outputs: true }),
    }) as SpanProcessor & { releaseConversation(sessionId: string): Promise<boolean> };

    await expect(processor.releaseConversation("session-1")).resolves.toBe(true);
    expect(releaseConversation).toHaveBeenCalledExactlyOnceWith("session-1");
  });

  it("leaves session undefined for spans started outside a session", () => {
    const seen: {
      readonly span: SpanExportContext[];
      readonly attribute: SpanExportContext[];
    } = { attribute: [], span: [] };
    const downstream = recordingProcessor();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        contentFilteringProcessor(downstream, {
          span: (context) => {
            seen.span.push(context);
            return { emit: true };
          },
          attribute: ({ span: context }) => {
            seen.attribute.push(context);
            return { emit: true };
          },
        }) as OpenTelemetrySpanProcessor,
      ],
    });

    const outside = provider.getTracer("test").startSpan("http.request", {
      attributes: { "http.route": "/api/agent" },
    });
    outside.end();

    contextStorage.run(new ContextContainer(), () => {
      const noSession = provider.getTracer("test").startSpan("bootstrap", {
        attributes: { "service.name": "eve" },
      });
      noSession.end();
    });

    expect(seen.span).toHaveLength(2);
    expect(seen.span.every((context) => context.session === undefined)).toBe(true);
    expect(seen.span.every((context) => !Object.hasOwn(context, "session"))).toBe(true);
    expect(seen.attribute.every((context) => context.session === undefined)).toBe(true);
  });

  it("captures session id and auth from async context at onStart and filters by it", () => {
    const alice: SessionAuthContext = {
      attributes: { tier: "internal" },
      authenticator: "jwt-hmac",
      principalId: "alice",
      principalType: "user",
    };
    const bob: SessionAuthContext = {
      attributes: { tier: "public" },
      authenticator: "jwt-hmac",
      principalId: "bob",
      principalType: "user",
    };
    const carol: SessionAuthContext = {
      attributes: {},
      authenticator: "jwt-hmac",
      principalId: "carol",
      principalType: "user",
    };
    const seen: {
      readonly span: SpanExportContext[];
      readonly attribute: SpanExportContext[];
    } = { attribute: [], span: [] };
    const downstream = recordingProcessor();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        contentFilteringProcessor(downstream, {
          span: (context) => {
            seen.span.push(context);
            return { emit: context.session?.auth.current?.attributes["tier"] !== "internal" };
          },
          attribute: ({ span: context }) => {
            seen.attribute.push(context);
            return { emit: true };
          },
        }) as OpenTelemetrySpanProcessor,
      ],
    });

    const keptCtx = new ContextContainer();
    keptCtx.set(SessionIdKey, "sess-public");
    keptCtx.set(AuthKey, bob);
    keptCtx.set(InitiatorAuthKey, alice);
    keptCtx.set(SteeredByKey, [carol]);

    const keptSpan = contextStorage.run(keptCtx, () =>
      provider.getTracer("test").startSpan("execute_tool lookup", {
        attributes: { "service.name": "eve" },
      }),
    );
    keptSpan.end();

    const droppedCtx = new ContextContainer();
    droppedCtx.set(SessionIdKey, "sess-internal");
    droppedCtx.set(AuthKey, alice);
    contextStorage.run(droppedCtx, () => {
      provider.getTracer("test").startSpan("invoke_agent").end();
    });

    expect(seen.span[0]?.session).toEqual({
      auth: { current: bob, initiator: alice, steeredBy: [carol] },
      id: "sess-public",
    });
    expect(seen.attribute[0]?.session).toEqual(seen.span[0]?.session);
    expect(seen.span[1]?.session).toEqual({
      auth: { current: alice, initiator: alice },
      id: "sess-internal",
    });
    expect(downstream.ended).toHaveLength(1);
  });

  it("passes the active session across turns in a real session", async () => {
    const alice: SessionAuthContext = {
      attributes: { plan: "standard" },
      authenticator: "oidc",
      principalId: "alice",
      principalType: "user",
    };
    const bob: SessionAuthContext = {
      attributes: { plan: "excluded" },
      authenticator: "oidc",
      principalId: "bob",
      principalType: "user",
    };
    const seen: SpanExportContext[] = [];
    const toolSessions: { readonly id: string; readonly auth: unknown }[] = [];
    const downstream = recordingProcessor();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        contentFilteringProcessor(downstream, {
          span: (context) => {
            seen.push(context);
            return { emit: context.session?.auth.current?.attributes["plan"] !== "excluded" };
          },
        }) as OpenTelemetrySpanProcessor,
      ],
    });
    const scripted = createScriptedModel([
      { toolCall: { id: "call-1", input: {}, name: "trace_work" } },
      "First turn done.",
      { toolCall: { id: "call-2", input: {}, name: "trace_work" } },
      "Second turn done.",
    ]);
    const session = createCoreSession({
      agent: {
        model: scripted.model,
        modelContextWindowTokens: 128_000,
        tools: {
          trace_work: defineTool({
            description: "Emit a span inside the active session.",
            inputSchema: { properties: {}, type: "object" },
            execute(_input, ctx) {
              toolSessions.push({ auth: ctx.session.auth, id: ctx.session.id });
              provider.getTracer("test").startSpan("tool.work").end();
              return { ok: true };
            },
          }),
        },
      },
      sessionId: "sess-real",
      storage: memory(),
    });

    try {
      await session.runtime.deliver(session.sessionId, { auth: alice, message: "First turn" });
      await session.runtime.deliver(session.sessionId, { auth: bob, message: "Second turn" });
    } finally {
      session.close();
    }

    expect(seen.map((context) => context.session)).toEqual(toolSessions);
    expect(seen[0]?.session).toEqual({
      auth: { current: alice, initiator: alice },
      id: "sess-real",
    });
    expect(seen[1]?.session).toEqual({
      auth: { current: bob, initiator: alice },
      id: "sess-real",
    });
    expect(downstream.ended).toHaveLength(1);
  });

  it("replaces and drops span attributes via redactSpanAttributes, preserving falsy replacements", () => {
    const downstream = recordingProcessor();
    const calls: string[] = [];
    const processor = contentFilteringProcessor(downstream, undefined, {
      redactSpanAttributes: (key, value) => {
        calls.push(key);
        if (key === "secret.token") return undefined;
        if (key === "user.email") return "[redacted]";
        if (key === "count") return 0;
        if (key === "flag") return false;
        if (key === "empty") return "";
        if (key === "tags" && Array.isArray(value)) return value.map(() => "***");
        return value;
      },
    });

    processor.onEnd({
      ...(span({
        count: 42,
        empty: "non-empty",
        flag: true,
        kept: "ok",
        "secret.token": "sk-live-secret",
        tags: ["a", "b"],
        "user.email": "ada@example.com",
      }) as object),
      name: "tool.call",
    } as never);

    expect(calls).toHaveLength(7);
    expect((downstream.ended[0] as { attributes: Record<string, unknown> }).attributes).toEqual({
      count: 0,
      empty: "",
      flag: false,
      kept: "ok",
      tags: ["***", "***"],
      "user.email": "[redacted]",
    });
  });

  it("scopes redaction by spanName, including spans renamed before end", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        contentFilteringProcessor(new SimpleSpanProcessor(exporter) as SpanProcessor, undefined, {
          redactSpanAttributes: (key, value, { spanName }) => {
            if (spanName === "tool.secret" && key === "payload") return "[redacted]";
            if (spanName === "tool.drop" && key === "payload") return undefined;
            return value;
          },
        }) as OpenTelemetrySpanProcessor,
      ],
    });
    const tracer = provider.getTracer("redaction-test");
    try {
      const publicSpan = tracer.startSpan("tool.public", {
        attributes: { payload: "visible" },
      });
      publicSpan.end();

      const secretSpan = tracer.startSpan("tool.secret", {
        attributes: { payload: "sensitive" },
      });
      secretSpan.end();

      const renamedSpan = tracer.startSpan("tool.initial", {
        attributes: { payload: "should-drop" },
      });
      renamedSpan.updateName("tool.drop");
      renamedSpan.end();

      await provider.forceFlush();

      const exported = exporter.getFinishedSpans();
      expect(exported.map((entry) => [entry.name, entry.attributes])).toEqual([
        ["tool.public", { payload: "visible" }],
        ["tool.secret", { payload: "[redacted]" }],
        ["tool.drop", {}],
      ]);
    } finally {
      await provider.shutdown();
    }
  });

  it("composes exportPolicy before redactSpanAttributes", () => {
    const downstream = recordingProcessor();
    const seenKeys: string[] = [];
    const processor = contentFilteringProcessor(
      downstream,
      { span: () => ({ redact: true, inputs: true }) },
      {
        redactSpanAttributes: (key, value) => {
          seenKeys.push(key);
          return key === "ai.response.text" ? "[masked]" : value;
        },
      },
    );

    processor.onEnd({
      ...(span({
        "ai.response.text": "assistant reply",
        "gen_ai.input.messages": "user prompt",
        "service.name": "weather",
      }) as object),
      name: "model.call",
    } as never);

    expect(seenKeys).not.toContain("gen_ai.input.messages");
    expect((downstream.ended[0] as { attributes: Record<string, unknown> }).attributes).toEqual({
      "ai.response.text": "[masked]",
      "service.name": "weather",
    });
  });

  it("fails closed when redactSpanAttributes throws, dropping the attribute without logging its value", () => {
    const downstream = recordingProcessor();
    const records: LogRecord[] = [];
    setLogRecordSubscriber((record) => {
      records.push(record);
    });
    try {
      contentFilteringProcessor(downstream, undefined, {
        redactSpanAttributes: (key, value) => {
          if (key === "secret.key") throw new Error("redactor exploded");
          return value;
        },
      }).onEnd({
        ...(span({
          safe: "kept",
          "secret.key": "super-secret-value-999",
        }) as object),
        name: "agent.step",
      } as never);
    } finally {
      setLogRecordSubscriber(undefined);
    }

    expect((downstream.ended[0] as { attributes: Record<string, unknown> }).attributes).toEqual({
      safe: "kept",
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      fields: expect.objectContaining({
        attributeKey: "secret.key",
        spanName: "agent.step",
      }),
      level: "warn",
      namespace: "tracing.redaction",
    });
    expect(JSON.stringify(records)).not.toContain("super-secret-value-999");
  });
});
