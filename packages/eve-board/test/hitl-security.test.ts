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
} from "../extension/lib/board-channel.ts";
import { createBoardClient } from "../extension/lib/client.ts";
import { ensureInteractionSchemas, parseInteractionCard } from "../extension/lib/hitl.ts";
import { compiledChannel, startBoard } from "./helpers.ts";

const settings = () => ({ profile: "helper" });
const client = () => createBoardClient(settings());

const contextOf = (state: BoardChannelState) =>
  compiledChannel(createBoardChannel(settings)).adapter.createAdapterContext({
    session: { id: "s-1" },
    state,
  });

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

  state.noSync = false;
  state.answeredNoSync = { "q-1": true };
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
  open.state.answeredNoSync = { "q-2": false };
  await settleCard(publicChannel, {
    interactionId: "q-2",
    outcome: "accepted",
    answer: { text: "green" },
  });
  assert.equal(parseInteractionCard((await textsIn(open.root))[0]!)?.settlement?.text, "green");
});

test("typed replies to prompts that have no card leave no answer record behind", async () => {
  const { as } = await startBoard();
  const { state } = await thread(as, "dev");
  const channel = contextOf(state);

  for (const interactionId of ["q-1", "q-2", "q-3"]) {
    state.answeredNoSync = { ...state.answeredNoSync, [interactionId]: true };
    await settleCard(channel, { interactionId, outcome: "accepted", answer: { text: "x" } });
  }

  assert.deepEqual(state.answeredNoSync, {});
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

test("with schemas, concurrent approvals show one card at a time, so a typed reply answers the one in view", async () => {
  const { as } = await startBoard();
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
  const { root, state } = await thread(as, "dev");
  const channel = contextOf(state);
  const both = viewWith([
    approvalOpened("approval-a", "a", "Delete the database?"),
    approvalOpened("approval-b", "b", "List the files?"),
  ]);
  for (const pending of interactions(both)) await showRequest(channel, pending);
  const [first] = await textsIn(root);
  assert.equal((await textsIn(root)).length, 1);
  assert.equal(parseInteractionCard(first!)?.title, "Delete the database?");
  assert.equal(state.shownPromptId, "approval-a");

  const afterFirst = viewWith([
    approvalOpened("approval-a", "a", "Delete the database?"),
    approvalOpened("approval-b", "b", "List the files?"),
    settledFor("approval-a"),
  ]);
  await showNextPrompt({}, { channel, view: afterFirst });
  const shown = await textsIn(root);
  assert.equal(shown.length, 2);
  assert.equal(parseInteractionCard(shown[1]!)?.title, "List the files?");
  assert.equal(state.shownPromptId, "approval-b");
});

const draftNames = (count: number) =>
  Array.from({ length: count }, (_, index) => `draft-skill-with-a-long-name-${String(index)}`);
const removalPrompt = (names: readonly string[]) =>
  `Delete skills ${names.map((name) => `"${name}"`).join(", ")} for everyone, with every version?\nThis cannot be undone.`;

async function shownFor(prompts: readonly string[]) {
  const { as } = await startBoard();
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
  const { root, state } = await thread(as, "dev");
  const view = viewWith(
    prompts.map((prompt, index) =>
      approvalOpened(`ap-${String(index)}`, index === 0 ? "a" : "b", prompt),
    ),
  );
  const channel = contextOf(state);
  for (const pending of interactions(view)) await showRequest(channel, pending);
  return { channel, root, state, texts: await textsIn(root) };
}

test("a removal approval that lists 40 long draft names shows every name in full, not as a clipped card", async () => {
  const names = draftNames(40);
  const prompt = removalPrompt(names);
  assert.ok(prompt.split("\n")[0]!.length > 300);
  const { texts } = await shownFor([prompt]);

  assert.deepEqual(
    texts.map((text) => parseInteractionCard(text)),
    texts.map(() => undefined),
  );
  const seen = texts.join("\n");
  for (const name of names) assert.ok(seen.includes(`"${name}"`), `${name} is shown in full`);
  assert.doesNotMatch(seen, /…/);
  assert.match(seen, /Reply in this thread to answer\./);
});

test("a prompt too long for one message goes out in chunks that together hold every name", async () => {
  const names = draftNames(500);
  const { texts } = await shownFor([removalPrompt(names)]);

  assert.ok(texts.length > 1);
  assert.deepEqual(
    texts.map((text) => parseInteractionCard(text)),
    texts.map(() => undefined),
  );
  const seen = texts.join("\n");
  for (const name of names) assert.ok(seen.includes(`"${name}"`), `${name} is shown in full`);
});

test("a short approval stays a card, and a long one in its batch waits and shows as text after it", async () => {
  const names = draftNames(40);
  const { channel, root, state, texts } = await shownFor([
    "Run the migration?",
    removalPrompt(names),
  ]);

  assert.equal(texts.length, 1, "only the first prompt, which a typed reply answers, is shown");
  assert.equal(parseInteractionCard(texts[0]!)?.title, "Run the migration?");

  const afterFirst = viewWith([
    approvalOpened("ap-0", "a", "Run the migration?"),
    approvalOpened("ap-1", "b", removalPrompt(names)),
    settledFor("ap-0"),
  ]);
  await showNextPrompt({}, { channel, view: afterFirst });
  const shown = await textsIn(root);
  assert.equal(shown.length, 2);
  assert.equal(parseInteractionCard(shown[1]!), undefined);
  for (const name of names) assert.ok(shown[1]!.includes(`"${name}"`));
  assert.equal(state.shownPromptId, "ap-1");
});

test("an oversized approval opened in a later batch waits while an earlier prompt is in view", async () => {
  const names = draftNames(40);
  const { as } = await startBoard();
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
  const { root, state } = await thread(as, "dev");
  const channel = contextOf(state);
  const [first] = interactions(viewWith([approvalOpened("ap-0", "a", "Run the migration?")]));
  await showRequest(channel, first!);

  const [later] = interactions(viewWith([approvalOpened("ap-1", "b", removalPrompt(names))]));
  await showRequest(channel, later!);

  const texts = await textsIn(root);
  assert.equal(
    texts.length,
    1,
    "the later oversized prompt is not posted while the first is shown",
  );
  assert.equal(parseInteractionCard(texts[0]!)?.title, "Run the migration?");
  assert.equal(state.shownPromptId, "ap-0");

  const afterFirst = viewWith([
    approvalOpened("ap-0", "a", "Run the migration?"),
    approvalOpened("ap-1", "b", removalPrompt(names)),
    settledFor("ap-0"),
  ]);
  await showNextPrompt({}, { channel, view: afterFirst });
  const shown = await textsIn(root);
  assert.equal(shown.length, 2);
  assert.equal(parseInteractionCard(shown[1]!), undefined);
  assert.equal(state.shownPromptId, "ap-1");
});

test("a title or description at the card limit is a card, and one character more is plain text", async () => {
  const at = async (title: string, description?: string) => {
    const prompt = description === undefined ? title : `${title}\n${description}`;
    return (await shownFor([prompt])).texts;
  };

  const [atTitle] = await at("t".repeat(300));
  assert.equal(parseInteractionCard(atTitle!)?.title, "t".repeat(300));
  const [overTitle] = await at("t".repeat(301));
  assert.equal(parseInteractionCard(overTitle!), undefined);
  assert.ok(overTitle!.includes("t".repeat(301)));

  const [atDescription] = await at("Run it?", "d".repeat(4_000));
  assert.equal(parseInteractionCard(atDescription!)?.description?.length, 4_000);
  const overDescription = await at("Run it?", "d".repeat(4_001));
  assert.equal(parseInteractionCard(overDescription[0]!), undefined);
  assert.ok(overDescription.join("\n").includes("d".repeat(4_001)));
});

interface DeliverAdapter {
  createAdapterContext(base: { state: BoardChannelState; session: unknown }): unknown;
  deliver(payload: unknown, ctx: unknown): Promise<unknown>;
}

const deliverAdapter = (adapter: unknown) => adapter as DeliverAdapter;

async function typedAnswerSettles(replyNoSync: boolean) {
  const { as } = await startBoard();
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
  const { root, state } = await thread(as, "dev");
  const channel = contextOf(state);
  await showRequest(channel, questionOf("q-1"));

  const adapter = deliverAdapter(compiledChannel(createBoardChannel(settings)).adapter);
  await adapter.deliver(
    {
      answerText: "the password is hunter2",
      message: "reply",
      state: { noSync: replyNoSync },
    },
    adapter.createAdapterContext({ session: { id: "s-1" }, state }),
  );
  await settleCard(channel, {
    interactionId: "q-1",
    outcome: "accepted",
    answer: { text: "the password is hunter2" },
    responder: { id: "bob" },
  });
  return parseInteractionCard((await textsIn(root))[0]!)?.settlement;
}

test("a public typed reply to a public question shows its answer and responder on the settled card", async () => {
  const settlement = await typedAnswerSettles(false);
  assert.deepEqual([settlement?.text, settlement?.answeredBy], ["the password is hunter2", "bob"]);
});

test("a Board-only typed reply to a public question stays off the settled card", async () => {
  const settlement = await typedAnswerSettles(true);
  assert.deepEqual([settlement?.text, settlement?.answeredBy], [undefined, undefined]);
});
