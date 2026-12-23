import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelOperations } from "#channel/channel-operations.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { Runtime } from "#channel/types.js";
import type { SlackChannelState } from "#channels/slack/slackChannel.js";
import {
  dispatchSignInCancel,
  SIGN_IN_CANCEL_ACTION_ID,
  SIGN_IN_CONNECT_ACTION_ID,
} from "#channels/slack/sign-in-cancel.js";

const logger = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }));

vi.mock("#context/logging.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#context/logging.js")>();
  return {
    ...actual,
    createLogger: (namespace: string) =>
      namespace === "slack.interactions"
        ? { ...actual.createLogger(namespace), ...logger }
        : actual.createLogger(namespace),
  };
});

const RESPONSE_URL = "https://hooks.slack.com/actions/T1/1/abc";

function createRuntime(dispatchContinuation: Runtime["dispatchContinuation"]): Runtime {
  return {
    createSession: vi.fn(),
    dispatchContinuation,
    dispatchSession: vi.fn(),
    getEventStream: vi.fn(),
    getLineStream: vi.fn(),
    getStreamTailIndex: vi.fn(),
    resolveContinuation: vi.fn(),
  };
}

function cancelClick(): Record<string, unknown> {
  return {
    actions: [
      {
        action_id: SIGN_IN_CANCEL_ACTION_ID,
        value: JSON.stringify({ channelId: "C1", threadTs: "1.2", turnId: "turn_1" }),
      },
    ],
    response_url: RESPONSE_URL,
    type: "block_actions",
  };
}

async function clickCancel(runtime: Runtime): Promise<void> {
  const { from } = createChannelOperations<SlackChannelState>({
    adapter: { kind: "slack" },
    channelName: "slack",
    runtime,
  });
  const tasks: Promise<unknown>[] = [];
  expect(dispatchSignInCancel(cancelClick(), { from, waitUntil: (task) => tasks.push(task) })).toBe(
    true,
  );
  await Promise.all(tasks);
}

function stubFetch(response = new Response("ok")) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const deletePost = [
  RESPONSE_URL,
  {
    body: JSON.stringify({ delete_original: true }),
    headers: { "content-type": "application/json" },
    method: "POST",
  },
];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("dispatchSignInCancel", () => {
  it("removes the prompt after cancelling the held turn", async () => {
    const fetchMock = stubFetch();
    const runtime = createRuntime(
      vi.fn().mockResolvedValue({ sessionId: "sess_1", status: "accepted" }),
    );

    await clickCancel(runtime);

    expect(runtime.dispatchContinuation).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "cancel", turnId: "turn_1" },
      continuationToken: expect.stringContaining("C1"),
    });
    expect(fetchMock).toHaveBeenCalledWith(...deletePost);
  });

  it("removes the prompt when the held turn has already ended", async () => {
    const fetchMock = stubFetch();
    const runtime = createRuntime(vi.fn().mockResolvedValue({ status: "no_active_turn" }));

    await clickCancel(runtime);

    expect(fetchMock).toHaveBeenCalledWith(...deletePost);
  });

  it("keeps the prompt when the cancel throws a retryable SessionNotActiveError", async () => {
    const fetchMock = stubFetch();
    const runtime = createRuntime(
      vi.fn().mockRejectedValue(new SessionNotActiveError({ retryable: true })),
    );

    await clickCancel(runtime);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("removes the private prompt without cancelling the turn when Connect is clicked", async () => {
    const fetchMock = stubFetch();
    const dispatchContinuation = vi.fn();
    const runtime = createRuntime(dispatchContinuation);
    const { from } = createChannelOperations<SlackChannelState>({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });
    const tasks: Promise<unknown>[] = [];

    expect(
      dispatchSignInCancel(
        {
          actions: [{ action_id: SIGN_IN_CONNECT_ACTION_ID }],
          response_url: RESPONSE_URL,
          type: "block_actions",
        },
        { from, waitUntil: (task) => tasks.push(task) },
      ),
    ).toBe(true);
    await Promise.all(tasks);

    expect(dispatchContinuation).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(...deletePost);
  });

  it("keeps the prompt when the cancel cannot be dispatched", async () => {
    const fetchMock = stubFetch();
    const runtime = createRuntime(vi.fn().mockRejectedValue(new Error("runtime unavailable")));

    await clickCancel(runtime);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("logs when Slack refuses the delete", async () => {
    const fetchMock = stubFetch(new Response("expired_url", { status: 404 }));
    const runtime = createRuntime(vi.fn().mockResolvedValue({ status: "no_active_turn" }));

    await clickCancel(runtime);

    expect(fetchMock).toHaveBeenCalledWith(...deletePost);
    expect(logger.warn).toHaveBeenCalledWith("failed to remove the sign-in prompt", {
      error: expect.objectContaining({ status: 404 }),
    });
  });

  it("drops cross-speaker sign-in cancels in speaker mode and accepts same-speaker cancels", async () => {
    stubFetch();
    const dispatchContinuation = vi.fn().mockResolvedValue({ status: "accepted", sessionId: "s1" });
    const runtime = createRuntime(dispatchContinuation);
    const { from } = createChannelOperations<SlackChannelState>({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });
    const aliceToken = "C1:1.2:speaker:U_ALICE";
    const click = (userId: string) => ({
      actions: [
        {
          action_id: SIGN_IN_CANCEL_ACTION_ID,
          value: JSON.stringify({
            channelId: "C1",
            continuationToken: aliceToken,
            threadTs: "1.2",
            turnId: "turn_1",
          }),
        },
      ],
      response_url: RESPONSE_URL,
      type: "block_actions",
      user: { id: userId },
    });

    const bobTasks: Promise<unknown>[] = [];
    expect(
      dispatchSignInCancel(
        click("U_BOB"),
        { from, waitUntil: (t) => bobTasks.push(t) },
        { sessionKey: "speaker" },
      ),
    ).toBe(true);
    await Promise.all(bobTasks);
    expect(dispatchContinuation).not.toHaveBeenCalled();

    const aliceTasks: Promise<unknown>[] = [];
    expect(
      dispatchSignInCancel(
        click("U_ALICE"),
        { from, waitUntil: (t) => aliceTasks.push(t) },
        { sessionKey: "speaker" },
      ),
    ).toBe(true);
    await Promise.all(aliceTasks);
    expect(dispatchContinuation).toHaveBeenCalledWith(
      expect.objectContaining({ continuationToken: `slack:${aliceToken}` }),
    );
  });
});
