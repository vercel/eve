import { describe, expect, it } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import {
  MAX_SESSION_GRANTS,
  readSessionMembers,
  SESSION_MEMBERS_ATTRIBUTE,
  sessionMembersAttribute,
} from "#execution/session-members.js";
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

async function sessionCreatedBy(creator: SessionAuthContext, token: string) {
  const run = await start(parkedAnchorWorkflow, [{ token }], {
    allowReservedAttributes: true,
    attributes: { [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute({ auth: creator }) },
  });
  await waitForHook(run, { token });
  return run;
}

async function members(sessionId: string) {
  const recorded = await readSessionMembers(sessionId);
  if (recorded === undefined) throw new Error(`Session ${sessionId} recorded no members.`);
  return recorded;
}

describe("session members on Workflow", () => {
  it("keeps granted principals after the run finishes", async () => {
    const [alice, bob, carol] = [user("alice"), user("bob"), user("carol")];
    const token = `members-${crypto.randomUUID()}`;
    const run = await sessionCreatedBy(alice, token);

    expect(await (await members(run.runId)).includes(bob)).toBe(false);
    expect(await (await members(run.runId)).grant(bob)).toBe(true);
    expect(await (await members(run.runId)).includes(alice)).toBe(true);
    expect(await (await members(run.runId)).includes(bob)).toBe(true);
    expect(await (await members(run.runId)).includes(carol)).toBe(false);

    await resumeHook(token, undefined);
    await run.returnValue;
    expect(await (await members(run.runId)).includes(bob)).toBe(true);
  });

  it("grants distinct principals up to the limit, counting repeats once", async () => {
    const token = `members-${crypto.randomUUID()}`;
    const run = await sessionCreatedBy(user("alice"), token);
    try {
      const recorded = await members(run.runId);
      const granted = Array.from({ length: MAX_SESSION_GRANTS }, (_, index) => user(`m-${index}`));
      await Promise.all([granted[0]!, granted[0]!].map((auth) => recorded.grant(auth)));
      for (const auth of granted.slice(1)) expect(await recorded.grant(auth)).toBe(true);
      expect(await recorded.hasRoomFor(user("late"))).toBe(false);
      expect(await recorded.grant(user("late"))).toBe(false);
      expect(await recorded.includes(granted.at(-1)!)).toBe(true);
      expect(await recorded.includes(user("late"))).toBe(false);
    } finally {
      await resumeHook(token, undefined);
    }
  });
});
