import { describe, expect, it } from "vitest";

import {
  CONNECTION_EVENT_CHANNEL_KIND,
  SUBSCRIPTION_CHANNEL_KIND,
} from "#channel/delivery-metadata.js";
import { MAX_PENDING_AUTHORIZATIONS, SessionInputQueue } from "#execution/session/input-queue.js";
import { principalOf } from "#execution/session/principal.js";

function signInCallback(attemptId: string) {
  return {
    authorizationCallback: {
      attemptId,
      callback: { method: "GET" as const, params: { code: "oauth-code" } },
      connectionName: attemptId.split("-")[0]!,
    },
  };
}

describe("SessionInputQueue", () => {
  it("admits a keyed delivery once, even after its turn has consumed it", () => {
    const queue = new SessionInputQueue([]);
    const delivery = {
      idempotencyKey: "provider-1",
      kind: "deliver" as const,
      payloads: [{ message: "Alice asks for a report." }],
    };
    expect(queue.enqueueDelivery(delivery)).toBeDefined();
    expect(queue.takeNext()?.kind).toBe("turn");
    expect(queue.enqueueDelivery(delivery)).toBeUndefined();
    expect(queue.takeNext()).toBeUndefined();
  });

  it("retains the most recent 1024 distinct keys without refreshing duplicates", () => {
    const queue = new SessionInputQueue([]);
    const delivery = (idempotencyKey: string) => ({
      idempotencyKey,
      kind: "deliver" as const,
      payloads: [{ message: idempotencyKey }],
    });
    for (let index = 0; index < 1024; index++) {
      queue.enqueueDelivery(delivery(String(index)));
      queue.takeNext();
    }
    expect(queue.enqueueDelivery(delivery("0"))).toBeUndefined();
    queue.enqueueDelivery(delivery("1024"));
    queue.takeNext();
    expect(queue.enqueueDelivery(delivery("1"))).toBeUndefined();
    expect(queue.enqueueDelivery(delivery("0"))).toBeDefined();
  });

  it("keeps unkeyed deliveries independent and scopes keys to each session", () => {
    const delivery = {
      kind: "deliver" as const,
      payloads: [{ message: "Alice asks for a report." }],
    };
    const first = new SessionInputQueue([]);
    expect(first.enqueueDelivery(delivery)).toBeDefined();
    expect(first.enqueueDelivery(delivery)).toBeDefined();
    expect(first.enqueueDelivery({ ...delivery, idempotencyKey: "shared" })).toBeDefined();
    expect(
      new SessionInputQueue([]).enqueueDelivery({ ...delivery, idempotencyKey: "shared" }),
    ).toBeDefined();
  });

  it("resumes a turn holding several sign-ins only once every one has called back", () => {
    const queue = new SessionInputQueue([]);
    const held = new Set(["linear-1", "notion-1"]);

    queue.enqueueAuthorization([signInCallback("linear-1")]);
    expect(queue.takeAuthorizations(held)).toBeUndefined();

    queue.enqueueAuthorization([signInCallback("notion-1")]);
    expect(queue.takeAuthorizations(held)).toEqual([
      signInCallback("linear-1"),
      signInCallback("notion-1"),
    ]);
    expect(queue.takeAuthorizations(held)).toBeUndefined();
  });

  it("bounds queued authorization callbacks at MAX_PENDING_AUTHORIZATIONS while preserving earlier entries", () => {
    const queue = new SessionInputQueue([]);
    queue.enqueueAuthorization([signInCallback("")]);
    expect(queue.pendingCount).toBe(0);

    for (let index = 0; index < MAX_PENDING_AUTHORIZATIONS + 16; index += 1) {
      queue.enqueueAuthorization([signInCallback(`linear-${String(index)}`)]);
    }
    queue.enqueueAuthorization([signInCallback("linear-0")]);

    expect(queue.pendingCount).toBe(MAX_PENDING_AUTHORIZATIONS);
    expect(queue.takeAuthorizations(new Set(["linear-0"]))).toEqual([signInCallback("linear-0")]);
    expect(
      queue.takeAuthorizations(new Set([`linear-${String(MAX_PENDING_AUTHORIZATIONS)}`])),
    ).toBeUndefined();

    queue.enqueueAuthorization([signInCallback(`linear-${String(MAX_PENDING_AUTHORIZATIONS)}`)]);
    expect(
      queue.takeAuthorizations(new Set([`linear-${String(MAX_PENDING_AUTHORIZATIONS)}`])),
    ).toEqual([signInCallback(`linear-${String(MAX_PENDING_AUTHORIZATIONS)}`)]);
  });

  it("lets only the turn's own person steer it and keeps another person's message for its own turn", () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "ALICE",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "BOB" };
    const queue = new SessionInputQueue([]);
    const turn = { callerCallId: undefined, principal: principalOf(alice) };
    const send = (message: string, auth?: typeof alice, turnPolicy?: "queue") =>
      queue.enqueueDelivery({
        ...(auth !== undefined && { auth }),
        ...(turnPolicy !== undefined && { turnPolicy }),
        kind: "deliver",
        payloads: [{ message }],
      })!.sequence;

    const fromBob = send("Add a meeting to my calendar.", bob);
    const fromAlice = send("Also cover the launch date.", alice);
    const unauthenticated = send("Include the press notes.");
    const queuedByBob = send("Invite the design team too.", bob, "queue");
    const admitted = new Set([fromBob, fromAlice, unauthenticated, queuedByBob]);

    expect(queue.takeSteering(admitted, turn)?.sequences).toEqual([fromAlice, unauthenticated]);
    expect(queue.takeSteering(admitted, turn, { heldSince: 0 })).toBeUndefined();
    expect(queue.takeNext()).toMatchObject({
      delivery: { auth: bob },
      sequences: [fromBob, queuedByBob],
    });
  });

  it("lets another person's retain message join a turn that isn't waiting on its caller", () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "ALICE",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "BOB" };
    const turn = { callerCallId: undefined, principal: principalOf(alice) };
    const send = (
      queue: SessionInputQueue,
      message: string,
      auth: typeof alice | null | undefined,
      retain = false,
    ) =>
      queue.enqueueDelivery({
        ...(auth !== undefined && { auth }),
        ...(retain && { principalPolicy: "retain" as const }),
        kind: "deliver",
        payloads: [{ message }],
      })!.sequence;

    const retaining = new SessionInputQueue([]);
    const retainedByBob = send(retaining, "Actually include everyone.", bob, true);
    const matchingByBob = send(retaining, "And book a room.", bob);
    const admitted = new Set([retainedByBob, matchingByBob]);
    expect(retaining.takeSteering(admitted, turn)?.sequences).toEqual([retainedByBob]);
    expect(retaining.takeSteering(admitted, turn)).toBeUndefined();

    const paused = new SessionInputQueue([]);
    const whilePaused = send(paused, "Actually include everyone.", bob, true);
    const pausedAdmitted = new Set([whilePaused]);
    expect(paused.takeSteering(pausedAdmitted, turn, { paused: true })).toBeUndefined();
    expect(paused.takeSteering(pausedAdmitted, turn)?.sequences).toEqual([whilePaused]);

    const anonymous = new SessionInputQueue([]);
    const noSender = send(anonymous, "Include the press notes.", null, true);
    expect(anonymous.takeSteering(new Set([noSender]), turn)).toBeUndefined();

    const both = new SessionInputQueue([]);
    const fromAlice = send(both, "Also cover the launch date.", alice);
    const afterAlice = send(both, "Actually include everyone.", bob, true);
    const bothAdmitted = new Set([fromAlice, afterAlice]);
    expect(both.takeSteering(bothAdmitted, turn)?.sequences).toEqual([fromAlice]);
    expect(both.takeSteering(bothAdmitted, turn)?.sequences).toEqual([afterAlice]);
  });

  it("takes the last delivery's steeredBy when coalescing same-sender steering messages", () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "ALICE",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "BOB" };
    const turn = { callerCallId: undefined, principal: principalOf(alice) };
    const send = (
      queue: SessionInputQueue,
      message: string,
      auth: typeof alice | null | undefined,
      options: {
        readonly steeredBy?: readonly (typeof bob)[];
      } = {},
    ) =>
      queue.enqueueDelivery({
        ...(auth !== undefined && { auth }),
        ...(options.steeredBy !== undefined && { steeredBy: options.steeredBy }),
        kind: "deliver",
        payloads: [{ message }],
      })!.sequence;

    const merged = new SessionInputQueue([]);
    const firstWithout = send(merged, "Also cover the launch date.", alice);
    const secondWith = send(merged, "Actually include everyone.", alice, { steeredBy: [bob] });
    const batched = merged.takeSteering(new Set([firstWithout, secondWith]), turn)?.delivery;
    expect(batched?.steeredBy).toEqual([bob]);

    const reverse = new SessionInputQueue([]);
    const firstWith = send(reverse, "Actually include everyone.", alice, { steeredBy: [bob] });
    const secondWithout = send(reverse, "Also cover the launch date.", alice);
    const emptied = reverse.takeSteering(new Set([firstWith, secondWithout]), turn)?.delivery;
    expect(emptied && "steeredBy" in emptied).toBe(false);
  });

  it("lets a queued message steer a held turn only when it arrived after the hold", () => {
    const queue = new SessionInputQueue([]);
    const turn = { callerCallId: undefined, principal: "user:test:alice" };
    const send = (message: string) =>
      queue.enqueueDelivery({
        kind: "deliver",
        payloads: [{ message }],
        turnPolicy: "queue",
      })!.sequence;

    const before = send("approve");
    const heldSince = queue.nextAdmission;
    const after = send("never mind");
    const admitted = new Set([before, after]);

    expect(queue.takeSteering(admitted, turn)).toBeUndefined();
    expect(queue.takeSteering(admitted, turn, { heldSince })?.sequences).toEqual([after]);
    expect(queue.takeNext()).toMatchObject({ sequences: [before] });
  });

  it("gives a direct reply its own turn, never steering or joining another delivery", () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "ALICE",
      principalType: "user" as const,
    };
    const queue = new SessionInputQueue([]);
    const turn = { callerCallId: undefined, principal: principalOf(alice) };
    const send = (message: string, reply?: true) =>
      queue.enqueueDelivery({
        auth: alice,
        kind: "deliver",
        payloads: [{ message }],
        ...(reply && { reply }),
      })!.sequence;

    const question = send("Where is my refund?");
    const reply = send("Bob here: it went out today.", true);
    const thanks = send("Thanks, Bob.");

    expect(queue.takeSteering(new Set([reply]), turn, { heldSince: 0 })).toBeUndefined();
    expect(queue.takeNext()).toMatchObject({ sequences: [question] });
    expect(queue.takeNext()).toMatchObject({ sequences: [reply] });
    expect(queue.takeNext()).toMatchObject({ sequences: [thanks] });
  });

  it("keeps queued and steering deliveries separate when auth attributes or subject differ", () => {
    const base = {
      attributes: { action_token: "tok-1", ref: "a" },
      authenticator: "slack",
      issuer: "slack:T1",
      principalId: "ALICE",
      principalType: "user" as const,
      subject: "sub-1",
    };
    const diffAttr = { ...base, attributes: { action_token: "tok-1", ref: "b" } };
    const diffSubject = { ...base, subject: "sub-2" };
    const turn = { callerCallId: undefined, principal: principalOf(base) };

    const steerQueue = new SessionInputQueue([]);
    const s1 = steerQueue.enqueueDelivery({
      auth: base,
      kind: "deliver",
      payloads: [{ message: "first" }],
    })!.sequence;
    const s2 = steerQueue.enqueueDelivery({
      auth: diffAttr,
      kind: "deliver",
      payloads: [{ message: "second" }],
    })!.sequence;
    const s3 = steerQueue.enqueueDelivery({
      auth: diffSubject,
      kind: "deliver",
      payloads: [{ message: "third" }],
    })!.sequence;
    const admitted = new Set([s1, s2, s3]);
    expect(steerQueue.takeSteering(admitted, turn)?.sequences).toEqual([s1]);
    expect(steerQueue.takeSteering(admitted, turn)?.sequences).toEqual([s2]);
    expect(steerQueue.takeSteering(admitted, turn)?.sequences).toEqual([s3]);
  });

  it("coalesces deliveries whose only difference is a preserved attribute, keeping the latest value", () => {
    const send = (queue: SessionInputQueue, token: string | undefined, ref = "a") =>
      queue.enqueueDelivery({
        auth: {
          attributes: { ref, ...(token !== undefined && { action_token: token }) },
          authenticator: "slack",
          principalId: "ALICE",
          principalType: "user",
        },
        kind: "deliver",
        payloads: [{ message: "hello" }],
        preserveAuthAttributes: ["action_token"],
        turnPolicy: "queue",
      })!.sequence;
    const queue = new SessionInputQueue([]);
    const batch = [undefined, "tok-1", "tok-2", undefined].map((token) => send(queue, token));
    const otherRef = send(queue, "tok-3", "b");

    expect(queue.takeNext()).toMatchObject({
      delivery: { auth: { attributes: { action_token: "tok-2", ref: "a" } } },
      sequences: batch,
    });
    expect(queue.takeNext()).toMatchObject({ sequences: [otherRef] });
  });

  describe("deliveries from an outside event source", () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "ALICE",
      principalType: "user" as const,
    };
    const turn = { callerCallId: undefined, principal: principalOf(alice) };
    const metadataOf = (channelKind: string) => [
      { channelKind, channelName: "github", deliveryId: "d1", payloadIndex: 0 },
    ];
    const deliveryOf = (channelKind?: string) => ({
      auth: alice,
      kind: "deliver" as const,
      payloads: [{ message: "Checks finished." }],
      turnPolicy: "queue" as const,
      ...(channelKind !== undefined && { deliveryMetadata: metadataOf(channelKind) }),
    });

    it.each([SUBSCRIPTION_CHANNEL_KIND, CONNECTION_EVENT_CHANNEL_KIND])(
      "keeps a %s delivery queued past takeSteering for the next turn",
      (channelKind) => {
        const queue = new SessionInputQueue([]);
        const heldSince = queue.nextAdmission;
        const ordinary = queue.enqueueDelivery(deliveryOf())!.sequence;
        const event = queue.enqueueDelivery(deliveryOf(channelKind))!.sequence;
        const admitted = new Set([ordinary, event]);

        expect(queue.takeSteering(admitted, turn, { heldSince })?.sequences).toEqual([ordinary]);
        expect(queue.takeSteering(admitted, turn, { heldSince })).toBeUndefined();
        expect(queue.takeNext()).toMatchObject({ kind: "turn", sequences: [event] });
      },
    );
  });
});
