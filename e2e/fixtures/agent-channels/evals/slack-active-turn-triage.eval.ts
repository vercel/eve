import { createHmac } from "node:crypto";

import type { ActiveTurnSnapshot } from "eve/sessions";
import { defineEval } from "eve/evals";
import { equals, includes } from "eve/evals/expect";

import { postChannel } from "./custom-channels/shared";

const SIGNING_SECRET = "e2e-slack-signing-secret";

interface SlackTriageRecord {
  readonly active: ActiveTurnSnapshot | null;
  readonly classifierCalled: boolean;
  readonly decision: string;
  readonly fastPath: boolean;
  readonly userId: string;
}

interface SlackTriageStateResponse {
  readonly sessionId: string | null;
  readonly snapshot: ActiveTurnSnapshot | null;
  readonly triageLog: readonly SlackTriageRecord[];
}

async function pollUntil<T>(
  check: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

export default defineEval({
  description:
    "In Slack, Alice's active-turn follow-up fast-paths via ctx.activeTurn(), Bob's unmentioned side-chat is dropped without arming steeredBy, and Bob's rollout follow-up joins with steeredBy recorded.",
  async test(t) {
    const channelId = `C_${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const threadTs = `${Math.floor(Date.now() / 1000)}.100001`;
    const gateKey = crypto.randomUUID();

    const postSlackEvent = async (event: Record<string, unknown>, eventId: string) => {
      const body = JSON.stringify({
        event,
        event_id: eventId,
        team_id: "T_TRIAGE",
        type: "event_callback",
      });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = `v0=${createHmac("sha256", SIGNING_SECRET)
        .update(`v0:${timestamp}:${body}`)
        .digest("hex")}`;
      const response = await t.target.fetch("/eve/v1/slack", {
        body,
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": signature,
        },
        method: "POST",
      });
      await t.require(response.status, equals(200));
    };

    const readTriageState = async (): Promise<SlackTriageStateResponse> => {
      const query = new URLSearchParams({ channel: channelId, ts: threadTs });
      const response = await t.target.fetch(`/eve/v1/slack-triage/state?${query.toString()}`);
      if (!response.ok) {
        throw new Error(`GET slack-triage failed (${response.status}): ${await response.text()}`);
      }
      return (await response.json()) as SlackTriageStateResponse;
    };

    const initial = await readTriageState();
    await t.require(initial, equals({ sessionId: null, snapshot: null, triageLog: [] }));

    await postSlackEvent(
      {
        channel: channelId,
        event_ts: threadTs,
        text: `<@U_BOT> Alice is starting the release checklist for ROLLOUT_BRIEF:${gateKey}.`,
        ts: threadTs,
        type: "app_mention",
        user: "U_ALICE",
      },
      `Ev_alice_start_${gateKey}`,
    );

    const activeState = await pollUntil(async () => {
      const state = await readTriageState();
      if (
        state.sessionId !== null &&
        state.snapshot?.status === "paused" &&
        state.snapshot.waitingOn?.includes("tasks")
      ) {
        return state;
      }
      return undefined;
    }, "Slack turn paused on prepare_brief task");

    const sessionId = activeState.sessionId!;
    await t.require(
      activeState.snapshot?.caller,
      equals({ id: "slack:T_TRIAGE:U_ALICE", issuer: "slack:T_TRIAGE", type: "user" }),
    );
    await t.require(activeState.snapshot?.steeredBy, equals(undefined));

    await postSlackEvent(
      {
        channel: channelId,
        event_ts: `${Math.floor(Date.now() / 1000)}.100002`,
        text: "Anyone up for coffee after lunch?",
        thread_ts: threadTs,
        ts: `${Math.floor(Date.now() / 1000)}.100002`,
        type: "message",
        user: "U_BOB",
      },
      `Ev_bob_sidechat_${gateKey}`,
    );

    const afterSideChat = await pollUntil(async () => {
      const state = await readTriageState();
      return state.triageLog.length >= 1 ? state : undefined;
    }, "Bob side-chat triage decision");

    await t.require(afterSideChat.triageLog[0]?.userId, equals("U_BOB"));
    await t.require(afterSideChat.triageLog[0]?.fastPath, equals(false));
    await t.require(afterSideChat.triageLog[0]?.classifierCalled, equals(true));
    await t.require(afterSideChat.triageLog[0]?.decision, equals("drop_sidechat"));
    await t.require(afterSideChat.snapshot?.steeredBy, equals(undefined));

    await postSlackEvent(
      {
        channel: channelId,
        event_ts: `${Math.floor(Date.now() / 1000)}.100003`,
        text: "Please switch the target region to eu-west.",
        thread_ts: threadTs,
        ts: `${Math.floor(Date.now() / 1000)}.100003`,
        type: "message",
        user: "U_ALICE",
      },
      `Ev_alice_followup_${gateKey}`,
    );

    const afterAliceFollowUp = await pollUntil(async () => {
      const state = await readTriageState();
      if (state.triageLog.length < 2) return undefined;
      const stream = await t.target.fetch(`/eve/v1/session/${sessionId}/stream?follow=false`);
      if (!stream.ok) return undefined;
      const text = await stream.text();
      return text.includes("target region to eu-west") ? state : undefined;
    }, "Alice same-caller follow-up consumed");

    await t.require(afterAliceFollowUp.triageLog[1]?.userId, equals("U_ALICE"));
    await t.require(afterAliceFollowUp.triageLog[1]?.fastPath, equals(true));
    await t.require(afterAliceFollowUp.triageLog[1]?.classifierCalled, equals(false));
    await t.require(afterAliceFollowUp.triageLog[1]?.decision, equals("steer_caller"));
    await t.require(afterAliceFollowUp.snapshot?.steeredBy, equals(undefined));

    await postSlackEvent(
      {
        channel: channelId,
        event_ts: `${Math.floor(Date.now() / 1000)}.100004`,
        text: "Rollout update: include the EU status link.",
        thread_ts: threadTs,
        ts: `${Math.floor(Date.now() / 1000)}.100004`,
        type: "message",
        user: "U_BOB",
      },
      `Ev_bob_rollout_${gateKey}`,
    );

    const afterBobSteer = await pollUntil(async () => {
      const state = await readTriageState();
      if (
        state.triageLog.length >= 3 &&
        state.snapshot?.steeredBy?.some((entry) => entry.id === "slack:T_TRIAGE:U_BOB")
      ) {
        return state;
      }
      return undefined;
    }, "Bob rollout update recorded in steeredBy");

    await t.require(afterBobSteer.triageLog[2]?.userId, equals("U_BOB"));
    await t.require(afterBobSteer.triageLog[2]?.fastPath, equals(false));
    await t.require(afterBobSteer.triageLog[2]?.classifierCalled, equals(true));
    await t.require(afterBobSteer.triageLog[2]?.decision, equals("steer_participant"));
    await t.require(
      afterBobSteer.snapshot?.steeredBy,
      equals([{ id: "slack:T_TRIAGE:U_BOB", issuer: "slack:T_TRIAGE", type: "user" }]),
    );

    await postChannel(t.target, `/eve/v1/turn-state/gates/${gateKey}/release`, {
      value: "SIGNOFF_OK",
    });

    const settled = await t.target.attach(sessionId).watch().result();
    settled.succeeded();
    await t.require(settled.reply, includes("eu-west"));
    await t.require(settled.reply, includes("EU status link"));

    const streamResponse = await t.target.fetch(`/eve/v1/session/${sessionId}/stream?follow=false`);
    await t.require(streamResponse.status, equals(200));
    const streamText = await streamResponse.text();
    await t.require(streamText.includes("coffee after lunch"), equals(false));

    const idle = await pollUntil(async () => {
      const state = await readTriageState();
      return state.snapshot?.status === "idle" ? state.snapshot : undefined;
    }, "idle Slack active turn snapshot after settlement");
    await t.require(idle, equals({ status: "idle" }));
  },
});
