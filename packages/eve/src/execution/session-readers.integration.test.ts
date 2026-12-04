import { describe, expect, it } from "vitest";

import type { SessionAuthContext } from "#channel/types.js";
import {
  admitSessionReaders,
  canReadSession,
  MAX_JOINED_SESSION_READERS,
  SESSION_READERS_ATTRIBUTE,
  sessionReadersAttribute,
} from "#execution/session-readers.js";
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
    attributes: { [SESSION_READERS_ATTRIBUTE]: sessionReadersAttribute({ auth: creator }) },
  });
  await waitForHook(run, { token });
  return run;
}

describe("session readers on Workflow", () => {
  it("records principals who join a session and keeps them after the run finishes", async () => {
    const [alice, bob, carol] = [user("alice"), user("bob"), user("carol")];
    const token = `readers-${crypto.randomUUID()}`;
    const run = await sessionCreatedBy(alice, token);

    expect(await canReadSession(run.runId, bob)).toBe(false);
    expect(await admitSessionReaders(run.runId, [alice, bob])).toBe(true);
    expect(await canReadSession(run.runId, alice)).toBe(true);
    expect(await canReadSession(run.runId, bob)).toBe(true);
    expect(await canReadSession(run.runId, carol)).toBe(false);

    await resumeHook(token, undefined);
    await run.returnValue;
    expect(await canReadSession(run.runId, bob)).toBe(true);
  });

  it("admits joining principals up to the limit", async () => {
    const token = `readers-${crypto.randomUUID()}`;
    const run = await sessionCreatedBy(user("alice"), token);
    try {
      const members = Array.from({ length: MAX_JOINED_SESSION_READERS }, (_, index) =>
        user(`member-${index}`),
      );
      expect(await admitSessionReaders(run.runId, members.slice(0, -1))).toBe(true);
      expect(await admitSessionReaders(run.runId, [members.at(-1)!])).toBe(true);
      expect(await admitSessionReaders(run.runId, [user("late")])).toBe(false);
      expect(await canReadSession(run.runId, members.at(-1)!)).toBe(true);
      expect(await canReadSession(run.runId, user("late"))).toBe(false);
    } finally {
      await resumeHook(token, undefined);
    }
  });
});
