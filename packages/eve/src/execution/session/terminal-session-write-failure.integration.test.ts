// @linux-only: session stream failures on Workflow
import { afterEach, expect, it, vi } from "vitest";
import { FatalError } from "#compiled/@workflow/core/index.js";
import { StreamError } from "#compiled/@workflow/errors/index.js";
import { readSessionEventHistory } from "#execution/session-event-stream.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { dispatchWorkflowSessionCommand } from "#hosts/workflow/runtime/workflow-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { buildSerializedContext, handoffFollowUp } from "#testing/entry-test-helpers.js";
import { waitForParkedTurnStep } from "#testing/session-test-helpers.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessions } from "#public/server/index.js";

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
  vi.unstubAllEnvs();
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

      const signal = AbortSignal.timeout(2_000);
      const followed: SessionStreamEvent[] = [];
      for await (const event of sessions.attach(run.runId).stream({ signal })) {
        followed.push(event);
      }
      expect(signal.aborted).toBe(false);
      expect(followed.filter((event) => event.type === "session.ended")).toMatchObject([
        { data: { outcome: "completed" } },
      ]);
    } finally {
      await run.cancel().catch(() => undefined);
    }
  });
});

it.each([
  { rejectedWrites: 1, recorded: "turn.settled" },
  { rejectedWrites: 5, recorded: "session.ended" },
])(
  "only notifies the channel of the durable $recorded failure after buffered writes fail",
  async ({ rejectedWrites, recorded }) => {
    const notices: (string | undefined)[] = [];
    const channel = defineChannel({
      routes: [POST("/test", async () => new Response("ok"))],
      events: {
        "turn.settled"({ data }) {
          if (data.outcome === "failed") notices.push(data.error?.id);
        },
        "session.ended"({ data }) {
          if (data.outcome === "failed") notices.push(data.error?.id);
        },
      },
    });
    const runtime = await createTestRuntime({ channels: { chat: channel } });
    await runtime.run(async () => {
      const { streams } = await getWorld();
      const run = await startSessionOwner(workflowEntry, [
        {
          kind: "initial",
          ownerDeploymentId: "dpl_inline",
          input: { message: "Say hello." },
          serializedContext: buildSerializedContext({ channelKind: "channel:chat" }),
          sessionTimeoutMs: false,
        },
      ]);
      const { writeMulti } = streams;
      try {
        await waitForParkedTurnStep(run.runId);
        vi.stubEnv("WORKFLOW_STREAM_FLUSH_INTERVAL_MS", "1000");
        streams.writeMulti = undefined;
        const write = streams.write.bind(streams);
        const faults = [
          new FatalError("The turn step failed."),
          ...Array.from(
            { length: rejectedWrites },
            () => new StreamError("Stream write failed: HTTP 409", { status: 409 }),
          ),
        ];
        let loseAck = recorded === "session.ended";
        vi.spyOn(streams, "write").mockImplementation(async (runId, name, chunk) => {
          if (runId !== run.runId || !name.endsWith("_user"))
            return await write(runId, name, chunk);
          const fault = faults.shift();
          if (fault !== undefined) throw fault;
          await write(runId, name, chunk);
          if (loseAck) {
            loseAck = false;
            throw new StreamError("Lost the response to the terminal write");
          }
        });
        await dispatchWorkflowSessionCommand({
          sessionId: run.runId,
          command: handoffFollowUp("dpl_inline", "Say hello again.", "follow-up"),
        });
        if (recorded === "turn.settled") await waitForParkedTurnStep(run.runId, 2);
        else await expect(run.returnValue).rejects.toThrow("Agent workflow failed");
        const failures = [];
        for await (const event of readSessionEventHistory(run.runId)) {
          if (
            (event.type === "turn.settled" || event.type === "session.ended") &&
            event.data.outcome === "failed"
          ) {
            failures.push({ type: event.type, id: event.data.error?.id });
          }
        }
        expect(faults).toHaveLength(0);
        expect(loseAck).toBe(false);
        expect(failures).toEqual([{ type: recorded, id: expect.any(String) }]);
        expect(notices).toEqual([failures[0]!.id]);
      } finally {
        streams.writeMulti = writeMulti;
        await run.cancel().catch(() => undefined);
      }
    });
  },
);
