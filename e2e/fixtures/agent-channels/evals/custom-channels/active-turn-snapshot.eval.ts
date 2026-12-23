import type { ActiveTurnSnapshot } from "eve/sessions";
import { defineEval } from "eve/evals";
import { equals, includes } from "eve/evals/expect";

import { postChannel } from "./shared";

interface TurnStateResponse {
  readonly exists: boolean;
  readonly sessionId: string | null;
  readonly snapshot: ActiveTurnSnapshot | null;
}

const FORBIDDEN_SECRETS = [
  "alice-secret-action-token",
  "bob-secret-action-token",
  "alice@example.com",
  "bob@example.com",
  "SECRET_BRIEF_INPUT_ALPHA",
  "SECRET_DEPLOY_KEY_BETA",
  "SECRET_BRIEF_OUTPUT_OMEGA",
] as const;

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

function assertTokenFree(snapshot: ActiveTurnSnapshot): void {
  const serialized = JSON.stringify(snapshot);
  for (const secret of FORBIDDEN_SECRETS) {
    if (serialized.includes(secret)) {
      throw new Error(`ActiveTurnSnapshot leaked forbidden value "${secret}": ${serialized}`);
    }
  }
}

export default defineEval({
  description:
    "Alice starts a rollout brief task, Bob steers it to request rollout approval, and Session.getTurnState() tracks each active-turn transition without leaking secrets.",
  async test(t) {
    const threadId = `turn-state-${crypto.randomUUID()}`;
    const gateKey = crypto.randomUUID();
    const readState = async (): Promise<TurnStateResponse> => {
      const response = await t.target.fetch(`/eve/v1/turn-state/threads/${threadId}/state`);
      if (!response.ok) {
        throw new Error(`GET turn-state failed (${response.status}): ${await response.text()}`);
      }
      return (await response.json()) as TurnStateResponse;
    };

    const before = await readState();
    await t.require(before, equals({ exists: false, sessionId: null, snapshot: null }));

    const started = await postChannel<{ deliveryId: string; sessionId: string }>(
      t.target,
      `/eve/v1/turn-state/threads/${threadId}/send`,
      {
        message: `Alice is preparing the release checklist for ROLLOUT_BRIEF:${gateKey}.`,
        user: "alice",
      },
    );

    const pausedOnTask = await pollUntil(async () => {
      const state = await readState();
      if (
        state.snapshot?.status === "paused" &&
        state.snapshot.waitingOn?.includes("tasks") &&
        (state.snapshot.workingTasks?.length ?? 0) === 1
      ) {
        return state.snapshot;
      }
      return undefined;
    }, "turn paused on prepare_brief background task");

    assertTokenFree(pausedOnTask);
    await t.require(
      pausedOnTask.caller,
      equals({ id: "user_alice", issuer: "e2e:turn-state", type: "user" }),
    );
    await t.require(pausedOnTask.steeredBy, equals(undefined));
    await t.require(pausedOnTask.waitingOn, equals(["tasks"]));
    await t.require(typeof pausedOnTask.workingTasks?.[0]?.id, equals("string"));
    await t.require((pausedOnTask.workingTasks?.[0]?.id.length ?? 0) > 0, equals(true));
    await t.require(pausedOnTask.workingTasks?.[0]?.tool, equals("prepare_brief"));

    await postChannel(t.target, `/eve/v1/turn-state/threads/${threadId}/send`, {
      message: "Bob adds a rollout note: please request rollout approval for eu-west.",
      turnPolicy: { mode: "steer", principal: "retain" },
      user: "bob",
    });

    const pausedOnApproval = await pollUntil(async () => {
      const state = await readState();
      if (
        state.snapshot?.status === "paused" &&
        state.snapshot.waitingOn?.includes("approval") &&
        state.snapshot.steeredBy?.some((entry) => entry.id === "user_bob")
      ) {
        return state.snapshot;
      }
      return undefined;
    }, "turn paused on approval with Bob in steeredBy");

    assertTokenFree(pausedOnApproval);
    await t.require(pausedOnApproval.turnId, equals(pausedOnTask.turnId));
    await t.require(
      pausedOnApproval.caller,
      equals({ id: "user_alice", issuer: "e2e:turn-state", type: "user" }),
    );
    await t.require(
      pausedOnApproval.steeredBy,
      equals([{ id: "user_bob", issuer: "e2e:turn-state", type: "user" }]),
    );
    await t.require(pausedOnApproval.waitingOn, equals(["approval", "tasks"]));
    await t.require(pausedOnApproval.workingTasks?.[0]?.tool, equals("prepare_brief"));

    const { interactionId, nextStartIndex } = await pollUntil(async () => {
      const response = await t.target.fetch(
        `/eve/v1/session/${started.sessionId}/stream?follow=false`,
      );
      if (!response.ok) return undefined;
      const lines = (await response.text()).split("\n").filter(Boolean);
      const facts = lines.flatMap(
        (line) =>
          (
            JSON.parse(line) as {
              facts?: { data?: { awaiting?: unknown; interactionId?: string }; type: string }[];
            }
          ).facts ?? [],
      );
      const opened = facts.find((fact) => fact.type === "interaction.opened");
      const id = opened?.data?.interactionId;
      if (id === undefined) return undefined;
      const pausedForApproval = facts.some(
        (fact) => fact.type === "turn.paused" && JSON.stringify(fact.data).includes(id),
      );
      if (!pausedForApproval) return undefined;
      return { interactionId: id, nextStartIndex: lines.length };
    }, "open approval interactionId");

    const resumed = t.target.attach(started.sessionId, { startIndex: nextStartIndex }).watch();

    await postChannel(t.target, `/eve/v1/turn-state/threads/${threadId}/respond`, {
      answers: [{ interactionId, optionId: "approve" }],
      user: "alice",
    });
    await postChannel(t.target, `/eve/v1/turn-state/gates/${gateKey}/release`, {
      value: "SECRET_BRIEF_OUTPUT_OMEGA",
    });

    const settled = await resumed.result();
    settled.succeeded();
    await t.require(settled.reply, includes("Rollout checklist completed"));
    await t.require(settled.reply, includes("eu-west"));

    const after = await pollUntil(async () => {
      const state = await readState();
      return state.snapshot?.status === "idle" ? state.snapshot : undefined;
    }, "idle snapshot after turn settles");
    assertTokenFree(after);
    await t.require(after, equals({ status: "idle" }));
  },
});
