import type { ActiveTurnSnapshot } from "eve/sessions";
import { defineEval } from "eve/evals";
import { equals, includes } from "eve/evals/expect";
import { createSlackSimulator } from "eve/experimental/channels/slack/testing";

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

    const sim = createSlackSimulator({
      botUserId: "U_BOT",
      signingSecret: SIGNING_SECRET,
      teamId: "T_TRIAGE",
    });

    const postSlackRequest = async (request: Request) => {
      const response = await t.target.fetch("/eve/v1/slack", {
        body: await request.text(),
        headers: request.headers,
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

    await postSlackRequest(
      sim.messageRequest({
        channelId,
        eventId: `Ev_alice_start_${gateKey}`,
        mention: true,
        text: `Alice is starting the release checklist for ROLLOUT_BRIEF:${gateKey}.`,
        ts: threadTs,
        userId: "U_ALICE",
      }),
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

    await postSlackRequest(
      sim.messageRequest({
        channelId,
        eventId: `Ev_bob_sidechat_${gateKey}`,
        mention: false,
        text: "Anyone up for coffee after lunch?",
        threadTs,
        ts: `${Math.floor(Date.now() / 1000)}.100002`,
        userId: "U_BOB",
      }),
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

    await postSlackRequest(
      sim.messageRequest({
        channelId,
        eventId: `Ev_alice_followup_${gateKey}`,
        mention: false,
        text: "Please switch the target region to eu-west.",
        threadTs,
        ts: `${Math.floor(Date.now() / 1000)}.100003`,
        userId: "U_ALICE",
      }),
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

    await postSlackRequest(
      sim.messageRequest({
        channelId,
        eventId: `Ev_bob_rollout_${gateKey}`,
        mention: false,
        text: "Rollout update: include the EU status link.",
        threadTs,
        ts: `${Math.floor(Date.now() / 1000)}.100004`,
        userId: "U_BOB",
      }),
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
