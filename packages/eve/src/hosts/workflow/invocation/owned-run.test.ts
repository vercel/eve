import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkflowWorldError } from "#compiled/@workflow/errors/index.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
  invocationOwnerKey,
} from "#execution/invocation/metadata.js";
import { SESSION_AGENT_ATTRIBUTE, bindRequestToAgent } from "#execution/request-agent.js";
import { readOwnedInvocationRun } from "./owned-run.js";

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
    ["HTTP 503", new WorkflowWorldError("HTTP 503: Service Unavailable", { status: 503 })],
    [
      "TRANSPORT world error",
      new WorkflowWorldError("GET /v2/runs/wrun_owned failed", { code: "TRANSPORT" }),
    ],
    ["fetch TypeError", new TypeError("fetch failed")],
    [
      "ECONNRESET cause",
      new Error("socket error", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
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

  it("does not retry when the first attempt already spent the retry elapsed budget", async () => {
    vi.useFakeTimers();
    const error = new WorkflowWorldError("HTTP 503: Service Unavailable", { status: 503 });
    mocks.get.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(error), 2_000);
        }),
    );

    const pending = readOwnedInvocationRun("wrun_123", null, REQUEST()).catch(
      (cause: unknown) => cause,
    );
    await vi.runAllTimersAsync();

    await expect(pending).resolves.toBe(error);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["HTTP 403", new WorkflowWorldError("HTTP 403: Forbidden", { status: 403 })],
    [
      "HTTP 429",
      new WorkflowWorldError("HTTP 429: Too Many Requests", { status: 429, code: "TRANSPORT" }),
    ],
    [
      "TIMEOUT world error",
      new WorkflowWorldError("GET /v2/runs/wrun_123 timed out after 60000ms", {
        code: "TIMEOUT",
        cause: new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      }),
    ],
    ["deterministic TypeError", new TypeError("Invalid URL")],
    ["unknown error", new Error("backend down")],
  ])("rethrows non-transient %s errors without retrying", async (_label, error) => {
    mocks.get.mockRejectedValueOnce(error);

    await expect(readOwnedInvocationRun("wrun_123", null, REQUEST())).rejects.toBe(error);
    expect(mocks.get).toHaveBeenCalledTimes(1);
  });

  it("rejects immediately without reading when the request signal is already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("already aborted");
    controller.abort(reason);

    await expect(
      readOwnedInvocationRun(
        "wrun_123",
        null,
        new Request("https://example.test/", { signal: controller.signal }),
      ),
    ).rejects.toBe(reason);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("stops retrying immediately when the request signal aborts during backoff", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const error = new WorkflowWorldError("HTTP 503: Service Unavailable", { status: 503 });
    mocks.get.mockRejectedValue(error);

    const pending = readOwnedInvocationRun(
      "wrun_123",
      null,
      new Request("https://example.test/", { signal: controller.signal }),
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
