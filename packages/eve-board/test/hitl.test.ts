import assert from "node:assert/strict";
import { test } from "node:test";

import type { Interaction } from "eve/events";
import { SessionNotActiveError } from "eve/sessions";

import {
  boardSignIns,
  createBoardChannel,
  drainMatches,
  settleCard,
  showCard,
  type BoardChannelState,
} from "../extension/lib/board-channel.ts";
import { createBoardClient } from "../extension/lib/client.ts";
import {
  ensureInteractionSchemas,
  parseInteractionAnswer,
  parseInteractionCard,
  renderInteractionFallback,
  renderInteractionMessage,
  settleInteractionCard,
  type InteractionCard,
} from "../extension/lib/hitl.ts";
import { createWatch, DEFAULT_WATCH_CHANNEL } from "../extension/lib/watches.ts";
import { compiledChannel, recorder, startBoard } from "./helpers.ts";

const at = () => new Date().toISOString();
const settings = () => ({ profile: "helper" });
const client = () => createBoardClient(settings());

const approval: InteractionCard = {
  interactionId: "int-1",
  kind: "approval",
  status: "open",
  title: "Run the migration?",
  description: "It rewrites `users`.",
  options: [
    { id: "approve", label: "Approve", style: "primary" },
    { id: "deny", label: "Deny", style: "danger" },
  ],
};

async function registerSchemas(as: (p: string, path: string, body?: unknown) => Promise<any>) {
  await ensureInteractionSchemas({ createSchema: (input) => as("alice", "/schemas", input) });
}

const contextOf = (state: BoardChannelState) =>
  compiledChannel(createBoardChannel(settings)).adapter.createAdapterContext({
    session: { id: "s-1" },
    state,
  });

const request = (interactionId: string, body: Partial<Interaction["request"]>): Interaction => ({
  interactionId,
  turnId: "turn-1",
  stepIndex: 0,
  request: { kind: "approval", prompt: "Run the migration?", ...body },
  status: "open",
});

async function thread(as: (p: string, path: string, body?: unknown) => Promise<any>, name: string) {
  const root = (await as("alice", "/messages", { channel: name, text: "Deploy." })).message;
  const state: BoardChannelState = { channel: name, threadId: root.id };
  return { root, state };
}

const textsIn = async (root: { id: string }) =>
  (await client().thread(root.id)).replies.map((message) => message.text);

test("a card renders prose and a typed block that parse back, and a settled card carries no link", () => {
  const message = renderInteractionMessage(approval);
  assert.match(message, /^\*\*Run the migration\?\*\*/u);
  assert.match(message, /1\. Approve/u);
  assert.deepEqual(parseInteractionCard(message), approval);

  const signIn: InteractionCard = {
    interactionId: "int-2",
    kind: "sign-in",
    status: "open",
    title: "Authorization required for Kit",
    signIn: { provider: "kit", url: "https://kit.test/connect?code=secret" },
  };
  const settled = renderInteractionMessage(
    settleInteractionCard(signIn, { outcome: "completed", settledAt: at() }),
  );
  assert.doesNotMatch(settled, /secret/u);
  assert.equal(parseInteractionCard(settled)?.status, "settled");

  const tricky = renderInteractionMessage({ ...approval, title: "Run ```rm``` now?" });
  assert.equal(parseInteractionCard(tricky)?.title, "Run ```rm``` now?");
  assert.match(renderInteractionFallback(approval), /Reply in this thread to answer\.$/u);
});

test("an answer block parses, and prose or a malformed block is an ordinary message", () => {
  const block = (json: string) => `Approve\n\n\`\`\`json#eve-interaction-answer@1\n${json}\n\`\`\``;
  assert.deepEqual(
    parseInteractionAnswer(block('{"interactionId":"int-1","optionId":"approve"}')),
    {
      interactionId: "int-1",
      optionId: "approve",
    },
  );
  assert.deepEqual(parseInteractionAnswer(block('{"interactionId":"int-1","text":"later"}')), {
    interactionId: "int-1",
    text: "later",
  });
  for (const text of ["approve", block("{not json"), block('{"optionId":"approve"}')]) {
    assert.equal(parseInteractionAnswer(text), undefined);
  }
});

test("an approval posts as a typed card in its thread and settles in place with who answered", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  const { root, state } = await thread(as, "dev");
  const channel = contextOf(state);
  await showCard(channel, request("int-1", { options: approval.options }));

  const [open] = await textsIn(root);
  assert.equal(parseInteractionCard(open!)?.status, "open");
  assert.equal(parseInteractionCard(open!)?.title, "Run the migration?");

  state.answeredNoSync = { "int-1": false };
  await settleCard(channel, {
    interactionId: "int-1",
    outcome: "accepted",
    answer: { optionId: "approve" },
    responder: { id: "bob" },
  });
  const replies = await textsIn(root);
  assert.equal(replies.length, 1, "the card is edited in place, not reposted");
  const settled = parseInteractionCard(replies[0]!);
  assert.equal(settled?.status, "settled");
  assert.equal(settled?.settlement?.outcome, "approved");
  assert.equal(settled?.settlement?.optionId, "approve");
});

test("a board without the schemas gets the same prompt as plain text", async () => {
  const { as } = await startBoard();
  const { root, state } = await thread(as, "dev");
  await showCard(contextOf(state), request("int-2", { options: approval.options }));
  const [text] = await textsIn(root);
  assert.equal(parseInteractionCard(text!), undefined);
  assert.match(text!, /Run the migration\?/);
  assert.match(text!, /Reply in this thread to answer\./);
});

test("a sign-in link goes only to the person's private channel, and the thread card carries none", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  const { root, state } = await thread(as, "dev");
  const signIns = boardSignIns(contextOf(state), (principalId) => `private-${principalId}`);
  const signIn = {
    interactionId: "int-3",
    name: "github",
    displayName: "GitHub",
    url: "https://example.test/sign-in?token=secret",
    userCode: "WDJB-MJHT",
    instructions: "Enter WDJB-MJHT at the link.",
    principalId: "alice",
  } as never;

  const delivered = await signIns.deliverPrivately!(signIn);
  assert.equal(delivered, true);
  const messageId = await signIns.postStatus!(signIn, delivered);
  assert.ok(messageId);

  const [threadCard] = await textsIn(root);
  assert.doesNotMatch(threadCard!, /secret|WDJB-MJHT|Enter /);
  assert.equal(parseInteractionCard(threadCard!)?.signIn?.privateChannel, "private-alice");
  const privateMessages = (await as("alice", "/messages?channel=private-alice")).messages ?? [];
  assert.equal(privateMessages.length, 1);
  assert.match(privateMessages[0].text, /secret/);
  assert.match(privateMessages[0].text, /WDJB-MJHT/);

  const ended = signIns.formatEnded!(signIn, {
    interactionId: "int-3",
    outcome: "accepted",
  } as never);
  await signIns.settlePrivate!(signIn, ended);
  await signIns.edit!(messageId!, ended);
  const after = (await as("alice", "/messages?channel=private-alice")).messages ?? [];
  assert.equal(parseInteractionCard(after[0].text)?.status, "settled");
  assert.doesNotMatch(after[0].text, /secret/);
  assert.equal(parseInteractionCard((await textsIn(root))[0]!)?.status, "settled");
});

test("an async privateChannelFor still sends the sign-in link only to that channel", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  const { root, state } = await thread(as, "dev");
  const signIns = boardSignIns(contextOf(state), async (principalId) => `${principalId}/main`);
  const signIn = {
    interactionId: "int-3",
    name: "github",
    displayName: "GitHub",
    url: "https://example.test/sign-in?token=secret",
    userCode: "WDJB-MJHT",
    instructions: "Enter WDJB-MJHT at the link.",
    principalId: "alice",
  } as never;

  const delivered = await signIns.deliverPrivately!(signIn);
  assert.equal(delivered, true);
  await signIns.postStatus!(signIn, delivered);

  const [threadCard] = await textsIn(root);
  assert.doesNotMatch(threadCard!, /secret|WDJB-MJHT|Enter /);
  assert.equal(parseInteractionCard(threadCard!)?.signIn?.privateChannel, "alice/main");
  const privateMessages = (await as("alice", "/messages?channel=alice/main")).messages ?? [];
  assert.equal(privateMessages.length, 1);
  assert.match(privateMessages[0].text, /secret/);
});

test("a click answers through respond as the clicker, and typed text goes through send with the answer text", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  await createWatch({
    action: { type: "converse" },
    client: client(),
    id: "w-hitl01",
    instructions: "Help.",
    tail: "dev",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const { deliveries, from } = recorder();
  const wake = async (until: number) => {
    for (let pull = 0; pull < 6 && deliveries.length < until; pull += 1) {
      await drainMatches({ from, settings: settings(), wait: 25 });
    }
  };
  const root = (await as("alice", "/messages", { channel: "dev", text: "Deploy it." })).message;
  await wake(1);

  const click =
    '```json#eve-interaction-answer@1\n{"interactionId":"int-1","optionId":"approve"}\n```';
  await as("bob", "/messages", { re: root.id, text: `Approve\n\n${click}` });
  await wake(2);
  await as("bob", "/messages", { re: root.id, text: "ship it" });
  await wake(3);

  const [, answer, typed] = deliveries;
  assert.equal(answer!.via, "respond");
  assert.deepEqual(answer!.message, [{ interactionId: "int-1", optionId: "approve" }]);
  assert.equal(answer!.options.auth?.principalId, typed!.options.auth?.principalId);
  assert.notEqual(answer!.options.auth?.principalId, deliveries[0]!.options.auth?.principalId);
  assert.equal("answerText" in answer!.options, false);
  assert.equal(typed!.via, "send");
  assert.equal((typed!.options as { answerText?: string }).answerText, "ship it");
  assert.equal(deliveries[0]!.via, "send");
});

test("an answer that carries both an option and text delivers both, and a text-only answer still delivers its text", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  await createWatch({
    action: { type: "converse" },
    client: client(),
    id: "w-hitl02",
    instructions: "Help.",
    tail: "dev",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const { deliveries, from } = recorder();
  const wake = async (until: number) => {
    for (let pull = 0; pull < 6 && deliveries.length < until; pull += 1) {
      await drainMatches({ from, settings: settings(), wait: 25 });
    }
  };
  const root = (await as("alice", "/messages", { channel: "dev", text: "Deploy it." })).message;
  await wake(1);

  const answerBlock = (body: string) => `\`\`\`json#eve-interaction-answer@1\n${body}\n\`\`\``;
  await as("bob", "/messages", {
    re: root.id,
    text: `Deny\n\n${answerBlock('{"interactionId":"int-1","optionId":"deny","text":"too risky on a Friday"}')}`,
  });
  await wake(2);
  await as("bob", "/messages", {
    re: root.id,
    text: `Reason\n\n${answerBlock('{"interactionId":"int-2","text":"use staging"}')}`,
  });
  await wake(3);

  const [, both, textOnly] = deliveries;
  assert.equal(both!.via, "respond");
  assert.deepEqual(both!.message, [
    { interactionId: "int-1", optionId: "deny", text: "too risky on a Friday" },
  ]);
  assert.equal(textOnly!.via, "respond");
  assert.deepEqual(textOnly!.message, [{ interactionId: "int-2", text: "use staging" }]);
});

test("when the private channel can't be reached, the thread says what to do and still hides the challenge", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  const { root, state } = await thread(as, "dev");
  const signIns = boardSignIns(contextOf(state), () => undefined);
  const signIn = {
    interactionId: "int-4",
    name: "github",
    displayName: "GitHub",
    url: "https://example.test/sign-in?token=secret",
    userCode: "WDJB-MJHT",
    instructions: "Enter WDJB-MJHT at the link.",
    principalId: "alice",
  } as never;

  const delivered = await signIns.deliverPrivately!(signIn);
  assert.equal(delivered, false);
  await signIns.postStatus!(signIn, delivered);
  const [text] = await textsIn(root);
  assert.doesNotMatch(text!, /secret|WDJB-MJHT|Enter /);
  assert.match(text!, /direct message with this agent/);
});

test("on a board without the schemas, a sign-in is announced and completed as plain text", async () => {
  const { as } = await startBoard();
  const { root, state } = await thread(as, "dev");
  const signIns = boardSignIns(contextOf(state), (principalId) => `private-${principalId}`);
  const signIn = {
    interactionId: "int-5",
    name: "github",
    displayName: "GitHub",
    url: "https://example.test/sign-in?token=secret",
    principalId: "alice",
  } as never;

  const delivered = await signIns.deliverPrivately!(signIn);
  assert.equal(await signIns.postStatus!(signIn, delivered), undefined);
  await signIns.post(
    signIns.formatEnded!(signIn, { interactionId: "int-5", outcome: "accepted" } as never),
  );

  const texts = await textsIn(root);
  assert.equal(texts.length, 2);
  for (const text of texts) {
    assert.equal(parseInteractionCard(text), undefined);
    assert.doesNotMatch(text, /secret/);
  }
  assert.match(texts[0]!, /Authorization required for GitHub/);
  assert.doesNotMatch(texts[0]!, /Reply in this thread/);
  assert.match(texts[1]!, /Connected\./);
  assert.doesNotMatch(texts[1]!, /Reply in this thread/);
});

test("a click on a prompt whose session ended is reported in the thread, not retried", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  await createWatch({
    action: { type: "converse" },
    client: client(),
    id: "w-hitl02",
    instructions: "Help.",
    tail: "dev",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const { deliveries, from } = recorder(new SessionNotActiveError());
  const root = (await as("alice", "/messages", { channel: "dev", text: "Deploy it." })).message;
  const click =
    '```json#eve-interaction-answer@1\n{"interactionId":"int-1","optionId":"approve"}\n```';
  await as("bob", "/messages", { re: root.id, text: `Approve\n\n${click}` });
  for (let pull = 0; pull < 6 && deliveries.length < 2; pull += 1) {
    await drainMatches({ from, settings: settings(), wait: 25 });
  }

  assert.deepEqual(
    deliveries.map((delivery) => delivery.via),
    ["send", "respond"],
  );
  const replies = await textsIn(root);
  assert.ok(replies.some((text) => /no longer open/.test(text)));
});

test("registering the schemas twice is accepted, so setup can run on every deploy", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  await registerSchemas(as);
  const { root, state } = await thread(as, "dev");
  await showCard(contextOf(state), request("int-6", { options: approval.options }));
  assert.equal(parseInteractionCard((await textsIn(root))[0]!)?.status, "open");
});

test("a Board-only answer to a synced card makes the turn private without changing who it runs as", async () => {
  const { as } = await startBoard();
  await registerSchemas(as);
  await createWatch({
    action: { type: "converse" },
    client: client(),
    id: "w-hitl02",
    instructions: "Help.",
    tail: "dev",
    watchChannel: DEFAULT_WATCH_CHANNEL,
  });
  const { deliveries, from } = recorder();
  const root = (await as("alice", "/messages", { channel: "dev", text: "Ask me." })).message;
  const click = (text: string) =>
    `\`\`\`json#eve-interaction-answer@1\n${JSON.stringify({ interactionId: "int-1", text })}\n\`\`\``;
  await as("bob", "/messages", {
    noSync: true,
    re: root.id,
    text: click("the password is hunter2"),
  });
  for (let pull = 0; pull < 6 && deliveries.length < 2; pull += 1) {
    await drainMatches({ from, settings: settings(), wait: 25 });
  }
  const answer = deliveries.find((delivery) => delivery.via === "respond")!;
  const answerState = (answer.options as { state?: BoardChannelState }).state;
  assert.equal(answerState?.noSync, true);
  assert.equal(answerState?.principal, undefined);

  const state: BoardChannelState = { channel: "dev", threadId: root.id, noSync: false };
  const channel = contextOf(state);
  await showCard(channel, request("int-1", { allowFreeform: true, kind: "question" }));
  const compiled = compiledChannel(createBoardChannel(settings));
  await compiled.adapter.deliver(
    { answers: [{ interactionId: "int-1", text: "x" }] as never, state: answerState },
    { state },
  );
  assert.equal(state.noSync, true);
  await settleCard(channel, {
    interactionId: "int-1",
    outcome: "accepted",
    answer: { text: "the password is hunter2" },
    responder: { id: "bob" },
  });
  const card = (await client().thread(root.id)).replies.find(
    (message) => parseInteractionCard(message.text) !== undefined,
  );
  assert.doesNotMatch(card!.text, /hunter2/);
  assert.equal(parseInteractionCard(card!.text)?.settlement?.text, undefined);

  await compiled.adapter.deliver(
    { answers: [{ interactionId: "int-2", text: "y" }] as never, state: { noSync: false } },
    { state },
  );
  assert.equal(state.noSync, true, "a synced answer never makes a private turn public");
});
