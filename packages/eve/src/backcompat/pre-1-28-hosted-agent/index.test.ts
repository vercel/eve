import { describe, expect, it } from "vitest";

import {
  EVE_ROOT_ATTRIBUTE,
  EVE_TYPE_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { registerSessionLineStore } from "#execution/hosts.js";
import { SESSION_AGENT_ATTRIBUTE } from "#execution/request-agent.js";
import { linesOf } from "#protocol/session-lines.js";
import { canReachLegacyHostedRun, isPreHostedAgentRun, isPreHostedAgentVersion } from "./index.js";

function withSessionStream(
  sessionId: string,
  events: Parameters<typeof linesOf>[0],
  fn: () => Promise<void>,
): Promise<void> {
  const encoded = linesOf(events, "2026-12-24T00:00:00.000Z").map((line) =>
    new TextEncoder().encode(`${JSON.stringify(line)}\n`),
  );
  const unregister = registerSessionLineStore(sessionId, {
    assertReadable: async () => {},
    readable: (_id, startIndex = 0) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of encoded.slice(startIndex)) controller.enqueue(chunk);
          controller.close();
        },
      }),
    tail: async () => encoded.length - 1,
  });
  return fn().finally(unregister);
}

describe("isPreHostedAgentVersion", () => {
  it.each([
    ["0.95.0", true],
    ["1.0.0", true],
    ["1.27.0", true],
    ["1.27.9", true],
    ["1.27.0-canary.1", true],
    ["1.28.0", false],
    ["1.28.0-canary.1", false],
    ["1.29.0", false],
    ["2.0.0", false],
    ["unknown", false],
    [undefined, false],
  ])("classifies %s as %s", (version, expected) => {
    expect(isPreHostedAgentVersion(version)).toBe(expected);
  });
});

describe("isPreHostedAgentRun", () => {
  it.each(["session", "subagent"] as const)("accepts unstamped pre-1.28 %s runs", (type) => {
    expect(
      isPreHostedAgentRun({
        attributes: { [EVE_TYPE_ATTRIBUTE]: type, [EVE_VERSION_ATTRIBUTE]: "1.27.0" },
      }),
    ).toBe(true);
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
      "1.28.0 or later",
      {
        attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.28.0" },
      },
    ],
    [
      "non-session workflow",
      {
        attributes: { [EVE_TYPE_ATTRIBUTE]: "timeout", [EVE_VERSION_ATTRIBUTE]: "1.27.0" },
      },
    ],
    [
      "expired pre-1.28 run",
      {
        attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.27.0" },
        expiredAt: new Date(Date.now() - 1_000),
      },
    ],
  ])("rejects %s", (_label, run) => {
    expect(isPreHostedAgentRun(run)).toBe(false);
  });
});

describe("canReachLegacyHostedRun", () => {
  const pre128Session = {
    attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.27.0" },
  };

  it("matches pre-1.28 session.started runtime agentId and agentName and rejects another agent", async () => {
    const sessionId = "wrun_pre128_alpha_1";
    await withSessionStream(
      sessionId,
      [
        {
          data: {
            runtime: { agentId: "sales-id", agentName: "sales", eveVersion: "1.27.0" },
          },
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
          canReachLegacyHostedRun({
            legacyAgentNames: ["sales"],
            run: pre128Session,
            sessionId,
          }),
        ).resolves.toBe(true);
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["support"],
            run: pre128Session,
            sessionId,
          }),
        ).resolves.toBe(false);
      },
    );
  });

  it("admits a pre-1.28 session whose stream has no session.started runtime yet", async () => {
    const sessionId = "wrun_pre128_empty_stream";
    await withSessionStream(sessionId, [], async () => {
      await expect(
        canReachLegacyHostedRun({
          legacyAgentNames: ["alpha"],
          run: pre128Session,
          sessionId,
        }),
      ).resolves.toBe(true);
    });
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
    await withSessionStream(
      rootId,
      [
        {
          data: {
            runtime: { agentId: "alpha", agentName: "alpha", eveVersion: "1.27.0" },
          },
          type: "session.started",
        },
      ],
      async () => {
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["alpha"],
            run: subagentRun,
            sessionId: "wrun_pre128_subagent_researcher",
          }),
        ).resolves.toBe(true);
        await expect(
          canReachLegacyHostedRun({
            legacyAgentNames: ["beta"],
            run: subagentRun,
            sessionId: "wrun_pre128_subagent_researcher",
          }),
        ).resolves.toBe(false);
      },
    );
  });
});
