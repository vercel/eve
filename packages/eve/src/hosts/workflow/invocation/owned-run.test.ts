import { describe, expect, it, vi } from "vitest";
import { WorkflowWorldError } from "@workflow/errors";
import { EVE_TYPE_ATTRIBUTE, EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
  invocationOwnerKey,
} from "#execution/invocation/metadata.js";
import { SESSION_AGENT_ATTRIBUTE, bindRequestToAgent } from "#execution/request-agent.js";
import { withSessionLineStream } from "#testing/session-line-stream.js";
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

    it("returns the run to an unbound request", async () => {
      mocks.get.mockResolvedValueOnce(ownedRun(null, "agent-a"));

      await expect(readOwnedInvocationRun("wrun_owned", null, REQUEST())).resolves.toMatchObject({
        runId: "wrun_owned",
      });
    });

    it("admits a hosted build request to its own pre-1.28 unstamped run while rejecting other agents, overrides, and 1.28+ runs", async () => {
      const alphaReq = REQUEST();
      bindRequestToAgent(alphaReq, "route:/eve/alpha", ["alpha"]);
      const betaReq = REQUEST();
      bindRequestToAgent(betaReq, "route:/eve/beta", ["beta"]);
      const legacyRun = {
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: "1.27.0",
          [INVOCATION_OWNER_ATTRIBUTE]: invocationOwnerKey(null),
          [INVOCATION_TOKEN_ATTRIBUTE]: "invocation:token",
        },
        runId: "wrun_pre128_owned",
      };

      await withSessionLineStream(
        "wrun_pre128_owned",
        [
          {
            data: { runtime: { agentId: "alpha", agentName: "alpha", eveVersion: "1.27.0" } },
            type: "session.started",
          },
        ],
        async () => {
          mocks.get.mockResolvedValue(legacyRun);
          await expect(
            readOwnedInvocationRun("wrun_pre128_owned", null, alphaReq),
          ).resolves.toMatchObject({ runId: "wrun_pre128_owned" });
          await expect(
            readOwnedInvocationRun("wrun_pre128_owned", null, betaReq),
          ).resolves.toBeUndefined();
          await expect(
            readOwnedInvocationRun("wrun_pre128_owned", null, boundRequest("ref:served")),
          ).resolves.toBeUndefined();

          mocks.get.mockResolvedValueOnce({
            ...legacyRun,
            attributes: { ...legacyRun.attributes, [EVE_VERSION_ATTRIBUTE]: "1.28.0" },
            runId: "wrun_post128_owned",
          });
          await expect(
            readOwnedInvocationRun("wrun_post128_owned", null, alphaReq),
          ).resolves.toBeUndefined();
        },
      );
    });
  });
});
