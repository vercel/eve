import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROOT_CONTEXT, SpanStatusCode, context, trace, type Span } from "@opentelemetry/api";
import { withErrorContent } from "@vercel/agent-runs/otel";

import "#hosts/register-eve-host.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { CoreHostKey, resolveCoreHost } from "#context/core-host.js";
import { recordErrorOnSpan } from "#instrumentation/tracing/eve/logging-telemetry-sink.js";
import {
  createErrorId,
  createLogger,
  formatError,
  logError,
  renderLogFields,
  setLogRecordSubscriber,
  type LogRecord,
} from "#context/logging.js";

describe("createErrorId", () => {
  it("returns a unique opaque string each call", () => {
    const a = createErrorId();
    const b = createErrorId();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(0);
  });
});

describe("span error content policy", () => {
  afterEach(() => vi.restoreAllMocks());

  function mockSpan() {
    return {
      setAttributes: vi.fn(),
      addLink: vi.fn(),
      addLinks: vi.fn(),
      updateName: vi.fn(),
      isRecording: vi.fn(() => true),
      addEvent: vi.fn(),
      end: vi.fn(),
      recordException: vi.fn(),
      setAttribute: vi.fn(),
      setStatus: vi.fn(),
      spanContext: vi.fn<Span["spanContext"]>(),
    };
  }

  it.each([undefined, true, false])("records error content with policy %s", (allowed) => {
    const span = mockSpan();
    vi.spyOn(trace, "getActiveSpan").mockReturnValue(span);
    vi.spyOn(context, "active").mockReturnValue(
      allowed === undefined ? ROOT_CONTEXT : withErrorContent(ROOT_CONTEXT, allowed),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("error content");
    recordErrorOnSpan(span, error);
    createLogger("test").error("failed", { error });
    logError(createLogger("test"), "failed", error);

    expect(span.setStatus).toHaveBeenCalledTimes(3);
    if (allowed === false) {
      expect(span.recordException).not.toHaveBeenCalled();
      expect(span.setStatus.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ code: SpanStatusCode.ERROR }]),
      );
    } else {
      expect(span.recordException).toHaveBeenCalledTimes(3);
      expect(span.setStatus).toHaveBeenCalledWith({
        code: SpanStatusCode.ERROR,
        message: "error content",
      });
    }
  });

  it("redacts console and subscriber error text and detail when output recording is disabled", () => {
    vi.spyOn(context, "active").mockReturnValue(withErrorContent(ROOT_CONTEXT, false));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cause = Object.assign(new Error("SENSITIVE_CAUSE"), {
      responseBody: "SENSITIVE_BODY",
    });
    const error = new TypeError("SENSITIVE_EXAMPLE_TEXT", { cause });

    const errorId = logError(createLogger("test"), "tool execution failed", error, {
      toolName: "secret_tool",
    });
    createLogger("test").error("raw error failed", { error });

    expect(consoleErrorSpy).toHaveBeenCalledTimes(2);
    for (const [, payload] of consoleErrorSpy.mock.calls) {
      const rendered = JSON.stringify(payload);
      expect(rendered).not.toContain("SENSITIVE_EXAMPLE_TEXT");
      expect(rendered).not.toContain("SENSITIVE_CAUSE");
      expect(rendered).not.toContain("SENSITIVE_BODY");
      expect(payload).toMatchObject({
        error: {
          errorId: expect.any(String),
          message: "[redacted]",
          name: "TypeError",
        },
      });
      expect((payload as { error: Record<string, unknown> }).error.detail).toBeUndefined();
    }
    expect(
      (consoleErrorSpy.mock.calls[0]?.[1] as { error: { errorId: string } }).error.errorId,
    ).toBe(errorId);

    const records: LogRecord[] = [];
    setLogRecordSubscriber((record) => records.push(record));
    try {
      logError(createLogger("test"), "subscriber failed", error);
      expect(records).toHaveLength(1);
      expect(JSON.stringify(records[0])).not.toContain("SENSITIVE_EXAMPLE_TEXT");
      expect(records[0]?.fields).toMatchObject({
        error: { message: "[redacted]", name: "TypeError" },
      });
    } finally {
      setLogRecordSubscriber(undefined);
    }
  });

  it.each([undefined, false])("does not mark a log-only event as a failure (%s)", (allowed) => {
    const span = mockSpan();
    vi.spyOn(trace, "getActiveSpan").mockReturnValue(span);
    vi.spyOn(context, "active").mockReturnValue(
      allowed === undefined ? ROOT_CONTEXT : withErrorContent(ROOT_CONTEXT, allowed),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    createLogger("test").error("log content", { reason: "detail" });
    expect(span.setStatus).not.toHaveBeenCalled();
    expect(span.recordException).not.toHaveBeenCalled();
    expect(span.addEvent).toHaveBeenCalledTimes(allowed === false ? 0 : 1);
  });
});

describe("formatError", () => {
  it("pins name and message fields and reuses the provided errorId", () => {
    const error = new TypeError("bad input");
    const out = formatError(error, "fixed-id");

    expect(out).toMatchObject({
      errorId: "fixed-id",
      name: "TypeError",
      message: expect.stringContaining("bad input"),
    });
    expect(typeof out.detail).toBe("string");
  });

  it("walks cause chain so upstream responseBody surfaces in detail", () => {
    const inner = Object.assign(new Error("upstream 400"), {
      responseBody: '{"message":"invalid input"}',
      statusCode: 400,
    });
    const outer = new Error("gateway wrap", { cause: inner });

    const out = formatError(outer);

    expect(out.detail).toContain("gateway wrap");
    expect(out.detail).toContain("upstream 400");
    expect(out.detail).toContain("responseBody");
    expect(out.detail).toContain("invalid input");
  });

  it("renders circular, aggregate, and oversized details within the byte budget", () => {
    const loop: Record<string, unknown> = { label: "loop" };
    loop.self = loop;
    loop.payload = "é".repeat(20_000);
    const error = new AggregateError([new Error("first child")], "batch failed", { cause: loop });

    const detail = String(formatError(error).detail);

    expect(detail).toContain("batch failed");
    expect(detail).toContain("first child");
    expect(detail).toContain("[Circular]");
    expect(detail.endsWith("<…truncated>")).toBe(true);
    expect(Buffer.byteLength(detail.slice(0, -"<…truncated>".length))).toBeLessThanOrEqual(
      16 * 1024,
    );
  });

  it("does not include name when the throwable is not an Error", () => {
    const out = formatError("raw string");
    expect(out.name).toBeUndefined();
    expect(out.message).toBe("raw string");
  });

  it("extracts name and message off plain-object throwables (post structured-clone)", () => {
    const out = formatError({
      name: "EveAttachmentError",
      message: "image exceeds 5 megabytes",
      kind: "resolver-threw",
    });
    expect(out.name).toBe("EveAttachmentError");
    expect(out.message).toBe("image exceeds 5 megabytes");
  });
});

describe("createLogger", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefixes every line with the namespace", () => {
    const logger = createLogger("slack.route");
    logger.info("hello");
    expect(logSpy).toHaveBeenCalledWith("[eve:slack.route] hello");
  });

  it("routes warn to console.warn and error to console.error", () => {
    const logger = createLogger("harness");
    logger.warn("a warning");
    logger.error("an error");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("delivers structured records to the registered subscriber instead of the console", () => {
    const records: LogRecord[] = [];
    setLogRecordSubscriber((record) => records.push(record));
    try {
      const logger = createLogger("harness.tool-loop");
      const cause = Object.assign(new Error("upstream"), { statusCode: 429 });
      logger.error("tool execution failed", { toolName: "always_fail", error: cause });

      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: "error",
        namespace: "harness.tool-loop",
        message: "tool execution failed",
        fields: {
          toolName: "always_fail",
          error: { message: expect.stringContaining("upstream") as string },
        },
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      setLogRecordSubscriber(undefined);
    }

    const logger = createLogger("harness.tool-loop");
    logger.error("after unsubscribe");
    expect(errorSpy).toHaveBeenCalledWith("[eve:harness.tool-loop] after unsubscribe");
  });

  it("falls back to the console when the subscriber throws", () => {
    setLogRecordSubscriber(() => {
      throw new Error("subscriber broke");
    });
    try {
      createLogger("cli").error("still visible");
      expect(errorSpy).toHaveBeenCalledWith("[eve:cli] still visible");
    } finally {
      setLogRecordSubscriber(undefined);
    }
  });

  it("renders Error fields through formatError so cause chain flows through", () => {
    const logger = createLogger("slack.route");
    const cause = Object.assign(new Error("upstream"), { statusCode: 429 });
    const error = new TypeError("wrap", { cause });

    logger.error("delivery failed", { error });

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const call = errorSpy.mock.calls[0];
    expect(call).toBeDefined();
    const [line, payload] = call!;
    expect(line).toBe("[eve:slack.route] delivery failed");
    expect(payload).toMatchObject({
      error: {
        message: expect.stringContaining("wrap"),
        name: "TypeError",
        errorId: expect.any(String),
        detail: expect.stringContaining("upstream"),
      },
    });
  });

  it("omits the payload argument when no fields are provided", () => {
    const logger = createLogger("ns");
    logger.info("plain line");
    expect(logSpy).toHaveBeenCalledWith("[eve:ns] plain line");
  });

  it("drops undefined field values so optional context does not bloat logs", () => {
    const logger = createLogger("ns");
    logger.warn("partial", { reason: "network", attempt: undefined });
    const call = warnSpy.mock.calls[0];
    expect(call).toBeDefined();
    const [, payload] = call!;
    expect(payload).toEqual({ reason: "network" });
  });
});

describe("level filtering", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("suppresses below-threshold levels when EVE_LOG_LEVEL is set", () => {
    vi.stubEnv("EVE_LOG_LEVEL", "warn");
    const logger = createLogger("ns");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("is read per call so the threshold can change at runtime", () => {
    vi.stubEnv("EVE_LOG_LEVEL", "error");
    const logger = createLogger("ns");
    logger.warn("first");
    expect(warnSpy).not.toHaveBeenCalled();
    vi.stubEnv("EVE_LOG_LEVEL", "debug");
    logger.warn("second");
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("defaults to info (debug opt-in) when EVE_LOG_LEVEL is unset", () => {
    vi.stubEnv("EVE_LOG_LEVEL", "");
    const logger = createLogger("ns");
    logger.debug("d");
    logger.info("i");
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith("[eve:ns] i");
  });

  it("keeps the info default regardless of NODE_ENV", () => {
    vi.stubEnv("EVE_LOG_LEVEL", "");
    vi.stubEnv("NODE_ENV", "production");
    const logger = createLogger("ns");
    logger.debug("d");
    logger.info("i");
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith("[eve:ns] i");
  });
});

describe("logError", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("normalizes a non-Error throwable through formatError and returns its id", () => {
    const logger = createLogger("ns");
    const id = logError(logger, "boom", { name: "WeirdError", message: "post-clone" });

    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);
    const call = errorSpy.mock.calls[0];
    expect(call).toBeDefined();
    const [line, payload] = call!;
    expect(line).toBe("[eve:ns] boom");
    expect(payload).toMatchObject({
      error: { name: "WeirdError", message: "post-clone", errorId: id },
    });
  });

  it("captures the full detail/stack of an Error throwable", () => {
    const logger = createLogger("ns");
    const cause = Object.assign(new Error("upstream"), { statusCode: 503 });
    logError(logger, "tool failed", new Error("wrap", { cause }), { toolName: "search" });

    const call = errorSpy.mock.calls[0];
    expect(call).toBeDefined();
    const [, payload] = call!;
    expect(payload).toMatchObject({
      toolName: "search",
      error: {
        message: expect.stringContaining("wrap"),
        detail: expect.stringContaining("upstream"),
      },
    });
  });

  it("caps array entries when inspecting large error payloads", () => {
    const logger = createLogger("ns");
    const err = Object.assign(new Error("boom"), {
      items: Array.from({ length: 150 }, (_, index) => index),
    });
    logError(logger, "model failed", err);

    const detail = (errorSpy.mock.calls[0]?.[1] as { error?: { detail?: string } })?.error?.detail;
    expect(detail).toContain("... 50 more");
    expect(detail).not.toContain("149");
  });

  it("renders enumerable getters as [Getter] without invoking them", () => {
    const logger = createLogger("ns");
    const err = new Error("original failure");
    Object.defineProperty(err, "detail", {
      enumerable: true,
      get() {
        throw new Error("getter failed");
      },
    });

    expect(() => logError(logger, "model failed", err)).not.toThrow();
    const detail = (errorSpy.mock.calls[0]?.[1] as { error?: { detail?: string } })?.error?.detail;
    expect(detail).toContain("original failure");
    expect(detail).toContain("detail: [Getter]");
    expect(detail).not.toContain("getter failed");
  });

  it("redacts error message, detail, and arbitrary error codes when redactErrors is enabled", () => {
    const err = Object.assign(new Error("secret-provider-response"), { code: "sk_live_secret" });
    const rendered = renderLogFields({ error: formatError(err) }, { redactErrors: true });
    expect(rendered.error).toEqual({
      errorId: expect.any(String),
      message: "[redacted]",
    });
    expect(JSON.stringify(rendered)).not.toContain("secret-provider-response");
    expect(JSON.stringify(rendered)).not.toContain("sk_live_secret");
  });

  it("redacts logged errors when CoreHostKey on the active ALS context enables redactsErrorContent", () => {
    const records: LogRecord[] = [];
    setLogRecordSubscriber((record) => records.push(record));
    const ctx = new ContextContainer();
    ctx.set(
      CoreHostKey,
      resolveCoreHost({
        telemetry: {
          recordErrorOnActiveSpan: () => {},
          redactsErrorContent: () => true,
        },
      }),
    );
    try {
      contextStorage.run(ctx, () => {
        createLogger("ns").error("request failed", {
          error: new Error("secret-als-error-body"),
        });
      });
    } finally {
      setLogRecordSubscriber(undefined);
    }

    expect(records).toHaveLength(1);
    expect(records[0]?.fields?.error).toEqual({
      errorId: expect.any(String),
      message: "[redacted]",
    });
    expect(JSON.stringify(records[0])).not.toContain("secret-als-error-body");
  });
});
