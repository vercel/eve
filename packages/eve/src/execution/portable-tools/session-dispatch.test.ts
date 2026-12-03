import { describe, expect, it } from "vitest";

import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { storeActors } from "#execution/actors/store-actors.js";
import {
  dispatchPortableToolRun,
  resumePortableToolRun,
  type ParentToolRunNotification,
} from "#execution/portable-tools/session-dispatch.js";
import type { PortableToolHandler } from "#execution/portable-tools/types.js";

describe("portable tool session dispatch", () => {
  it("delivers tool-run.ask and tool-run.settled notifications back to the parent session inbox", async () => {
    const actors = storeActors(createMemorySessionStorage());
    const handler: PortableToolHandler<{ item: string }, string> = async (input, ctx) => {
      const answer = await ctx.ask<string>({ prompt: `Approve ${input.item}?` });
      return `${input.item}:${answer}`;
    };

    const suspended = await dispatchPortableToolRun({
      actors,
      parentSessionId: "sess-parent",
      runId: "run-1",
      callId: "call-1",
      toolName: "approve_item",
      handler,
      input: { item: "deploy" },
    });
    expect(suspended.status).toBe("suspended");

    let waitKey = "";
    await actors.activate("session:sess-parent", async (act) => {
      const items = await act.readInbox(act.consumedThrough);
      expect(items).toHaveLength(1);
      const msg = items[0]!.payload as ParentToolRunNotification;
      expect(msg.kind).toBe("tool-run.ask");
      if (msg.kind === "tool-run.ask") waitKey = msg.waitKey;
      await act.checkpoint({ state: {}, consumedThrough: items[0]!.seq });
    });

    const settled = await resumePortableToolRun({
      actors,
      parentSessionId: "sess-parent",
      runId: "run-1",
      callId: "call-1",
      toolName: "approve_item",
      handler,
      event: { kind: "ask.answered", key: waitKey, answer: "approved" },
    });
    expect(settled.status).toBe("done");
    expect(settled.output).toBe("deploy:approved");

    await actors.activate("session:sess-parent", async (act) => {
      const items = await act.readInbox(act.consumedThrough);
      expect(items).toHaveLength(1);
      expect(items[0]!.payload).toEqual({
        kind: "tool-run.settled",
        runId: "run-1",
        callId: "call-1",
        toolName: "approve_item",
        status: "done",
        output: "deploy:approved",
      });
    });
  });
});
