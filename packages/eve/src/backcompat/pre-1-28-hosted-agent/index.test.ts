import { describe, expect, it } from "vitest";

import {
  EVE_ROOT_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { registerSessionLineStore } from "#execution/hosts.js";
import { SESSION_AGENT_ATTRIBUTE } from "#execution/request-agent.js";
import { withSessionLineStream } from "#testing/session-line-stream.js";
import { canReachLegacyHostedRun } from "./index.js";

describe("canReachLegacyHostedRun", () => {
  const pre128Session = {
    attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.27.0" },
  };

  it.each([
    ["0.95.0", true],
    ["1.27.0-canary.1", true],
    ["1.27.9", true],
    ["1.28.0", false],
    ["1.28.0-canary.1", false],
    ["2.0.0", false],
    ["unknown", false],
    [undefined, false],
  ])("applies the 1.28.0 version cutoff to %s", async (version, expected) => {
    const sessionId = `wrun_ver_${String(version)}`;
    await withSessionLineStream(
      sessionId,
      [
        {
          data: { runtime: { agentId: "alpha", agentName: "alpha", eveVersion: "1.27.0" } },
          type: "session.started",
        },
      ],
      async () => {
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["alpha"],
            run: {
              attributes: {
                [EVE_TYPE_ATTRIBUTE]: "session",
                ...(version !== undefined && { [EVE_VERSION_ATTRIBUTE]: version }),
              },
            },
            sessionId,
          }),
        ).resolves.toBe(expected);
      },
    );
  });

  it.each([
    [
      "already stamped with an agent",
      {
        attributes: {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: "1.27.0",
          [SESSION_AGENT_ATTRIBUTE]: "route:/eve/alpha",
        },
      },
    ],
    [
      "non-session workflow",
      { attributes: { [EVE_TYPE_ATTRIBUTE]: "timeout", [EVE_VERSION_ATTRIBUTE]: "1.27.0" } },
    ],
    [
      "expired pre-1.28 run",
      {
        attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.27.0" },
        expiredAt: new Date(Date.now() - 1_000),
      },
    ],
    [
      "subagent missing root session attribute",
      { attributes: { [EVE_TYPE_ATTRIBUTE]: "subagent", [EVE_VERSION_ATTRIBUTE]: "1.27.0" } },
    ],
  ])("rejects %s", async (_label, run) => {
    await expect(
      canReachLegacyHostedRun({
        legacyAgentNames: ["alpha"],
        run,
        sessionId: "wrun_ineligible",
      }),
    ).resolves.toBe(false);
  });

  it("matches pre-1.28 runtime agentId or agentName and rejects another agent or empty name list", async () => {
    const sessionId = "wrun_pre128_sales_1";
    await withSessionLineStream(
      sessionId,
      [
        {
          data: { runtime: { agentId: "sales-id", agentName: "sales", eveVersion: "1.27.0" } },
          type: "session.started",
        },
      ],
      async () => {
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["sales-id"],
            run: pre128Session,
            sessionId,
          }),
        ).resolves.toBe(true);
        await expect(
          canReachLegacyHostedRun({ legacyAgentNames: ["sales"], run: pre128Session, sessionId }),
        ).resolves.toBe(true);
        await expect(
          canReachLegacyHostedRun({ legacyAgentNames: ["support"], run: pre128Session, sessionId }),
        ).resolves.toBe(false);
        await expect(
          canReachLegacyHostedRun({ legacyAgentNames: [], run: pre128Session, sessionId }),
        ).resolves.toBe(false);
      },
    );
  });

  it("admits a genuinely empty pre-1.28 stream, rejects missing runtime metadata, and propagates stream read errors", async () => {
    await withSessionLineStream("wrun_pre128_empty", [], async () => {
      await expect(
        canReachLegacyHostedRun({
          legacyAgentNames: ["alpha"],
          run: pre128Session,
          sessionId: "wrun_pre128_empty",
        }),
      ).resolves.toBe(true);
    });

    await withSessionLineStream(
      "wrun_pre128_no_runtime",
      [{ data: {}, type: "session.started" }],
      async () => {
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["alpha"],
            run: pre128Session,
            sessionId: "wrun_pre128_no_runtime",
          }),
        ).resolves.toBe(false);
      },
    );

    const unregister = registerSessionLineStore("wrun_pre128_err", {
      assertReadable: async () => {},
      readable: () => {
        throw new Error("stream read failed");
      },
      tail: async () => {
        throw new Error("stream tail failed");
      },
    });
    try {
      await expect(
        canReachLegacyHostedRun({
          legacyAgentNames: ["alpha"],
          run: pre128Session,
          sessionId: "wrun_pre128_err",
        }),
      ).rejects.toThrow("stream tail failed");
    } finally {
      unregister();
    }
  });

  it("checks the root session runtime identity for a pre-1.28 subagent run", async () => {
    const rootId = "wrun_pre128_root_alpha";
    const subagentRun = {
      attributes: {
        [EVE_ROOT_ATTRIBUTE]: rootId,
        [EVE_TYPE_ATTRIBUTE]: "subagent",
        [EVE_VERSION_ATTRIBUTE]: "1.27.0",
      },
    };
    await withSessionLineStream(
      rootId,
      [
        {
          data: { runtime: { agentId: "alpha", agentName: "alpha", eveVersion: "1.27.0" } },
          type: "session.started",
        },
      ],
      async () => {
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["alpha"],
            run: subagentRun,
            sessionId: "wrun_pre128_subagent",
          }),
        ).resolves.toBe(true);
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["beta"],
            run: subagentRun,
            sessionId: "wrun_pre128_subagent",
          }),
        ).resolves.toBe(false);
      },
    );
  });
});
