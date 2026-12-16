import assert from "node:assert/strict";
import { test } from "node:test";

import {
  emptySessionView,
  foldEvents,
  interactions,
  nextPrompt,
  type Interaction,
  type SessionView,
} from "eve/events";

import {
  createBoardChannel,
  settleCard,
  showCard,
  showNextPrompt,
  showRequest,
  type BoardChannelState,
  type BoardEventContext,
} from "../extension/lib/board-channel.ts";
import { createBoardClient } from "../extension/lib/client.ts";
import { ensureInteractionSchemas, parseInteractionCard } from "../extension/lib/hitl.ts";
import { startBoard } from "./helpers.ts";

const settings = () => ({ profile: "helper" });
const client = () => createBoardClient(settings());

const contextOf = (state: BoardChannelState) =>
  (
    createBoardChannel(settings) as unknown as {
      adapter: {
        createAdapterContext(base: {
          state: BoardChannelState;
          session: unknown;
        }): BoardEventContext;
      };
    }
  ).adapter.createAdapterContext({ session: { id: "s-1" }, state });

async function thread(as: (p: string, path: string, body?: unknown) => Promise<any>, name: string) {
  const root = (await as("alice", "/messages", { channel: name, text: "Deploy." })).message;
  const state: BoardChannelState = { channel: name, threadId: root.id };
  return { root, state };
}

const textsIn = async (root: { id: string }) =>
  (await client().thread(root.id)).replies.map((message) => message.text);

const questionOf = (interactionId: string): Interaction =>
  interactions(
    viewWith([
      {
        type: "interaction.opened",
        data: {
          interactionId,
          request: { kind: "question", prompt: "Which?", allowFreeform: true },
          subject: { turnId: "turn_0" },
        },
      },
    ]),
  )[0]!;

const opening = [
  { type: "session.started", data: {} },
  { type: "turn.started", data: { turnId: "turn_0", cause: { deliveryId: "d" }, follows: null } },
  { type: "model.requested", data: { runId: "r", owner: { turnId: "turn_0" } } },
  ...["a", "b"].map((callId) => ({
    type: "call.requested",
    data: { callId, owner: { runId: "r" }, capability: { kind: "tool", name: callId } },
  })),
  { type: "model.settled", data: { runId: "r", outcome: "completed" } },
];

function viewWith(facts: readonly { type: string; data: unknown }[]): SessionView {
  const events = [...(facts.length > 0 ? opening : []), ...facts].map((event, index) => ({
    ...event,
    meta: {
      at: new Date(index).toISOString(),
      position: { line: index, index: 0 },
      endOfLine: true,
    },
  }));
  return foldEvents(emptySessionView(), events as never);
}

const approvalOpened = (interactionId: string, callId: string, prompt: string) => ({
  type: "interaction.opened",
  data: { interactionId, request: { kind: "approval", prompt }, subject: { callId } },
});

const settledFor = (interactionId: string) => ({
  type: "interaction.settled",
  data: { interactionId, outcome: "accepted" },
});

test("a public question answered with a Board-only reply keeps the answer out of the edited card", async () => {
  const { as } = await startBoard();
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
  const { root, state } = await thread(as, "dev");
  const channel = contextOf(state);
  await showCard(channel, questionOf("q-1"));

  state.noSync = true;
  await settleCard(channel, {
    interactionId: "q-1",
    outcome: "accepted",
    answer: { optionId: "yes", text: "the password is hunter2" },
    responder: { id: "bob" },
  });

  const [edited] = await textsIn(root);
  assert.doesNotMatch(edited!, /hunter2/);
  const settled = parseInteractionCard(edited!);
  assert.equal(settled?.status, "settled");
  assert.deepEqual(
    [settled?.settlement?.outcome, settled?.settlement?.text, settled?.settlement?.answeredBy],
    ["answered", undefined, undefined],
  );
});

test("a Board-only question keeps its answer, and a public answer to a public question is shown", async () => {
  const { as } = await startBoard();
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
  const { root, state } = await thread(as, "dev");
  state.noSync = true;
  const channel = contextOf(state);
  await showCard(channel, questionOf("q-1"));
  await settleCard(channel, {
    interactionId: "q-1",
    outcome: "accepted",
    answer: { text: "blue" },
  });
  assert.equal(parseInteractionCard((await textsIn(root))[0]!)?.settlement?.text, "blue");

  const open = await thread(as, "ops");
  const publicChannel = contextOf(open.state);
  await showCard(publicChannel, questionOf("q-2"));
  await settleCard(publicChannel, {
    interactionId: "q-2",
    outcome: "accepted",
    answer: { text: "green" },
  });
  assert.equal(parseInteractionCard((await textsIn(open.root))[0]!)?.settlement?.text, "green");
});

test("without schemas, concurrent approvals show one at a time, in the order a typed reply answers them", async () => {
  const { as } = await startBoard();
  const { root, state } = await thread(as, "dev");
  const channel = contextOf(state);
  const both = viewWith([
    approvalOpened("approval-a", "a", "Delete the database?"),
    approvalOpened("approval-b", "b", "List the files?"),
  ]);
  assert.equal(nextPrompt(both)?.interactionId, "approval-a");
  for (const pending of interactions(both)) await showRequest(channel, pending);

  let texts = await textsIn(root);
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /Delete the database\?/);

  await showNextPrompt({}, { channel, view: both });
  assert.equal((await textsIn(root)).length, 1, "the first prompt is still the one that is open");

  const afterFirst = viewWith([
    approvalOpened("approval-a", "a", "Delete the database?"),
    approvalOpened("approval-b", "b", "List the files?"),
    settledFor("approval-a"),
  ]);
  assert.equal(nextPrompt(afterFirst)?.interactionId, "approval-b");
  await showNextPrompt({}, { channel, view: afterFirst });
  texts = await textsIn(root);
  assert.equal(texts.length, 2);
  assert.match(texts[1]!, /List the files\?/);

  await showNextPrompt({}, { channel, view: afterFirst });
  assert.equal((await textsIn(root)).length, 2, "a prompt that is already shown isn't shown twice");

  const done = viewWith([
    approvalOpened("approval-a", "a", "Delete the database?"),
    approvalOpened("approval-b", "b", "List the files?"),
    settledFor("approval-a"),
    settledFor("approval-b"),
  ]);
  await showNextPrompt({}, { channel, view: done });
  assert.equal(state.shownPromptId, undefined);
});

test("with schemas, every concurrent approval is shown as its own card", async () => {
  const { as } = await startBoard();
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
  const { root, state } = await thread(as, "dev");
  const channel = contextOf(state);
  const both = viewWith([
    approvalOpened("approval-a", "a", "Delete the database?"),
    approvalOpened("approval-b", "b", "List the files?"),
  ]);
  for (const pending of interactions(both)) await showRequest(channel, pending);
  assert.equal((await textsIn(root)).length, 2);
  assert.equal(state.shownPromptId, undefined);
});
