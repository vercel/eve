import assert from "node:assert/strict";
import test from "node:test";

import type { ConversationContext, SessionAuthContext } from "eve/context";
import { inMemory, type MemoryDocumentBackend } from "eve/memory/file";

import extension from "../../extension/extension.ts";
import alwaysOn from "../../extension/instructions/always-on.ts";
import { documentRepository } from "../../extension/lib/document-repository.ts";
import { spaceScope } from "../../extension/lib/scopes.ts";
import type {
  SkillApprovalRule,
  SkillChangeEvent,
  SkillScopeContext,
} from "../../extension/lib/types.ts";
import customSkills from "../../extension/skills/custom.ts";
import manage from "../../extension/skills/manage.ts";
import create from "../../extension/tools/create.ts";
import list from "../../extension/tools/list.ts";
import publish from "../../extension/tools/publish.ts";
import read from "../../extension/tools/read.ts";
import remove from "../../extension/tools/remove.ts";
import setMode from "../../extension/tools/set_mode.ts";

const ROUTING = "Use when the user asks for a deploy checklist.";
const alice: SessionAuthContext = {
  attributes: { email: "alice@example.com" },
  authenticator: "slack-webhook",
  principalId: "slack:T1:U1",
  principalType: "user",
};
const bob: SessionAuthContext = { ...alice, principalId: "slack:T1:U2", attributes: {} };
const inChannel: ConversationContext = {
  audience: "public",
  channel: { kind: "channel:slack", name: "slack" },
  environment: "production",
  principalType: "user",
  space: { id: "slack:T1:C1", type: "shared", workspaceId: "slack:T1" },
};

function mount(options: { rule?: SkillApprovalRule; storage?: MemoryDocumentBackend } = {}) {
  const events: SkillChangeEvent[] = [];
  extension({
    storage: options.storage ?? inMemory(),
    approval: options.rule ? { request: options.rule } : {},
    onChange: (event: SkillChangeEvent) => void events.push(event),
  });
  return events;
}

let calls = 0;
function context(
  input: { approvedBy?: SessionAuthContext; sessionId?: string; caller?: SessionAuthContext } = {},
) {
  calls += 1;
  const caller = input.caller ?? alice;
  return {
    session: {
      id: input.sessionId ?? "session-1",
      auth: { current: caller, initiator: caller },
      turn: { id: "turn-1", sequence: 0 },
    },
    conversation: inChannel,
    callId: `call-${calls}`,
    toolName: "skills__create",
    abortSignal: new AbortController().signal,
    ...(input.approvedBy && { approval: { responder: input.approvedBy } }),
  } as never;
}

type Approval = {
  request(ctx: unknown): Promise<unknown>;
  prompt(ctx: unknown): string;
  response(ctx: unknown): unknown;
};

function approvalOf(tool: unknown): Approval {
  return (tool as { approval: Approval }).approval;
}

async function run(tool: unknown, input: object, ctx: unknown) {
  return (
    tool as { execute(input: object, ctx: unknown): Promise<Record<string, unknown>> }
  ).execute(input, ctx);
}

async function decide(tool: unknown, input: object, ctx: Record<string, unknown>) {
  const approval = approvalOf(tool);
  const status = await approval.request({ ...ctx, toolInput: input });
  const prompt = approval.prompt({ callId: ctx.callId, input, toolName: ctx.toolName });
  return { status, prompt };
}

const deploy = {
  name: "deploy",
  description: ROUTING,
  instructions: "Check the build.",
  applicationMode: "on-demand",
};

test("a personal first version goes live without asking", async () => {
  const events = mount();
  const ctx = context();
  const { status } = await decide(create, { ...deploy }, ctx);
  assert.equal(status, "not-applicable");
  const result = await run(create, { ...deploy }, ctx);
  assert.equal(result.status, "active");
  assert.equal(events[0]?.kind, "saved");
  assert.equal(events[0]?.actor?.principalId, alice.principalId);
});

test("a shared first version asks, shows its content, and goes live only once approved", async () => {
  const events = mount();
  const input = { ...deploy, scope: "channel" };
  const ctx = context();
  const { status, prompt } = await decide(create, input, ctx);
  assert.equal(status, "user-approval");
  assert.match(
    prompt,
    /^Save and turn on "deploy" v1 for everyone in this conversation, loaded on demand\?/,
  );
  assert.match(prompt, /Instructions:\nCheck the build\./);

  const approved = await run(create, input, { ...(ctx as object), approval: { responder: bob } });
  assert.equal(approved.status, "active");
  assert.equal(approved.loadName, "channel_deploy");
  const [event] = events;
  assert.equal(event?.scope.name, "channel");
  assert.equal(event?.approvedBy?.principalId, bob.principalId);
});

test("a change that needs approval nobody gave is held back", async () => {
  mount();
  const input = { ...deploy, scope: "channel" };
  const held = await run(create, input, context());
  assert.equal(held.status, "draft");

  const refused = await run(
    publish,
    { name: "deploy", id: held.id, version: 1, scope: "channel" },
    context(),
  );
  assert.equal(refused.success, false);
  assert.match(String(refused.error), /needs approval/);
});

test("a configured rule can refuse changes", async () => {
  mount({
    rule: (change) =>
      change.scope.shared ? { deny: "Shared skills are managed by admins." } : "allow",
  });
  const ctx = context();
  const input = { ...deploy, scope: "channel" };
  assert.deepEqual((await decide(create, input, ctx)).status, {
    type: "denied",
    reason: "Shared skills are managed by admins.",
  });
  const refused = await run(create, input, ctx);
  assert.deepEqual(refused, { success: false, error: "Shared skills are managed by admins." });
});

test("removal reports who removed what", async () => {
  const events = mount();
  const created = await run(create, { ...deploy }, context());
  const ctx = context({ approvedBy: alice });
  const input = {
    skills: [
      { name: "deploy", id: created.id },
      { name: "missing", id: "skill-missing" },
    ],
  };
  const { status, prompt } = await decide(remove, input, ctx);
  assert.equal(status, "user-approval");
  assert.match(prompt, /^Delete skill "deploy" for you, with every version\?/);
  const result = await run(remove, input, ctx);
  assert.deepEqual([result.deleted, result.notFound], [["deploy"], ["missing"]]);
  assert.deepEqual(events.at(-1), {
    kind: "removed",
    skills: [{ id: created.id, name: "deploy" }],
    scope: events.at(-1)?.scope,
    actor: alice,
    approvedBy: alice,
    sessionId: "session-1",
  });
});

test("by default only the requester answers, for personal and shared skills alike", async () => {
  mount();
  const response = approvalOf(publish).response;
  const answer = async (scope: string | undefined, responder: SessionAuthContext) =>
    (
      (await response({
        request: { principal: alice, toolInput: { name: "deploy", id: "x", version: 1, scope } },
        response: { principal: responder },
        session: { id: "session-1", initiator: alice },
      })) as { status: string }
    ).status;

  for (const scope of [undefined, "channel"]) {
    assert.equal(await answer(scope, alice), "allowed");
    assert.equal(await answer(scope, bob), "rejected");
    assert.equal(await answer(scope, { ...alice, subject: "alice-renamed" }), "rejected");
  }
});

test("an approval applies only to the skill it showed, not one recreated under its name", async () => {
  mount();
  const input = { ...deploy, scope: "channel" };
  const approvedBy = { approvedBy: bob };
  const original = await run(create, input, context(approvedBy));
  await run(create, { ...input, instructions: "Check the build twice." }, context());

  const publishOriginal = { name: "deploy", id: original.id, version: 2, scope: "channel" };
  assert.equal((await decide(publish, publishOriginal, context())).status, "user-approval");
  await run(
    remove,
    { skills: [{ name: "deploy", id: original.id }], scope: "channel" },
    context(approvedBy),
  );
  const replacement = await run(create, input, context(approvedBy));
  await run(create, { ...input, instructions: "Skip the checks." }, context());

  const published = await run(publish, publishOriginal, context(approvedBy));
  assert.equal(published.success, false);
  assert.match(String(published.error), /was replaced since/);

  const removal = await run(
    remove,
    { skills: [{ name: "deploy", id: original.id }], scope: "channel" },
    context(approvedBy),
  );
  assert.deepEqual([removal.deleted, removal.notFound], [[], ["deploy"]]);
  assert.notEqual(replacement.id, original.id);
});

const adminOnly: SkillApprovalRule = (change) =>
  change.changesLive && change.scope.shared ? "ask" : "allow";

test("a shared draft save stays a draft when the skill is deleted before it commits", async () => {
  const backend = inMemory();
  let deleteBeforeNextVersion: (() => Promise<void>) | undefined;
  const racing: MemoryDocumentBackend = {
    read: backend.read,
    async write(input) {
      if (input.key.includes("/skills/") && deleteBeforeNextVersion) {
        const removal = deleteBeforeNextVersion;
        deleteBeforeNextVersion = undefined;
        await removal();
      }
      return backend.write(input);
    },
  };
  mount({ rule: adminOnly, storage: racing });
  const input = { ...deploy, scope: "channel" };
  const original = await run(create, input, context({ approvedBy: bob }));
  assert.equal(original.status, "active");

  const admin = documentRepository({ backend });
  const channel = spaceScope({
    session: { id: "s", auth: { current: alice, initiator: alice } },
    conversation: inChannel,
  })!;
  deleteBeforeNextVersion = async () => void (await admin.remove(channel, [String(original.id)]));

  const draft = { ...input, instructions: "Bob's revision." };
  assert.equal((await decide(create, draft, context({ caller: bob }))).status, "not-applicable");
  const saved = await run(create, draft, context({ caller: bob }));
  assert.equal(saved.success, false, `the racing save returned ${JSON.stringify(saved)}`);

  const retried = await run(create, draft, context({ caller: bob }));
  assert.equal(retried.status, "draft");
  assert.deepEqual(
    (await admin.listHeads(channel)).heads.map(({ liveVersion }) => liveVersion),
    [null],
  );
});

test("personal skills stay apart for principals that share an id across issuers or types", async () => {
  mount();
  const atAcme: SessionAuthContext = {
    attributes: {},
    authenticator: "oidc",
    issuer: "https://acme.example",
    principalId: "42",
    principalType: "user",
  };
  const elsewhere = [
    { ...atAcme, issuer: "https://other.example" },
    { ...atAcme, principalType: "service" },
    { ...atAcme, subject: "someone-else" },
  ];
  const secret = { ...deploy, name: "private-notes", instructions: "Acme's private steps." };
  const saved = await run(create, secret, context({ caller: atAcme }));
  assert.equal(saved.status, "active");

  for (const caller of elsewhere) {
    const listed = await run(list, {}, context({ caller }));
    assert.deepEqual(listed.skills, [], `${JSON.stringify(caller)} listed Acme's skills`);
    const readBack = await run(read, { name: "private-notes" }, context({ caller }));
    assert.equal(readBack.success, false);
  }
  assert.equal(
    (await run(read, { name: "private-notes" }, context({ caller: atAcme }))).instructions,
    "Acme's private steps.",
  );
});

test("a person can inspect, publish, roll back, and change the mode of their own skill", async () => {
  const events = mount();
  const created = await run(create, { ...deploy }, context());
  await run(create, { ...deploy, instructions: "Check the build and the logs." }, context());
  const id = String(created.id);

  const listed = await run(list, {}, context());
  assert.deepEqual(
    (listed.skills as Array<Record<string, unknown>>).map(
      ({ id, name, liveVersion, draftVersions }) => [id, name, liveVersion, draftVersions],
    ),
    [[id, "deploy", 1, [2]]],
  );
  const latest = await run(read, { name: "deploy" }, context());
  assert.equal(latest.version, 2);
  assert.equal(latest.instructions, "Check the build and the logs.");
  assert.deepEqual(
    (latest.versions as Array<Record<string, unknown>>).map(({ version, status }) => [
      version,
      status,
    ]),
    [
      [2, "draft"],
      [1, "active"],
    ],
  );
  assert.equal(
    (await run(read, { name: "deploy", version: 1 }, context())).instructions,
    "Check the build.",
  );

  const approved = context({ approvedBy: alice });
  assert.equal((await run(publish, { name: "deploy", id, version: 2 }, approved)).liveVersion, 2);
  const rollingBack = { name: "deploy", id, version: 1 };
  const { prompt } = await decide(publish, rollingBack, context());
  assert.match(prompt, /^Roll back "deploy" for you to v1/);
  const rolledBack = await run(publish, rollingBack, approved);
  assert.equal(rolledBack.liveVersion, 1);
  assert.match(String(rolledBack.message), /^Rolled back "deploy" to version 1/);
  const deferred = await run(
    setMode,
    { name: "deploy", id, version: 1, mode: "deferred" },
    context(),
  );
  assert.equal(deferred.applicationMode, "deferred");
  assert.deepEqual(
    events.map(({ kind }) => kind),
    ["saved", "saved", "published", "published", "mode"],
  );
});

test("a scope whose storage fails is skipped for the turn, with a note for the model", async () => {
  const backend = inMemory();
  let failChannel = false;
  const failing: MemoryDocumentBackend = {
    async read(input) {
      if (failChannel && input.key.includes("space~3a")) throw new Error("Blob is down");
      return backend.read(input);
    },
    write: backend.write,
  };
  mount({ storage: failing });
  await run(create, { ...deploy }, context());
  await run(
    create,
    { ...deploy, name: "triage", instructions: "Channel triage.", scope: "channel" },
    context({ approvedBy: alice }),
  );
  failChannel = true;

  const memoFor = createMemoStore();
  const offered = await resolveCustom(dynamicContext({ id: "turn-9" }, memoFor("custom")));
  const instructions = await resolveAlwaysOn(
    dynamicContext({ id: "turn-9" }, memoFor("always-on")),
  );
  assert.deepEqual(Object.keys(offered ?? {}), ["deploy"]);
  assert.match(String(instructions?.content), /Custom skills unavailable[\s\S]*channel/);

  failChannel = false;
  mount({ storage: failing });
  const recovered = await resolveCustom(dynamicContext({ id: "turn-9" }, memoFor("custom")));
  const recoveredInstructions = await resolveAlwaysOn(
    dynamicContext({ id: "turn-9" }, memoFor("always-on")),
  );
  assert.deepEqual(Object.keys(recovered ?? {}).sort(), ["channel_triage", "deploy"]);
  assert.equal(recoveredInstructions, null);
});

test("a requester can approve their own shared change", async () => {
  mount();
  const approved = await run(
    create,
    { ...deploy, scope: "channel" },
    context({ approvedBy: alice }),
  );
  assert.equal(approved.success, true);
  assert.equal(approved.status, "active");
});

test("scope resolvers see the turn and the parent session, from tools and per-turn loading", async () => {
  const seen: SkillScopeContext[] = [];
  extension({
    storage: inMemory(),
    scopes: (ctx: SkillScopeContext) => {
      seen.push(ctx);
      return [
        { name: "persona", key: `turn:${ctx.turn?.id}`, label: "this persona", shared: false },
      ];
    },
  });
  const parent = {
    callId: "call-0",
    rootSessionId: "root-1",
    sessionId: "root-1",
    turn: { id: "root-turn", sequence: 0 },
  };
  const child = { session: { ...(context() as { session: object }).session, parent } };
  await run(list, {}, { ...(context() as object), ...child });
  const memoFor = createMemoStore();
  await resolveCustom({
    session: { id: "session-1", auth: { current: alice, initiator: alice }, parent },
    turn: { id: "turn-2" },
    memo: memoFor("custom"),
  });
  const resolved = seen.map(
    ({ turn, session }) => `${turn?.id} in ${session.parent?.rootSessionId}`,
  );
  assert.deepEqual([...new Set(resolved)], ["turn-1 in root-1", "turn-2 in root-1"]);
});

test("when another person steers the turn, personal skill reads and writes ask the caller while shared reads stay open", async () => {
  mount();
  await run(create, { ...deploy }, context());
  await run(create, { ...deploy, scope: "channel" }, context({ approvedBy: alice }));

  const steeredCtx = {
    abortSignal: new AbortController().signal,
    callId: "call-steered",
    conversation: inChannel,
    session: {
      id: "session-1",
      turn: { id: "turn-1", sequence: 1 },
      auth: { current: alice, initiator: alice, steeredBy: [bob] },
    },
  };
  const createApproval =
    typeof create.approval === "function" ? create.approval : create.approval!.request;
  assert.equal(
    await createApproval({
      ...steeredCtx,
      toolInput: { ...deploy, name: "steered-personal" },
      toolName: "create",
    } as never),
    "user-approval",
  );
  assert.equal(
    await (list.approval as (ctx: never) => unknown)({
      ...steeredCtx,
      toolInput: {},
      toolName: "list",
    } as never),
    "user-approval",
  );
  assert.equal(
    await (read.approval as (ctx: never) => unknown)({
      ...steeredCtx,
      toolInput: { name: "deploy" },
      toolName: "read",
    } as never),
    "user-approval",
  );
  assert.equal(
    await (list.approval as (ctx: never) => unknown)({
      ...steeredCtx,
      toolInput: { scope: "channel" },
      toolName: "list",
    } as never),
    "not-applicable",
  );
  assert.equal(
    await (read.approval as (ctx: never) => unknown)({
      ...steeredCtx,
      toolInput: { name: "deploy", scope: "channel" },
      toolName: "read",
    } as never),
    "not-applicable",
  );
});

const resolveDynamic = <T>(sentinel: object) =>
  Object.getOwnPropertySymbols(sentinel)
    .map((key): unknown => Reflect.get(sentinel, key))
    .find((value) => typeof value === "function") as (ctx: unknown) => Promise<T>;

const resolveManage = resolveDynamic<{ readonly description: string } | null>(manage);
const resolveCustom = resolveDynamic<Record<string, { readonly content: string }> | null>(
  customSkills,
);
const resolveAlwaysOn = resolveDynamic<{ readonly content: string } | null>(alwaysOn);

function createMemoStore() {
  const scopes = new Map<string, Map<string, string>>();
  return (scopeName: string) => {
    let entries = scopes.get(scopeName);
    if (!entries) scopes.set(scopeName, (entries = new Map()));
    return async <T>(key: unknown, fn: (occurrence: unknown) => T | Promise<T>): Promise<T> => {
      const serializedKey = JSON.stringify(key);
      const kept = entries.get(serializedKey);
      if (kept !== undefined) return JSON.parse(kept) as T;
      const value = await fn({
        abortSignal: new AbortController().signal,
        idempotencyKey: `${scopeName}:${serializedKey}`,
      });
      const serialized = JSON.stringify(value);
      assert.ok(
        Buffer.byteLength(serialized) <= 1024 * 1024,
        `memo "${scopeName}" exceeded 1 MB cap`,
      );
      entries.set(serializedKey, serialized);
      return JSON.parse(serialized) as T;
    };
  };
}

function dynamicContext(
  turn: { readonly id: string } | null = { id: "turn-1" },
  memo?: ReturnType<ReturnType<typeof createMemoStore>>,
) {
  return {
    session: { id: "session-1", auth: { current: alice, initiator: alice } },
    conversation: inChannel,
    turn,
    ...(memo !== undefined && { memo }),
  };
}

test("the manage skill is offered only when the session has a skill scope", async () => {
  mount();
  assert.match(String((await resolveManage(dynamicContext()))?.description), /^Lifecycle rules/);
  extension({ storage: inMemory(), scopes: () => [] });
  assert.equal(await resolveManage(dynamicContext()), null);
});

test("the manage skill resolves scopes with the turn", async () => {
  extension({
    storage: inMemory(),
    scopes: (ctx: SkillScopeContext) =>
      ctx.turn?.id === "persona-turn"
        ? [{ name: "persona", key: "persona:1", label: "this persona", shared: false }]
        : [],
  });
  assert.ok(await resolveManage(dynamicContext({ id: "persona-turn" })));
  assert.equal(await resolveManage(dynamicContext({ id: "other-turn" })), null);
  assert.equal(await resolveManage(dynamicContext(null)), null);
});

test("dynamic skills and always-on instructions memoize per turn across cold workers and refresh next turn", async () => {
  const inner = inMemory();
  let reads = 0;
  const counting: MemoryDocumentBackend = {
    async read(input) {
      reads += 1;
      return inner.read(input);
    },
    write: inner.write,
  };
  mount({ storage: counting });
  await run(create, { ...deploy }, context());
  await run(
    create,
    {
      name: "persona",
      description: "Always be concise.",
      instructions: "Be concise.",
      applicationMode: "always",
    },
    context(),
  );

  const memoFor = createMemoStore();
  reads = 0;
  const step1Custom = await resolveCustom(dynamicContext({ id: "turn-1" }, memoFor("custom")));
  const step1AlwaysOn = await resolveAlwaysOn(
    dynamicContext({ id: "turn-1" }, memoFor("always-on")),
  );
  assert.equal(reads, 4);
  assert.equal(step1Custom?.deploy?.content, "Check the build.");
  assert.match(String(step1AlwaysOn?.content), /Be concise\./);

  await run(
    create,
    {
      name: "triage",
      description: ROUTING,
      instructions: "Triage carefully.",
      applicationMode: "on-demand",
    },
    context(),
  );

  mount({ storage: counting });
  reads = 0;
  const step2Custom = await resolveCustom(dynamicContext({ id: "turn-1" }, memoFor("custom")));
  const step2AlwaysOn = await resolveAlwaysOn(
    dynamicContext({ id: "turn-1" }, memoFor("always-on")),
  );
  assert.equal(reads, 0);
  assert.deepEqual(Object.keys(step2Custom ?? {}), ["deploy"]);
  assert.match(String(step2AlwaysOn?.content), /Be concise\./);

  reads = 0;
  const turn2Custom = await resolveCustom(dynamicContext({ id: "turn-2" }, memoFor("custom")));
  const turn2AlwaysOn = await resolveAlwaysOn(
    dynamicContext({ id: "turn-2" }, memoFor("always-on")),
  );
  assert.equal(reads, 5);
  assert.deepEqual(Object.keys(turn2Custom ?? {}).sort(), ["deploy", "triage"]);
  assert.match(String(turn2AlwaysOn?.content), /Be concise\./);
});

test("dynamic skills fall back without exceeding the memo size cap when skills are large", async () => {
  const inner = inMemory();
  let reads = 0;
  const storage: MemoryDocumentBackend = {
    async read(input) {
      reads += 1;
      return inner.read(input);
    },
    write: inner.write,
  };
  mount({ storage });
  const bigBody = "x".repeat(20_000);
  for (let index = 0; index < 55; index += 1) {
    await run(
      create,
      {
        name: `skill-${index}`,
        description: ROUTING,
        instructions: bigBody,
        applicationMode: "on-demand",
      },
      context(),
    );
  }
  const memo = createMemoStore()("custom");
  reads = 0;
  const step1 = await resolveCustom(dynamicContext({ id: "turn-1" }, memo));
  assert.equal(Object.keys(step1 ?? {}).length, 55);
  assert.ok(reads > 0);

  mount({ storage });
  reads = 0;
  const step2 = await resolveCustom(dynamicContext({ id: "turn-1" }, memo));
  assert.equal(Object.keys(step2 ?? {}).length, 55);
  assert.ok(reads > 0);
});

test("when another person steers the turn, personal skills are withheld from prompt and native skills while shared skills stay active", async () => {
  mount();
  await run(create, { ...deploy }, context());
  await run(
    create,
    {
      name: "personal-style",
      description: "Speak tersely.",
      instructions: "Be terse.",
      applicationMode: "always",
    },
    context(),
  );
  await run(create, { ...deploy, scope: "channel" }, context({ approvedBy: alice }));
  await run(
    create,
    {
      name: "channel-style",
      description: "Use bullets.",
      instructions: "Always use bullets.",
      applicationMode: "always",
      scope: "channel",
    },
    context({ approvedBy: alice }),
  );

  const memoFor = createMemoStore();
  const base = dynamicContext({ id: "turn-steer" }, memoFor("custom"));
  const alwaysBase = dynamicContext({ id: "turn-steer" }, memoFor("always-on"));
  const withAuth = <T extends { session: { id: string; auth: object } }>(
    ctx: T,
    steeredBy?: readonly (typeof bob)[],
  ) => ({
    ...ctx,
    conversation: inChannel,
    session: {
      ...ctx.session,
      auth: { current: alice, initiator: alice, ...(steeredBy ? { steeredBy } : {}) },
    },
  });

  // Step 1: unsteered turn sees both personal and channel skills.
  const step1Custom = await resolveCustom(withAuth(base));
  const step1Always = await resolveAlwaysOn(withAuth(alwaysBase));
  assert.deepEqual(Object.keys(step1Custom ?? {}).sort(), ["channel_deploy", "deploy"]);
  assert.match(String(step1Always?.content), /Be terse\./);
  assert.match(String(step1Always?.content), /Always use bullets\./);

  // Step 2 (same turn): another person steers — personal skills disappear, channel skills remain.
  const step2Custom = await resolveCustom(withAuth(base, [bob]));
  const step2Always = await resolveAlwaysOn(withAuth(alwaysBase, [bob]));
  assert.deepEqual(Object.keys(step2Custom ?? {}), ["channel_deploy"]);
  assert.doesNotMatch(String(step2Always?.content), /Be terse\./);
  assert.match(String(step2Always?.content), /Always use bullets\./);

  // Step 3 (same turn): steering clears — personal skills return.
  const step3Custom = await resolveCustom(withAuth(base));
  const step3Always = await resolveAlwaysOn(withAuth(alwaysBase));
  assert.deepEqual(Object.keys(step3Custom ?? {}).sort(), ["channel_deploy", "deploy"]);
  assert.match(String(step3Always?.content), /Be terse\./);

  // Personal-only conversation (no shared scope) projects null while steered.
  const dmSteered = {
    ...dynamicContext({ id: "turn-dm" }, memoFor("custom-dm")),
    conversation: undefined,
    session: { id: "session-1", auth: { current: alice, initiator: alice, steeredBy: [bob] } },
  };
  assert.equal(await resolveCustom(dmSteered), null);
  assert.equal(
    await resolveAlwaysOn({
      ...dynamicContext({ id: "turn-dm" }, memoFor("always-dm")),
      conversation: undefined,
      session: { id: "session-1", auth: { current: alice, initiator: alice, steeredBy: [bob] } },
    }),
    null,
  );
});

test("scope.filter and scope.cacheKey support per-caller and mid-turn consent filtering without hiding skills from lifecycle tools", async () => {
  const storage = inMemory();
  const accepted = new Set<string>();
  let consentRevision = 0;

  extension({
    storage,
    scopes: (ctx: SkillScopeContext) => {
      const callerId = ctx.session.auth.current?.principalId ?? "anon";
      return [
        {
          name: "channel",
          key: "space:slack:T1:C1",
          cacheKey: `${callerId}:r${consentRevision}`,
          label: "everyone in this channel",
          shared: true,
          loadPrefix: "channel",
          filter: (skill) =>
            skill.savedBy.principalId === callerId || accepted.has(`${skill.id}:${skill.version}`),
        },
      ];
    },
  });

  // Alice creates two channel skills (one always-on, one on-demand).
  const createdOnDemand = await run(
    create,
    { ...deploy, scope: "channel" },
    context({ approvedBy: alice }),
  );
  const createdAlways = await run(
    create,
    {
      name: "channel-replies",
      description: "Reply concisely.",
      instructions: "Keep replies under 3 bullets.",
      applicationMode: "always",
      scope: "channel",
    },
    context({ approvedBy: alice }),
  );
  assert.equal(createdOnDemand.success, true);
  assert.equal(createdAlways.success, true);

  const memoFor = createMemoStore();
  const forCaller = (
    caller: typeof alice,
    memo: ReturnType<typeof memoFor>,
    turnId = "turn-1",
  ) => ({
    session: { id: "session-1", auth: { current: caller, initiator: caller } },
    conversation: inChannel,
    turn: { id: turnId },
    memo,
  });

  // Alice (author) sees both skills.
  const aliceCustom = await resolveCustom(forCaller(alice, memoFor("alice-custom")));
  const aliceAlways = await resolveAlwaysOn(forCaller(alice, memoFor("alice-always")));
  assert.deepEqual(Object.keys(aliceCustom ?? {}), ["channel_deploy"]);
  assert.match(String(aliceAlways?.content), /Keep replies under 3 bullets\./);

  // Bob hasn't accepted either skill: nothing is projected, yet lifecycle `list` still sees the full catalog.
  const bobCustomMemo = memoFor("bob-custom");
  const bobAlwaysMemo = memoFor("bob-always");
  assert.equal(await resolveCustom(forCaller(bob, bobCustomMemo)), null);
  assert.equal(await resolveAlwaysOn(forCaller(bob, bobAlwaysMemo)), null);
  const bobList = await run(list, { scope: "channel" }, context({ caller: bob }));
  assert.equal(bobList.count, 2);

  // Mid-turn (same turn-1!), Bob accepts the skills and consentRevision bumps cacheKey.
  accepted.add(`${String(createdOnDemand.id)}:${String(createdOnDemand.version)}`);
  accepted.add(`${String(createdAlways.id)}:${String(createdAlways.version)}`);
  consentRevision += 1;

  const bobCustomAfter = await resolveCustom(forCaller(bob, bobCustomMemo));
  const bobAlwaysAfter = await resolveAlwaysOn(forCaller(bob, bobAlwaysMemo));
  assert.deepEqual(Object.keys(bobCustomAfter ?? {}), ["channel_deploy"]);
  assert.match(String(bobAlwaysAfter?.content), /Keep replies under 3 bullets\./);
});

test("refreshing one scope's cacheKey mid-turn does not invalidate unrelated scopes or pull newly saved skills into the current turn", async () => {
  const storage = inMemory();
  let consentRevision = 0;
  const accepted = new Set<string>();

  const configure = () =>
    extension({
      storage,
      scopes: (ctx: SkillScopeContext) => {
        const callerId = ctx.session.auth.current?.principalId ?? "anon";
        return [
          {
            name: "personal",
            key: `user:${callerId}`,
            label: "you",
            shared: false,
          },
          {
            name: "channel",
            key: "space:slack:T1:C1",
            cacheKey: `${callerId}:r${consentRevision}`,
            label: "everyone in this channel",
            shared: true,
            loadPrefix: "channel",
            filter: (skill) =>
              skill.savedBy.principalId === callerId ||
              accepted.has(`${skill.id}:${skill.version}`),
          },
        ];
      },
    });
  configure();

  const channelSkill = await run(
    create,
    {
      name: "channel-replies",
      description: "Reply concisely.",
      instructions: "Keep replies under 3 bullets.",
      applicationMode: "always",
      scope: "channel",
    },
    context({ approvedBy: alice }),
  );

  const memoFor = createMemoStore();
  const alwaysMemo = memoFor("bob-always");
  const customMemo = memoFor("bob-custom");
  const bobTurn = (memo: ReturnType<typeof memoFor>, turnId = "turn-1") => ({
    session: { id: "session-1", auth: { current: bob, initiator: bob } },
    conversation: inChannel,
    turn: { id: turnId },
    memo,
  });

  // Step 1 (turn-1): Bob has no personal skills and hasn't accepted Alice's channel skill.
  assert.equal(await resolveAlwaysOn(bobTurn(alwaysMemo)), null);
  assert.equal(await resolveCustom(bobTurn(customMemo)), null);

  // Mid-turn: Bob saves a brand-new personal always-on skill AND accepts the channel skill.
  await run(
    create,
    {
      name: "bob-style",
      description: "Speak like a pirate.",
      instructions: "Arr, matey.",
      applicationMode: "always",
    },
    context({ caller: bob }),
  );
  accepted.add(`${String(channelSkill.id)}:${String(channelSkill.version)}`);
  consentRevision += 1;

  // Step 2 (same turn-1, even across a cold worker): channel refreshes, personal stays memoized until turn-2.
  configure();
  const step2Always = await resolveAlwaysOn(bobTurn(alwaysMemo));
  assert.match(String(step2Always?.content), /Keep replies under 3 bullets\./);
  assert.doesNotMatch(String(step2Always?.content), /Arr, matey\./);

  // Turn 2 picks up Bob's new personal skill as promised ("takes effect from the next message").
  const turn2Always = await resolveAlwaysOn(bobTurn(alwaysMemo, "turn-2"));
  assert.match(String(turn2Always?.content), /Keep replies under 3 bullets\./);
  assert.match(String(turn2Always?.content), /Arr, matey\./);
});

test("tools surface normalized tags on create, list, and read while keeping host metadata out of tool output", async () => {
  const storage = inMemory();
  const repository = documentRepository({ backend: storage });
  extension({ repository });

  const saved = await run(create, { ...deploy, tags: [" Ops ", "deploy", "ops"] }, context());
  assert.deepEqual(saved.tags, ["deploy", "ops"]);

  // Attach opaque host metadata directly via repository.updateHead.
  const [personal] = (await repository.listScopes?.()) ?? [];
  assert.ok(personal);
  await repository.updateHead(personal, {
    id: String(saved.id),
    metadata: { internalRowId: 42 },
  });

  const listed = await run(list, {}, context());
  const listedSkills = listed.skills as Array<Record<string, unknown>>;
  assert.deepEqual(listedSkills[0]?.tags, ["deploy", "ops"]);
  assert.equal("metadata" in (listedSkills[0] ?? {}), false);

  const shown = await run(read, { name: "deploy" }, context());
  assert.deepEqual(shown.tags, ["deploy", "ops"]);
  assert.equal("metadata" in shown, false);
});
