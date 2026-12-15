import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowWorldError } from "#compiled/@workflow/errors/index.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
  invocationOwnerKey,
} from "#execution/invocation/metadata.js";
import { SESSION_AGENT_ATTRIBUTE, bindRequestToAgent } from "#execution/request-agent.js";
import { readOwnedInvocationRun, readWorldRun } from "./owned-run.js";

const REQUEST = () => new Request("https://example.test/");

function boundRequest(agent: string): Request {
  const request = REQUEST();
  bindRequestToAgent(request, agent);
  return request;
}

function ownedRun(auth: null, agent: string | undefined) {
  return {
    attributes: {
      [INVOCATION_OWNER_ATTRIBUTE]: invocationOwnerKey(auth),
      [INVOCATION_TOKEN_ATTRIBUTE]: "invocation:token",
      ...(agent !== undefined && { [SESSION_AGENT_ATTRIBUTE]: agent }),
    },
    runId: "wrun_owned",
  };
}

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  getWorld: async () => ({ runs: { get: mocks.get } }),
}));

beforeEach(() => {
  mocks.get.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("readOwnedInvocationRun", () => {
  it("treats an invocation id the world rejects as malformed as not found", async () => {
    mocks.get.mockRejectedValueOnce(
      new WorkflowWorldError("GET /v2/runs/timing-test-0000 -> HTTP 400: Bad Request", {
        status: 400,
        code: "validation-error",
      }),
    );

    await expect(
      readOwnedInvocationRun("timing-test-0000", null, REQUEST()),
    ).resolves.toBeUndefined();
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it("treats an unsafe entity id error from the local world as not found", async () => {
    const error = new Error('Invalid runId "../escape"');
    error.name = "UnsafeEntityIdError";
    mocks.get.mockRejectedValueOnce(error);

    await expect(readOwnedInvocationRun("../escape", null, REQUEST())).resolves.toBeUndefined();
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["HTTP 408", new WorkflowWorldError("HTTP 408: Request Timeout", { status: 408 })],
    ["HTTP 429", new WorkflowWorldError("HTTP 429: Too Many Requests", { status: 429 })],
    ["HTTP 500", new WorkflowWorldError("HTTP 500: Internal Server Error", { status: 500 })],
    ["HTTP 502", new WorkflowWorldError("HTTP 502: Bad Gateway", { status: 502 })],
    ["HTTP 503", new WorkflowWorldError("HTTP 503: Service Unavailable", { status: 503 })],
    ["HTTP 504", new WorkflowWorldError("HTTP 504: Gateway Timeout", { status: 504 })],
    ["fetch TypeError", new TypeError("fetch failed")],
    ["TimeoutError", Object.assign(new Error("timed out"), { name: "TimeoutError" })],
    [
      "ECONNRESET cause",
      new Error("socket error", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      }),
    ],
    [
      "UND_ERR_CONNECT_TIMEOUT cause",
      new Error("connect timeout", {
        cause: Object.assign(new Error("timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
      }),
    ],
  ])("retries transient %s errors and returns the run once it recovers", async (_label, error) => {
    vi.useFakeTimers();
    const run = ownedRun(null, "agent-a");
    mocks.get.mockRejectedValueOnce(error).mockResolvedValueOnce(run);

    const pending = readOwnedInvocationRun("wrun_owned", null, REQUEST());
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toMatchObject({ runId: "wrun_owned" });
    expect(mocks.get).toHaveBeenCalledTimes(2);
  });

  it("rethrows transient world errors after exhausting bounded retries", async () => {
    vi.useFakeTimers();
    const error = new WorkflowWorldError(
      "GET /v2/runs/wrun_123 -> HTTP 500: Internal Server Error",
      {
        status: 500,
      },
    );
    mocks.get.mockRejectedValue(error);

    const pending = readOwnedInvocationRun("wrun_123", null, REQUEST()).catch(
      (cause: unknown) => cause,
    );
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toBe(error);
    expect(mocks.get).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["HTTP 401", new WorkflowWorldError("HTTP 401: Unauthorized", { status: 401 })],
    ["HTTP 403", new WorkflowWorldError("HTTP 403: Forbidden", { status: 403 })],
    ["unknown error", new Error("backend down")],
  ])("rethrows non-transient %s errors without retrying", async (_label, error) => {
    mocks.get.mockRejectedValueOnce(error);

    await expect(readOwnedInvocationRun("wrun_123", null, REQUEST())).rejects.toBe(error);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it("stops retrying immediately when the request signal aborts during backoff", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const error = new WorkflowWorldError("HTTP 503: Service Unavailable", { status: 503 });
    mocks.get.mockRejectedValue(error);

    const pending = readWorldRun(
      "wrun_123",
      { resolveData: "none" },
      { signal: controller.signal },
    ).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(new Error("client disconnected"));

    await expect(pending).resolves.toEqual(new Error("client disconnected"));
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  describe("agent isolation", () => {
    it("returns a run to the same owner on the agent that started it", async () => {
      mocks.get.mockResolvedValueOnce(ownedRun(null, "agent-a"));

      await expect(
        readOwnedInvocationRun("wrun_owned", null, boundRequest("agent-a")),
      ).resolves.toMatchObject({ runId: "wrun_owned" });
    });

    it("hides a run from the same owner when the request is bound to another agent", async () => {
      mocks.get.mockResolvedValueOnce(ownedRun(null, "agent-a"));

      await expect(
        readOwnedInvocationRun("wrun_owned", null, boundRequest("agent-b")),
      ).resolves.toBeUndefined();
    });

    it("hides a run that records no agent from a request bound to an agent", async () => {
      mocks.get.mockResolvedValueOnce(ownedRun(null, undefined));

      await expect(
        readOwnedInvocationRun("wrun_owned", null, boundRequest("agent-a")),
      ).resolves.toBeUndefined();
    });

    it("returns the run to an unbound request", async () => {
      mocks.get.mockResolvedValueOnce(ownedRun(null, "agent-a"));

      await expect(readOwnedInvocationRun("wrun_owned", null, REQUEST())).resolves.toMatchObject({
        runId: "wrun_owned",
      });
    });
  });
});
