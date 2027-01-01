import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

import {
  REQUESTER_ONLY_FEEDBACK,
  sameResponder,
  UNAUTHENTICATED_QUESTION_FEEDBACK,
} from "#approval/requester-only.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { withCoreHost } from "#context/core-host.js";
import { AuthKey, SessionKey } from "#context/keys.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { checkResponders, weighResponders } from "#harness/hitl/responders.js";
import type { SessionView } from "#harness/session-machine/view.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { steered } from "#tools/approval/policies.js";
import type { ToolAuthProvider } from "#tools/auth.js";

const ALICE: SessionAuthContext = Object.freeze({
  attributes: Object.freeze({}),
  authenticator: "test",
  principalId: "alice",
  principalType: "user" as const,
});

const ANONYMOUS: SessionAuthContext = Object.freeze({
  attributes: Object.freeze({}),
  authenticator: "none",
  principalId: "anonymous",
  principalType: "anonymous" as const,
});

const RESPONDER: SessionAuthContext = Object.freeze({
  attributes: Object.freeze({}),
  authenticator: "test",
  principalId: "bob",
  principalType: "user" as const,
});

const PROVIDER: ToolAuthProvider = {
  getToken: async () => ({ token: "unused" }),
};

function pendingApprovalView(): SessionView {
  const tables = emptySessionView();
  (tables.responses as Record<string, unknown>)["resp-1"] = {
    interactionId: "ask-1",
    introducedAt: 1,
    responseId: "resp-1",
    status: "submitted",
    value: { optionId: "approve" },
  };
  return {
    projection: { ...initialSessionProjection(), view: tables },
    relayedRequestIds: new Set(),
    responders: { "resp-1": { expiresAt: 10_000, responder: RESPONDER } },
    signIns: [],
    turn: {
      batches: [
        {
          assistant: [],
          key: { sequence: 0, stepIndex: 0, turnId: "turn-0" },
          work: {
            "call-1": {
              call: { input: {}, toolName: "deploy" },
              phase: {
                approval: {
                  interactionId: "ask-1",
                  request: { kind: "approval", prompt: "Approve deploy?" },
                  responseAuth: true,
                },
                kind: "awaiting_approval",
              },
            },
          },
        },
      ],
      remembered: {},
    },
  };
}

function sessionContext(): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: RESPONDER, initiator: RESPONDER },
    sessionId: "session-1",
    turn: { id: "turn-0", sequence: 0 },
  });
  return ctx;
}

describe("weighResponders standalone response auth", () => {
  it.each([
    [
      "getToken",
      async (auth: { getToken: (provider: ToolAuthProvider) => Promise<unknown> }) => {
        await auth.getToken(PROVIDER);
        return { status: "allowed" as const };
      },
    ],
    [
      "requireAuth",
      (auth: { requireAuth: (provider: ToolAuthProvider) => never }) => {
        auth.requireAuth(PROVIDER);
        return { status: "allowed" as const };
      },
    ],
  ])(
    "fails closed when a response policy calls %s on a standalone host",
    async (_method, policy) => {
      const errors: unknown[] = [];
      const definition = {
        approval: {
          request: () => "user-approval",
          response: async ({ auth }) => {
            try {
              return await policy(auth);
            } catch (error) {
              errors.push(error);
              throw error;
            }
          },
        },
        description: "deploy",
        execute: async () => "done",
        inputSchema: jsonSchema({ type: "object" }),
        name: "deploy",
      } as HarnessToolDefinition;

      const ctx = sessionContext();
      const weighed = await withCoreHost({}, () =>
        contextStorage.run(ctx, () =>
          weighResponders(pendingApprovalView(), {
            ctx,
            now: 100,
            tools: async () => new Map([["deploy", definition]]),
          }),
        ),
      );

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(Error);
      expect((errors[0] as Error).message).toMatch(/full eve host/u);
      expect(weighed.events).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            outcome: "failed",
            responseId: "resp-1",
          }),
          type: "response.settled",
        }),
      ]);
    },
  );
});

function awaitingApprovalView(options: {
  readonly requester?: SessionAuthContext | null;
  readonly responseAuth?: true;
}): SessionView {
  return {
    projection: { ...initialSessionProjection(), view: emptySessionView() },
    relayedRequestIds: new Set(),
    responders: {},
    signIns: [],
    turn: {
      batches: [
        {
          assistant: [],
          key: { sequence: 0, stepIndex: 0, turnId: "turn-0" },
          ...(options.requester !== undefined && { requester: options.requester }),
          work: {
            "call-1": {
              call: { input: {}, toolName: "deploy" },
              phase: {
                approval: {
                  interactionId: "ask-1",
                  request: { kind: "approval", prompt: "Approve deploy?" },
                  ...(options.responseAuth === true && { responseAuth: true as const }),
                },
                kind: "awaiting_approval",
              },
            },
          },
        },
      ],
      remembered: {},
    },
  };
}

function authContext(auth: {
  readonly current: SessionAuthContext | null;
  readonly initiator: SessionAuthContext | null;
  readonly steeredBy?: readonly SessionAuthContext[];
}): ContextContainer {
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth,
    sessionId: "session-1",
    turn: { id: "turn-0", sequence: 0 },
  });
  return ctx;
}

describe("checkResponders approval admission checks", () => {
  it.each([
    [
      "null requester with foreign incoming current and authenticated initiator",
      null,
      { current: RESPONDER, initiator: ALICE },
    ],
    [
      "undefined requester with foreign incoming current and authenticated initiator",
      undefined,
      { current: RESPONDER, initiator: ALICE },
    ],
    ["null requester with authenticated initiator", null, { current: null, initiator: ALICE }],
    [
      "anonymous requester with foreign incoming current and authenticated initiator",
      ANONYMOUS,
      { current: RESPONDER, initiator: ALICE },
    ],
  ])(
    "refuses unauthenticated, anonymous, and foreign responders for %s",
    (_label, requester, sessionAuth) => {
      const view = awaitingApprovalView({ requester });
      const ctx = authContext(sessionAuth);
      ctx.set(AuthKey, sessionAuth.current);
      const checked = checkResponders(
        view,
        {
          answers: [
            {
              deliveryId: "d-null",
              interactionId: "ask-1",
              optionId: "approve",
              responder: null,
              responseId: "r-null",
            },
            {
              deliveryId: "d-anon",
              interactionId: "ask-1",
              optionId: "approve",
              responder: ANONYMOUS,
              responseId: "r-anon",
            },
            {
              deliveryId: "d-bob",
              interactionId: "ask-1",
              optionId: "approve",
              responder: RESPONDER,
              responseId: "r-bob",
            },
            {
              deliveryId: "d-alice",
              interactionId: "ask-1",
              optionId: "approve",
              responder: ALICE,
              responseId: "r-alice",
            },
          ],
        },
        100,
        ctx,
      );

      expect(checked.admit).toEqual(["r-alice"]);
      expect(checked.refused).toEqual([
        {
          reason: "Authentication is required to respond to this approval.",
          responseId: "r-null",
        },
        {
          reason: "Authentication is required to respond to this approval.",
          responseId: "r-anon",
        },
        { reason: REQUESTER_ONLY_FEEDBACK, responseId: "r-bob" },
      ]);
    },
  );

  it("refuses null responders and refuses anonymous responders on authenticated sessions while queueing anonymous responders on unauthenticated sessions", () => {
    const authView = awaitingApprovalView({ requester: ALICE, responseAuth: true });
    const nullCtx = authContext({ current: null, initiator: ALICE });
    const nullChecked = checkResponders(
      authView,
      {
        answers: [
          {
            deliveryId: "d-null",
            interactionId: "ask-1",
            optionId: "approve",
            responder: null,
            responseId: "r-null",
          },
          {
            deliveryId: "d-inherited-null",
            interactionId: "ask-1",
            optionId: "approve",
            responseId: "r-inherited-null",
          },
        ],
      },
      100,
      nullCtx,
    );

    expect(nullChecked.weigh).toEqual({});
    expect(nullChecked.refused).toEqual([
      {
        reason: "Authentication is required to respond to this approval.",
        responseId: "r-null",
      },
      {
        reason: "Authentication is required to respond to this approval.",
        responseId: "r-inherited-null",
      },
    ]);

    const authAnonCtx = authContext({ current: ANONYMOUS, initiator: ALICE });
    const authAnonChecked = checkResponders(
      authView,
      {
        answers: [
          {
            deliveryId: "d-auth-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responder: ANONYMOUS,
            responseId: "r-auth-anon",
          },
          {
            deliveryId: "d-auth-inherited-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responseId: "r-auth-inherited-anon",
          },
        ],
      },
      100,
      authAnonCtx,
    );

    expect(authAnonChecked.weigh).toEqual({});
    expect(authAnonChecked.refused).toEqual([
      {
        reason: "Authentication is required to respond to this approval.",
        responseId: "r-auth-anon",
      },
      {
        reason: "Authentication is required to respond to this approval.",
        responseId: "r-auth-inherited-anon",
      },
    ]);

    const unauthView = awaitingApprovalView({ requester: ANONYMOUS, responseAuth: true });
    const anonCtx = authContext({ current: ANONYMOUS, initiator: ANONYMOUS });
    const anonChecked = checkResponders(
      unauthView,
      {
        answers: [
          {
            deliveryId: "d-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responder: ANONYMOUS,
            responseId: "r-anon",
          },
          {
            deliveryId: "d-inherited-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responseId: "r-inherited-anon",
          },
        ],
      },
      100,
      anonCtx,
    );

    expect(anonChecked.refused).toEqual([]);
    expect(anonChecked.weigh).toEqual({
      "r-anon": expect.objectContaining({ responder: ANONYMOUS }),
      "r-inherited-anon": expect.objectContaining({ responder: ANONYMOUS }),
    });
  });

  it("admits anonymous self-approval when the entire session is unauthenticated", () => {
    const view = awaitingApprovalView({ requester: null });
    const ctx = authContext({ current: null, initiator: null });
    const checked = checkResponders(
      view,
      {
        answers: [
          {
            deliveryId: "d-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responder: null,
            responseId: "r-anon",
          },
        ],
      },
      100,
      ctx,
    );

    expect(checked.admit).toEqual(["r-anon"]);
    expect(checked.refused).toEqual([]);
  });

  it.each([
    ["authenticated current", { current: ALICE, initiator: null }],
    ["null current with authenticated initiator", { current: null, initiator: ALICE }],
    ["anonymous current with authenticated initiator", { current: ANONYMOUS, initiator: ALICE }],
  ])("refuses unauthenticated question answers for %s", (_label, sessionAuth) => {
    const tables = emptySessionView();
    (tables.interactions as Record<string, unknown>)["q-1"] = {
      interactionId: "q-1",
      request: { kind: "question", prompt: "Which environment?" },
      status: "open",
      subject: { callId: "call-q" },
    };
    const view: SessionView = {
      projection: { ...initialSessionProjection(), view: tables },
      relayedRequestIds: new Set(),
      responders: {},
      signIns: [],
      turn: { batches: [], remembered: {} },
    };
    const ctx = authContext(sessionAuth);
    const checked = checkResponders(
      view,
      {
        answers: [
          {
            deliveryId: "d-null",
            interactionId: "q-1",
            responder: null,
            responseId: "r-null",
            text: "prod",
          },
          {
            deliveryId: "d-anon",
            interactionId: "q-1",
            responder: ANONYMOUS,
            responseId: "r-anon",
            text: "prod",
          },
          {
            deliveryId: "d-bob",
            interactionId: "q-1",
            responder: RESPONDER,
            responseId: "r-bob",
            text: "prod",
          },
          {
            deliveryId: "d-alice",
            interactionId: "q-1",
            responder: ALICE,
            responseId: "r-alice",
            text: "prod",
          },
        ],
      },
      100,
      ctx,
    );

    expect(checked.admit).toEqual(["r-bob", "r-alice"]);
    expect(checked.refused).toEqual([
      { reason: UNAUTHENTICATED_QUESTION_FEEDBACK, responseId: "r-null" },
      { reason: UNAUTHENTICATED_QUESTION_FEEDBACK, responseId: "r-anon" },
    ]);
  });

  it("refuses inherited unauthenticated question answers when current is anonymous and initiator is authenticated", () => {
    const tables = emptySessionView();
    (tables.interactions as Record<string, unknown>)["q-1"] = {
      interactionId: "q-1",
      request: { kind: "question", prompt: "Which environment?" },
      status: "open",
      subject: { callId: "call-q" },
    };
    const view: SessionView = {
      projection: { ...initialSessionProjection(), view: tables },
      relayedRequestIds: new Set(),
      responders: {},
      signIns: [],
      turn: { batches: [], remembered: {} },
    };
    const ctx = authContext({ current: ANONYMOUS, initiator: ALICE });
    const checked = checkResponders(
      view,
      {
        answers: [
          {
            deliveryId: "d-inherited",
            interactionId: "q-1",
            responseId: "r-inherited",
            text: "prod",
          },
        ],
      },
      100,
      ctx,
    );

    expect(checked.admit).toEqual([]);
    expect(checked.refused).toEqual([
      { reason: UNAUTHENTICATED_QUESTION_FEEDBACK, responseId: "r-inherited" },
    ]);
  });

  it("admits unauthenticated question answers when the entire session is unauthenticated", () => {
    const tables = emptySessionView();
    (tables.interactions as Record<string, unknown>)["q-1"] = {
      interactionId: "q-1",
      request: { kind: "question", prompt: "Which environment?" },
      status: "open",
      subject: { callId: "call-q" },
    };
    const view: SessionView = {
      projection: { ...initialSessionProjection(), view: tables },
      relayedRequestIds: new Set(),
      responders: {},
      signIns: [],
      turn: { batches: [], remembered: {} },
    };
    const ctx = authContext({ current: null, initiator: null });
    const checked = checkResponders(
      view,
      {
        answers: [
          {
            deliveryId: "d-anon",
            interactionId: "q-1",
            responder: null,
            responseId: "r-anon",
            text: "prod",
          },
        ],
      },
      100,
      ctx,
    );

    expect(checked.admit).toEqual(["r-anon"]);
    expect(checked.refused).toEqual([]);
  });
});

function pendingCallerOnlyView(options: {
  readonly requester?: SessionAuthContext | null;
  readonly responder: SessionAuthContext;
}): SessionView {
  const tables = emptySessionView();
  (tables.responses as Record<string, unknown>)["resp-1"] = {
    interactionId: "ask-1",
    introducedAt: 1,
    responseId: "resp-1",
    status: "submitted",
    value: { optionId: "approve" },
  };
  return {
    projection: { ...initialSessionProjection(), view: tables },
    relayedRequestIds: new Set(),
    responders: { "resp-1": { expiresAt: 10_000, responder: options.responder } },
    signIns: [],
    turn: {
      batches: [
        {
          assistant: [],
          key: { sequence: 0, stepIndex: 0, turnId: "turn-0" },
          ...(options.requester !== undefined && { requester: options.requester }),
          work: {
            "call-1": {
              call: { input: {}, toolName: "deploy" },
              phase: {
                approval: {
                  callerOnly: true,
                  interactionId: "ask-1",
                  request: { kind: "approval", prompt: "Approve deploy?" },
                  responseAuth: true,
                },
                kind: "awaiting_approval",
              },
            },
          },
        },
      ],
      remembered: {},
    },
  };
}

describe("weighResponders requester fallback", () => {
  it.each([
    [
      "null requester with foreign incoming current and authenticated initiator",
      null,
      { current: RESPONDER, initiator: ALICE },
    ],
    [
      "undefined requester with foreign incoming current and authenticated initiator",
      undefined,
      { current: RESPONDER, initiator: ALICE },
    ],
    ["null requester with authenticated initiator", null, { current: null, initiator: ALICE }],
    [
      "anonymous requester with foreign incoming current and authenticated initiator",
      ANONYMOUS,
      { current: RESPONDER, initiator: ALICE },
    ],
  ])(
    "enforces callerOnly and passes fallback request.principal for %s",
    async (_label, requester, sessionAuth) => {
      const seenPrincipals: (SessionAuthContext | null)[] = [];
      const definition = {
        approval: {
          request: () => "user-approval",
          response: ({ request }) => {
            seenPrincipals.push(request.principal);
            return { status: "allowed" as const };
          },
        },
        description: "deploy",
        execute: async () => "done",
        inputSchema: jsonSchema({ type: "object" }),
        name: "deploy",
      } as HarnessToolDefinition;

      const ctx = authContext(sessionAuth);
      ctx.set(AuthKey, sessionAuth.current);
      const foreign = await withCoreHost({}, () =>
        contextStorage.run(ctx, () =>
          weighResponders(pendingCallerOnlyView({ requester, responder: RESPONDER }), {
            ctx,
            now: 100,
            tools: async () => new Map([["deploy", definition]]),
          }),
        ),
      );

      expect(seenPrincipals).toEqual([]);
      expect(foreign.events).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            outcome: "refused",
            reason: REQUESTER_ONLY_FEEDBACK,
            responseId: "resp-1",
          }),
          type: "response.settled",
        }),
      ]);

      const matching = await withCoreHost({}, () =>
        contextStorage.run(ctx, () =>
          weighResponders(pendingCallerOnlyView({ requester, responder: ALICE }), {
            ctx,
            now: 100,
            tools: async () => new Map([["deploy", definition]]),
          }),
        ),
      );

      expect(seenPrincipals).toEqual([ALICE]);
      expect(matching.events).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({ responseId: "resp-1" }),
          type: "response.admitted",
        }),
      ]);
    },
  );
});

describe("checkResponders + weighResponders custom response policy for anonymous callers", () => {
  function submitCheckedResponders(
    base: SessionView,
    checked: ReturnType<typeof checkResponders>,
  ): SessionView {
    const tables = emptySessionView();
    for (const responseId of Object.keys(checked.weigh)) {
      (tables.responses as Record<string, unknown>)[responseId] = {
        interactionId: "ask-1",
        introducedAt: 1,
        responseId,
        status: "submitted",
        value: { optionId: "approve" },
      };
    }
    return {
      ...base,
      projection: { ...base.projection, view: tables },
      responders: { ...base.responders, ...checked.weigh },
    };
  }

  it("allows an anonymous responder in a none() session when a custom response policy returns allowed", async () => {
    const seen: {
      readonly requester: SessionAuthContext | null;
      readonly responder: SessionAuthContext;
    }[] = [];
    const definition = {
      approval: {
        request: () => "user-approval",
        response: ({ request, response }) => {
          seen.push({ requester: request.principal, responder: response.principal });
          return { status: "allowed" as const };
        },
      },
      description: "deploy",
      execute: async () => "done",
      inputSchema: jsonSchema({ type: "object" }),
      name: "deploy",
    } as HarnessToolDefinition;

    const base = awaitingApprovalView({ requester: null, responseAuth: true });
    const ctx = authContext({ current: ANONYMOUS, initiator: ANONYMOUS });
    ctx.set(AuthKey, ANONYMOUS);
    const checked = checkResponders(
      base,
      {
        answers: [
          {
            deliveryId: "d-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responder: ANONYMOUS,
            responseId: "r-anon",
          },
        ],
      },
      100,
      ctx,
    );

    expect(checked.refused).toEqual([]);
    expect(checked.weigh).toEqual({
      "r-anon": expect.objectContaining({ responder: ANONYMOUS }),
    });

    const weighed = await withCoreHost({}, () =>
      contextStorage.run(ctx, () =>
        weighResponders(submitCheckedResponders(base, checked), {
          ctx,
          now: 100,
          tools: async () => new Map([["deploy", definition]]),
        }),
      ),
    );

    expect(seen).toEqual([{ requester: null, responder: ANONYMOUS }]);
    expect(weighed.events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ responseId: "r-anon" }),
        type: "response.admitted",
      }),
    ]);
  });

  it.each([
    [
      "designated approver allowlist",
      ({ response }: { readonly response: { readonly principal: SessionAuthContext } }) =>
        ["alice", "bob"].includes(response.principal.principalId)
          ? { status: "allowed" as const }
          : { reason: "Only designated approvers can approve.", status: "rejected" as const },
      "Only designated approvers can approve.",
    ],
    [
      "requester-match policy",
      ({
        request,
        response,
      }: {
        readonly request: { readonly principal: SessionAuthContext | null };
        readonly response: { readonly principal: SessionAuthContext };
      }) =>
        request.principal !== null && sameResponder(response.principal, request.principal)
          ? { status: "allowed" as const }
          : { reason: "Only the requester can approve.", status: "rejected" as const },
      "Only the requester can approve.",
    ],
  ])("rejects an anonymous responder under a restrictive %s", async (_label, policy, reason) => {
    const definition = {
      approval: {
        request: () => "user-approval",
        response: policy,
      },
      description: "deploy",
      execute: async () => "done",
      inputSchema: jsonSchema({ type: "object" }),
      name: "deploy",
    } as HarnessToolDefinition;

    const base = awaitingApprovalView({ requester: ANONYMOUS, responseAuth: true });
    const ctx = authContext({ current: ANONYMOUS, initiator: ANONYMOUS });
    ctx.set(AuthKey, ANONYMOUS);
    const checked = checkResponders(
      base,
      {
        answers: [
          {
            deliveryId: "d-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responder: ANONYMOUS,
            responseId: "r-anon",
          },
        ],
      },
      100,
      ctx,
    );

    expect(checked.refused).toEqual([]);
    const weighed = await withCoreHost({}, () =>
      contextStorage.run(ctx, () =>
        weighResponders(submitCheckedResponders(base, checked), {
          ctx,
          now: 100,
          tools: async () => new Map([["deploy", definition]]),
        }),
      ),
    );

    expect(weighed.events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason,
          responseId: "r-anon",
        }),
        type: "response.settled",
      }),
    ]);
  });

  it("refuses anonymous responders on authenticated sessions upfront and in weighResponders for steered() approvals", async () => {
    let policyCalls = 0;
    const definition = {
      approval: {
        request: steered(),
        response: () => {
          policyCalls += 1;
          return { status: "allowed" as const };
        },
      },
      description: "deploy",
      execute: async () => "done",
      inputSchema: jsonSchema({ type: "object" }),
      name: "deploy",
    } as HarnessToolDefinition;

    const base = awaitingApprovalView({ requester: ALICE, responseAuth: true });
    const ctx = authContext({
      current: ANONYMOUS,
      initiator: ALICE,
      steeredBy: [RESPONDER],
    });
    ctx.set(AuthKey, ANONYMOUS);
    const checked = checkResponders(
      base,
      {
        answers: [
          {
            deliveryId: "d-anon",
            interactionId: "ask-1",
            optionId: "approve",
            responder: ANONYMOUS,
            responseId: "r-anon",
          },
        ],
      },
      100,
      ctx,
    );

    expect(checked.weigh).toEqual({});
    expect(checked.refused).toEqual([
      {
        reason: "Authentication is required to respond to this approval.",
        responseId: "r-anon",
      },
    ]);

    const weighed = await withCoreHost({}, () =>
      contextStorage.run(ctx, () =>
        weighResponders(
          submitCheckedResponders(base, {
            admit: [],
            admitted: {},
            refused: [],
            weigh: { "r-anon": { expiresAt: 100 + 60_000, responder: ANONYMOUS } },
          }),
          {
            ctx,
            now: 100,
            tools: async () => new Map([["deploy", definition]]),
          },
        ),
      ),
    );

    expect(policyCalls).toBe(0);
    expect(weighed.events).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: "refused",
          reason: REQUESTER_ONLY_FEEDBACK,
          responseId: "r-anon",
        }),
        type: "response.settled",
      }),
    ]);
  });
});
