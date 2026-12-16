// @linux-only: terminal stream close failure on Workflow
import { afterEach, expect, it, vi } from "vitest";
import { FatalError } from "#compiled/@workflow/core/index.js";
import { StreamError } from "#compiled/@workflow/errors/index.js";
import {
  readSessionEventHistory,
  readSessionEventStream,
} from "#execution/session-event-stream.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { dispatchWorkflowSessionCommand } from "#hosts/workflow/runtime/workflow-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { waitForParkedTurnStep } from "#testing/session-test-helpers.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";

let failAnchorStreamWrites = false;
let terminalEvents: string[] = [];

const terminalWriteFailureChannel = defineChannel({
  events: {
    async "session.ended"({ data }) {
      terminalEvents.push(data.outcome);
      if (data.outcome === "completed") failAnchorStreamWrites = true;
    },
  },
  routes: [POST("/test", async () => new Response("ok"))],
});

afterEach(() => {
  failAnchorStreamWrites = false;
  terminalEvents = [];
  vi.restoreAllMocks();
});

it("does not report an expired session as failed when its terminal stream close fails", async () => {
  const runtime = await createTestRuntime({
    agent: { name: "terminal-session-write-failure" },
    channels: {
      "terminal-write-failure": terminalWriteFailureChannel,
    },
  });

  await runtime.run(async () => {
    const world = await getWorld();
    let anchorRunId: string | undefined;
    let failedStreamWrites = 0;
    const failAnchorWrite = async (runId: string | Promise<string>): Promise<boolean> => {
      if (!failAnchorStreamWrites || (await runId) !== anchorRunId) return false;
      failedStreamWrites += 1;
      return true;
    };

    const close = world.streams.close.bind(world.streams);
    vi.spyOn(world.streams, "close").mockImplementation(async (runId, name) => {
      if (await failAnchorWrite(runId))
        throw new FatalError("simulated terminal stream close failure");
      await close(runId, name);
    });

    const run = await startSessionOwner(workflowEntry, [
      {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Say hello." },
        serializedContext: buildSerializedContext({
          channelKind: "channel:terminal-write-failure",
        }),
        sessionTimeoutMs: 25,
      },
    ]);
    anchorRunId = run.runId;

    try {
      await expect(run.returnValue).rejects.toThrow("Agent workflow failed");
      expect(failedStreamWrites).toBeGreaterThan(0);
      expect(terminalEvents).toEqual(["completed"]);
      const history: SessionStreamEvent[] = [];
      for await (const event of readSessionEventHistory(run.runId)) history.push(event);
      expect(history.filter((event) => event.type === "session.ended")).toMatchObject([
        { data: { outcome: "completed" } },
      ]);
    } finally {
      await run.cancel().catch(() => undefined);
    }
  });
});

it("synthesizes session.ended when a failed session's stream rejects every write and close", async () => {
  const runtime = await createTestRuntime({
    agent: { name: "terminal-session-write-failure" },
    channels: {
      "terminal-write-failure": terminalWriteFailureChannel,
    },
  });

  await runtime.run(async () => {
    const { streams } = await getWorld();
    const run = await startSessionOwner(workflowEntry, [
      {
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: { message: "Say hello." },
        serializedContext: buildSerializedContext({
          channelKind: "channel:terminal-write-failure",
        }),
        sessionTimeoutMs: false,
      },
    ]);

    try {
      await waitForParkedTurnStep(run.runId);
      const write = streams.write.bind(streams);
      const writeMulti = streams.writeMulti?.bind(streams);
      const close = streams.close.bind(streams);
      const isTarget = async (runId: string | Promise<string>) => (await runId) === run.runId;
      vi.spyOn(streams, "write").mockImplementation(async (runId, name, data) => {
        if (await isTarget(runId))
          throw new StreamError("Stream write failed: HTTP 409", { status: 409 });
        return await write(runId, name, data);
      });
      if (writeMulti !== undefined) {
        vi.spyOn(streams, "writeMulti").mockImplementation(async (runId, name, chunks) => {
          if (await isTarget(runId))
            throw new StreamError("Stream write failed: HTTP 409", { status: 409 });
          return await writeMulti(runId, name, chunks);
        });
      }
      vi.spyOn(streams, "close").mockImplementation(async (runId, name) => {
        if (await isTarget(runId))
          throw new StreamError("Stream write failed: HTTP 409", { status: 409 });
        return await close(runId, name);
      });

      await dispatchWorkflowSessionCommand({
        command: {
          delivery: {
            channelKind: "channel:terminal-write-failure",
            channelName: "terminal-write-failure",
            deliveryId: "del_bricked_2",
          },
          kind: "send",
          payload: { message: "Say hello again." },
        },
        sessionId: run.runId,
      });

      await expect(run.returnValue).rejects.toThrow();

      for (const readable of [
        readSessionEventHistory(run.runId),
        readSessionEventStream(run.runId),
      ]) {
        const events: SessionStreamEvent[] = [];
        for await (const event of readable) events.push(event);
        expect(events.at(-1)).toMatchObject({
          type: "session.ended",
          data: {
            outcome: "failed",
            error: { code: "SESSION_STREAM_UNAVAILABLE" },
          },
        });
      }
    } finally {
      await run.cancel().catch(() => undefined);
    }
  });
});
