import { describe, expect, it } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import { EVE_TYPE_ATTRIBUTE, EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import {
  readSessionMembers,
  SESSION_MEMBERS_ATTRIBUTE,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { parkedAnchorWorkflow } from "#internal/testing/session-inbox-workflow.js";
import { waitForHook } from "#internal/testing/workflow-test-helpers.js";
import { resumeHook, start } from "#internal/workflow/runtime.js";

function user(name: string): SessionAuthContext {
  return {
    attributes: {},
    authenticator: "oidc",
    issuer: "https://oidc.vercel.com/acme",
    principalId: name,
    principalType: "user",
    subject: name,
  };
}

async function startParkedRun(attributes: Record<string, string>, token: string) {
  const run = await start(parkedAnchorWorkflow, [{ token }], {
    allowReservedAttributes: true,
    attributes,
  });
  await waitForHook(run, { token });
  return run;
}

describe("session members on Workflow", () => {
  it("enforces recorded creators while running and after completion", async () => {
    const [alice, bob] = [user("alice"), user("bob")];
    const token = `members-${crypto.randomUUID()}`;
    const run = await startParkedRun(
      { [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute({ auth: alice }) },
      token,
    );

    const active = await readSessionMembers(run.runId);
    expect(active.kind).toBe("members");
    if (active.kind === "members") {
      expect(active.includes(alice)).toBe(true);
      expect(active.includes(bob)).toBe(false);
    }

    await resumeHook(token, undefined);
    await run.returnValue;

    const completed = await readSessionMembers(run.runId);
    expect(completed.kind).toBe("members");
    if (completed.kind === "members") {
      expect(completed.includes(alice)).toBe(true);
      expect(completed.includes(bob)).toBe(false);
    }
  });

  it("recognizes pre-release sessions as legacy and denies new or missing runs without the attribute", async () => {
    const legacyToken = `legacy-${crypto.randomUUID()}`;
    const modernToken = `modern-${crypto.randomUUID()}`;
    const [legacyRun, modernRun] = await Promise.all([
      startParkedRun(
        { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.8.0" },
        legacyToken,
      ),
      startParkedRun(
        {
          [EVE_TYPE_ATTRIBUTE]: "session",
          [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
        },
        modernToken,
      ),
    ]);
    try {
      await expect(readSessionMembers(legacyRun.runId)).resolves.toEqual({ kind: "legacy" });
      await expect(readSessionMembers(modernRun.runId)).resolves.toEqual({ kind: "denied" });
      await expect(readSessionMembers("wrun_missing_session")).resolves.toEqual({ kind: "denied" });
    } finally {
      await Promise.all([resumeHook(legacyToken, undefined), resumeHook(modernToken, undefined)]);
    }
  });
});
