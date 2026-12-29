import { describe, expect, it, vi } from "vitest";
import { WorkflowWorldError } from "@workflow/errors";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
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
  });

  it("treats an unsafe entity id error from the local world as not found", async () => {
    const error = new Error('Invalid runId "../escape"');
    error.name = "UnsafeEntityIdError";
    mocks.get.mockRejectedValueOnce(error);

    await expect(readOwnedInvocationRun("../escape", null, REQUEST())).resolves.toBeUndefined();
  });

  it("rethrows non-400 world errors", async () => {
    const error = new WorkflowWorldError(
      "GET /v2/runs/wrun_123 -> HTTP 500: Internal Server Error",
      {
        status: 500,
      },
    );
    mocks.get.mockRejectedValueOnce(error);

    await expect(readOwnedInvocationRun("wrun_123", null, REQUEST())).rejects.toBe(error);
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

    it("requires invocation ownership even for mapped legacy sessions", async () => {
      const run = ownedRun(null, undefined);
      const attributes = { ...run.attributes, [EVE_VERSION_ATTRIBUTE]: "1.27.1" };
      const read = () => readOwnedInvocationRun(run.runId, null, boundRequest("route:/sales"));
      mocks.get.mockResolvedValueOnce({ ...run, attributes });
      await expect(read()).resolves.toBeUndefined();
      vi.stubEnv("EVE_LEGACY_SESSION_OWNERS", JSON.stringify({ [run.runId]: "route:/sales" }));
      try {
        mocks.get.mockResolvedValueOnce({ ...run, attributes });
        await expect(read()).resolves.toMatchObject({ runId: run.runId });
        mocks.get.mockResolvedValueOnce({
          ...run,
          attributes: { ...attributes, [INVOCATION_OWNER_ATTRIBUTE]: "other" },
        });
        await expect(read()).resolves.toBeUndefined();
        mocks.get.mockResolvedValueOnce(run);
        await expect(read()).resolves.toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("returns the run to an unbound request", async () => {
      mocks.get.mockResolvedValueOnce(ownedRun(null, "agent-a"));

      await expect(readOwnedInvocationRun("wrun_owned", null, REQUEST())).resolves.toMatchObject({
        runId: "wrun_owned",
      });
    });
  });
});
