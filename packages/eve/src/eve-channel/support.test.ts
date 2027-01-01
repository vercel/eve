import { describe, expect, it } from "vitest";

import { findRemoteAgentBinding, resolveOnMessage } from "#eve-channel/support.js";

const COORDINATES = {
  callId: "call_1",
  childSessionId: "child_1",
  childStreamPath: "/eve/v1/session/parent_1/subagent/call_1/child_1/stream",
};

function parentWith(binding: Record<string, unknown> | undefined) {
  return {
    getChildBinding: async (childSessionId: string) =>
      childSessionId === COORDINATES.childSessionId && binding !== undefined
        ? {
            callId: COORDINATES.callId,
            name: "research",
            streamPath: COORDINATES.childStreamPath,
            url: "https://research.example.com",
            ...binding,
          }
        : undefined,
  };
}

describe("findRemoteAgentBinding", () => {
  it("finds the child the parent recorded for the proxy route", async () => {
    await expect(
      findRemoteAgentBinding({ ...COORDINATES, parent: parentWith({ resolverId: "node_1" }) }),
    ).resolves.toEqual({
      name: "research",
      resolverId: "node_1",
      url: "https://research.example.com",
    });
  });

  it("carries the binding a dynamic remote agent's credentials are built from", async () => {
    await expect(
      findRemoteAgentBinding({
        ...COORDINATES,
        parent: parentWith({ dynamicBinding: { position: 3 }, resolverId: "node_1" }),
      }),
    ).resolves.toEqual({
      dynamicBinding: { position: 3 },
      name: "research",
      resolverId: "node_1",
      url: "https://research.example.com",
    });
  });

  it("names the earlier protocol of a child whose stream the parent can't follow", async () => {
    await expect(
      findRemoteAgentBinding({ ...COORDINATES, parent: parentWith({ earlierProtocol: 1 }) }),
    ).resolves.toEqual({
      earlierProtocol: 1,
      name: "research",
      url: "https://research.example.com",
    });
  });

  it("finds nothing for another call's route", async () => {
    await expect(
      findRemoteAgentBinding({ ...COORDINATES, callId: "call_2", parent: parentWith({}) }),
    ).resolves.toBeUndefined();
  });
});

describe("resolveOnMessage", () => {
  it("propagates a replacement message returned by onMessage", async () => {
    const result = await resolveOnMessage({
      auth: null,
      config: {
        auth: () => null,
        onMessage: (ctx, message) => ({
          auth: ctx.eve.caller,
          message:
            typeof message === "string" ? message.replace(/ssn=\d+/gu, "ssn=[REDACTED]") : message,
        }),
      },
      message: "Applicant ssn=123456789",
      request: new Request("http://localhost/eve/v1/session", { method: "POST" }),
    });
    expect(result).toMatchObject({
      auth: null,
      message: "Applicant ssn=[REDACTED]",
    });
  });
});
