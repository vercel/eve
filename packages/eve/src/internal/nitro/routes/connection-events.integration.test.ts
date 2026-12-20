// @linux-only: connection event route logic
import { eventTracing } from "#testing/event-tracing.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleConnectionEventRequest } from "#internal/nitro/routes/connection-events.js";

const { verify, deliver, load, installedHost, installWorkflowHost } = vi.hoisted(() => ({
  verify: vi.fn(),
  deliver: vi.fn(),
  load: vi.fn(),
  installedHost: vi.fn(),
  installWorkflowHost: vi.fn(),
}));
vi.mock("#execution/hosts.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedDurableHost: () => installedHost(),
}));
vi.mock("#internal/nitro/routes/runtime-stack.js", () => ({
  installWorkflowHost,
}));
vi.mock("#execution/session/compiled-agent-cache.js", () => ({
  getCompiledRuntimeAgentBundle: load,
}));
vi.mock("#internal/nitro/routes/runtime-artifacts.js", () => ({
  resolveNitroCompiledArtifactsSource: () => ({ kind: "disk", appRoot: "/virtual/events" }),
}));
const artifacts = { kind: "disk", appRoot: "/virtual/events" };
const input = {
  artifactsConfig: { kind: "production" as const, sandboxScope: "fixture" },
  connectionName: "issues",
};
const envelope = {
  context: { eve: { version: 1, sessionId: "session-1", bindingId: "a".repeat(64) } },
  subscriptionId: "sub_1",
  deliveryId: "del_1",
};
function request() {
  return new Request("https://agent.example/eve/v1/hooks/issues", {
    method: "POST",
    body: "untouched-body",
  });
}
beforeEach(() => {
  installedHost.mockReturnValue({ subscriptions: { deliver } });
  verify.mockResolvedValue(envelope);
  deliver.mockResolvedValue(true);
  load.mockResolvedValue({
    compiledArtifactsSource: artifacts,
    resolvedAgent: {
      connections: [
        {
          connectionName: "issues",
          experimental_events: { backend: { verify } },
        },
      ],
    },
  });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("verifies the untouched request and acknowledges only once the watch's own run has taken the event", async () => {
  vi.stubEnv("EVE_PUBLIC_ROUTE_PREFIX", "/eve/support");
  let accepted!: () => void;
  let accepting!: () => void;
  const started = new Promise<void>((resolve) => {
    accepting = resolve;
  });
  deliver.mockImplementation(() => {
    accepting();
    return new Promise<boolean>((resolve) => {
      accepted = () => resolve(true);
    });
  });
  const req = request();
  let settled = false;
  const response = handleConnectionEventRequest(input, req).then((result) => {
    settled = true;
    return result;
  });
  await started;
  expect(settled).toBe(false);
  expect(verify).toHaveBeenCalledWith(req, { path: "/eve/support/v1/hooks/issues" });
  expect(deliver).toHaveBeenCalledExactlyOnceWith(
    "a".repeat(64),
    { kind: "connection", name: "issues" },
    { id: "del_1", data: envelope, requestTraceContext: undefined },
    artifacts,
  );
  accepted();
  expect((await response).status).toBe(202);
});

it.each([
  [{ code: "invalid_delivery" }, 401],
  [{ code: "verification_unavailable" }, 503],
  [{ code: "configuration_error" }, 503],
])("does not enqueue unverified deliveries: %j", async (error, status) => {
  verify.mockRejectedValue(error);
  expect((await handleConnectionEventRequest(input, request())).status).toBe(status);
  expect(deliver).not.toHaveBeenCalled();
});

it("rejects a delivery whose context does not name a session and binding", async () => {
  for (const eve of [
    undefined,
    { version: 2, sessionId: "session-1", bindingId: "a".repeat(64) },
    { version: 1, sessionId: "", bindingId: "a".repeat(64) },
    { version: 1, sessionId: "a:b", bindingId: "a".repeat(64) },
    { version: 1, sessionId: "session-1", bindingId: "not-a-binding" },
  ]) {
    verify.mockResolvedValueOnce({ ...envelope, context: { eve } });
    expect((await handleConnectionEventRequest(input, request())).status).toBe(400);
  }
  expect(deliver).not.toHaveBeenCalled();
});

it("tells Connect an ended watch is gone and leaves failed deliveries retryable", async () => {
  deliver.mockResolvedValueOnce(false);
  expect((await handleConnectionEventRequest(input, request())).status).toBe(410);
  deliver.mockRejectedValueOnce(new Error("temporarily unavailable"));
  const failed = await handleConnectionEventRequest(input, request());
  expect(failed.status).toBe(503);
  expect(failed.headers.get("Retry-After")).toBe("5");
});

it("does not expose a receiver when the connection has not opted in", async () => {
  load.mockResolvedValue({ resolvedAgent: { connections: [] } });
  expect((await handleConnectionEventRequest(input, request())).status).toBe(404);
  expect(verify).not.toHaveBeenCalled();
});

it("traces verified acceptance and propagates a serializable request parent to the watch's run", async () => {
  const tracing = eventTracing();
  tracing.enable();
  try {
    const req = request();
    req.headers.set("traceparent", `00-${"1".repeat(32)}-${"2".repeat(16)}-01`);
    expect((await handleConnectionEventRequest(input, req)).status).toBe(202);
    const spans = tracing.exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe("agent.connection.event.request");
    expect(span.parentSpanContext?.spanId).toBe("2".repeat(16));
    expect(span.attributes).toMatchObject({
      "http.response.status_code": 202,
      "agent.connection.name": "issues",
      "agent.run.id": "session-1",
      "connect.delivery.id": "del_1",
    });
    expect(JSON.parse(JSON.stringify(deliver.mock.calls[0]![2])).requestTraceContext).toEqual({
      traceId: span.spanContext().traceId,
      spanId: span.spanContext().spanId,
      traceFlags: 1,
    });
    expect(JSON.stringify(span.attributes)).not.toContain("untouched-body");
  } finally {
    await tracing.close();
  }
});

it("keeps unverified identifiers and error content out of request spans while preserving retry responses", async () => {
  const tracing = eventTracing();
  tracing.enable();
  const logging = vi.spyOn(console, "error").mockImplementation(() => {});
  verify.mockRejectedValue(
    Object.assign(new Error("secret-provider-response"), { code: "ETIMEDOUT" }),
  );
  try {
    const response = await handleConnectionEventRequest(input, request());
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.text()).toBe("");
    const span = tracing.exporter.getFinishedSpans()[0]!;
    expect(span.status.code).toBe(2);
    expect(JSON.stringify(logging.mock.calls)).toContain("ETIMEDOUT");
    expect(JSON.stringify(logging.mock.calls)).toContain("verify");
    expect(span.attributes["agent.connection.name"]).toBeUndefined();
    expect(span.attributes["agent.run.id"]).toBeUndefined();
    expect(
      JSON.stringify([span.attributes, span.events, span.status, logging.mock.calls]),
    ).not.toContain("secret-provider-response");
  } finally {
    logging.mockRestore();
    await tracing.close();
  }
});

it("installs the workflow host on a cold production server before delivering a connection event", async () => {
  let installed = false;
  installedHost.mockImplementation(() => (installed ? { subscriptions: { deliver } } : undefined));
  installWorkflowHost.mockImplementation(() => {
    installed = true;
  });

  const response = await handleConnectionEventRequest(input, request());

  expect(response.status).toBe(202);
  expect(installWorkflowHost).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledOnce();
});
