import { describe, expect, it } from "vitest";

import { migrateSessionCheckpoint } from "#backcompat/checkpoints/checkpoint-migrations.js";
import {
  SESSION_CHECKPOINT_VERSION,
  type SessionCheckpoint,
} from "#execution/session/checkpoint.js";
import { digestOf } from "#definitions/memo-version.js";

function checkpoint(version: number) {
  return {
    admittedDeliveryKeys: [],
    history: [],
    serializedContext: {},
    sessionState: { sessionId: "session-1", version: 2 },
    version,
  };
}

describe("migrateSessionCheckpoint", () => {
  it("accepts a current checkpoint unchanged", () => {
    expect(migrateSessionCheckpoint(checkpoint(SESSION_CHECKPOINT_VERSION))).toEqual({
      checkpoint: checkpoint(SESSION_CHECKPOINT_VERSION),
      kind: "current",
    });
  });

  it.each([
    undefined,
    ["alice", 1],
    [""],
    ["x".repeat(257)],
    Array.from({ length: 1025 }, (_, index) => `delivery-${index}`),
  ])(
    "refuses a current checkpoint with an invalid delivery-key window (%#)",
    (admittedDeliveryKeys) => {
      expect(
        migrateSessionCheckpoint({
          ...checkpoint(SESSION_CHECKPOINT_VERSION),
          admittedDeliveryKeys,
        }),
      ).toMatchObject({ kind: "incompatible" });
    },
  );

  it("drops the system prompt an 18 stored with its session", () => {
    const session = { continuationToken: "http:alice", sessionId: "session-1" };
    const stored = {
      ...checkpoint(18),
      sessionState: {
        sessionId: "session-1",
        snapshot: { session: { ...session, agent: { system: "Help Alice." } } },
        version: 2,
      },
    };
    expect(migrateSessionCheckpoint(stored)).toEqual({
      checkpoint: {
        ...stored,
        sessionState: { ...stored.sessionState, snapshot: { session } },
        version: SESSION_CHECKPOINT_VERSION,
      },
      kind: "current",
    });
  });

  it("keeps an 18's offered catalog tools as the catalog's value", () => {
    const offered = { connections: false, searchableSkills: false, skills: true, tools: true };
    const migrated = migrateSessionCheckpoint({
      ...checkpoint(18),
      serializedContext: {
        "eve.offeredCatalogTools": offered,
        "eve.reactions": { latest: { "*": 7 }, slots: {} },
      },
    });

    expect(migrated).toMatchObject({ kind: "current" });
    const { serializedContext } = (migrated as { checkpoint: SessionCheckpoint }).checkpoint;
    expect(serializedContext).toEqual({
      "eve.reactions": {
        latest: { "*": 7 },
        slots: { "eve.catalog": { digest: "", since: 7, value: offered } },
      },
    });
  });

  it.each([true, false])(
    "announces an 18's dynamic user instruction only while its history holds it (held: %s)",
    (held) => {
      const content = "Alice prefers tables.";
      const value = { content, role: "user" };
      const migrated = migrateSessionCheckpoint({
        ...checkpoint(18),
        history: held ? [{ content, kind: "context.instruction", role: "user" }] : [],
        serializedContext: {
          "eve.reactions": {
            appended: { "instructions:prefs": digestOf(value) },
            latest: {},
            slots: { "instructions:prefs": { digest: digestOf(value), since: 1, value } },
          },
        },
      });

      const { serializedContext } = (migrated as { checkpoint: SessionCheckpoint }).checkpoint;
      expect(serializedContext["eve.reactions"]).not.toHaveProperty("appended");
      expect(serializedContext["eve.historyState"]).toEqual(
        held ? { announcements: { "instructions:prefs": digestOf(value) } } : undefined,
      );
    },
  );

  it("upgrades a v19 turnState with suspended steps, continuations, legacy programs, approvals, tasks, and tool results to v20 batches", () => {
    const responder = {
      attributes: {},
      authenticator: "test-idp",
      principalId: "alice",
      principalType: "user" as const,
    };
    const signInChallenge = {
      attemptId: "attempt-gh-1",
      challenge: { kind: "redirect", url: "https://example.test/gh" },
      hookUrl: "https://example.test/hook/gh",
      name: "github",
    };
    const workflowTask = {
      callId: "call-task",
      entry: { kind: "call", name: "deploy" },
      input: { env: "prod" },
      kind: "workflow-task",
      toolName: "deploy",
      workflowId: "wf-deploy",
    };
    const stored = {
      ...checkpoint(19),
      sessionState: {
        sessionId: "session-1",
        snapshot: {
          session: {
            sessionId: "session-1",
            state: {
              "eve.harness.turnState": {
                continuations: [
                  {
                    callId: "call-durable",
                    kind: "workflow-tool",
                    onSteer: "keep",
                    state: { toolName: "deploy_async" },
                    version: 1,
                    waiting: { hookTokens: ["hook-wf-1"] },
                  },
                ],
                programs: [
                  {
                    callId: "call-prog",
                    code: "return 1;",
                    event: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
                    toolName: "workflow",
                  },
                ],
                remembered: {
                  '["deploy","prod"]': { interactionId: "ask-old", outcome: "accepted" },
                },
                suspended: [
                  {
                    approved: [
                      {
                        call: {
                          callId: "call-signin",
                          input: { repo: "eve" },
                          toolName: "gh_issue",
                          version: "v2",
                        },
                        interactionId: "ask-signin",
                        responder,
                        signIns: [signInChallenge],
                      },
                    ],
                    endsTurn: true,
                    event: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
                    excludedTools: ["search"],
                    messages: [
                      {
                        content: [
                          {
                            input: { q: "docs" },
                            toolCallId: "call-done",
                            toolName: "lookup",
                            type: "tool-call",
                          },
                          {
                            input: { target: "billing" },
                            toolCallId: "call-ask",
                            toolName: "delete_db",
                            type: "tool-call",
                          },
                          {
                            input: { repo: "eve" },
                            toolCallId: "call-signin",
                            toolName: "gh_issue",
                            type: "tool-call",
                          },
                          {
                            input: { env: "prod" },
                            toolCallId: "call-task",
                            toolName: "deploy",
                            type: "tool-call",
                          },
                          {
                            input: { ms: 500 },
                            toolCallId: "call-durable",
                            toolName: "sleep",
                            type: "tool-call",
                          },
                          {
                            input: { js: "return 1;" },
                            toolCallId: "call-prog",
                            toolName: "workflow",
                            type: "tool-call",
                          },
                        ],
                        role: "assistant",
                      },
                      {
                        content: [
                          {
                            output: { type: "text", value: "found" },
                            toolCallId: "call-done",
                            toolName: "lookup",
                            type: "tool-result",
                          },
                        ],
                        role: "tool",
                      },
                    ],
                    requester: responder,
                    requests: [
                      {
                        call: {
                          callId: "call-ask",
                          input: { target: "billing" },
                          toolName: "delete_db",
                          version: "v3",
                        },
                        callerOnly: true,
                        interactionId: "ask-delete",
                        remember: { key: '["delete_db","billing"]', scope: "session" },
                        request: { kind: "approval", prompt: "Delete billing?" },
                      },
                    ],
                    responseAuthRequiredRequestIds: ["ask-delete"],
                    tasks: [workflowTask],
                  },
                  {
                    event: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
                    messages: [
                      {
                        content: [
                          {
                            input: { id: 1 },
                            toolCallId: "call-prog/0",
                            toolName: "inner_tool",
                            type: "tool-call",
                          },
                        ],
                        role: "assistant",
                      },
                    ],
                    program: { callId: "call-prog" },
                    requests: [],
                    tasks: [],
                  },
                ],
              },
            },
          },
        },
        version: 2,
      },
    };

    const migrated = migrateSessionCheckpoint(stored);
    expect(migrated.kind).toBe("current");
    const turnState = (
      (migrated as { checkpoint: SessionCheckpoint }).checkpoint.sessionState.snapshot as {
        session: { state: Record<string, unknown> };
      }
    ).session.state["eve.harness.turnState"] as Record<string, unknown>;

    expect(turnState).not.toHaveProperty("suspended");
    expect(turnState).not.toHaveProperty("continuations");
    expect(turnState).not.toHaveProperty("programs");
    expect(turnState.remembered).toEqual({
      '["deploy","prod"]': { interactionId: "ask-old", outcome: "accepted" },
    });
    expect(turnState.batches).toEqual([
      {
        assistant: [
          {
            content: [
              {
                input: { q: "docs" },
                toolCallId: "call-done",
                toolName: "lookup",
                type: "tool-call",
              },
              {
                input: { target: "billing" },
                toolCallId: "call-ask",
                toolName: "delete_db",
                type: "tool-call",
              },
              {
                input: { repo: "eve" },
                toolCallId: "call-signin",
                toolName: "gh_issue",
                type: "tool-call",
              },
              {
                input: { env: "prod" },
                toolCallId: "call-task",
                toolName: "deploy",
                type: "tool-call",
              },
              {
                input: { ms: 500 },
                toolCallId: "call-durable",
                toolName: "sleep",
                type: "tool-call",
              },
              {
                input: { js: "return 1;" },
                toolCallId: "call-prog",
                toolName: "workflow",
                type: "tool-call",
              },
            ],
            role: "assistant",
          },
        ],
        endsTurn: true,
        excludedTools: ["search"],
        key: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
        requester: responder,
        work: {
          "call-ask": {
            call: { input: { target: "billing" }, toolName: "delete_db", version: "v3" },
            phase: {
              approval: {
                callerOnly: true,
                interactionId: "ask-delete",
                remember: { key: '["delete_db","billing"]', scope: "session" },
                request: { kind: "approval", prompt: "Delete billing?" },
                responseAuth: true,
              },
              kind: "awaiting_approval",
            },
          },
          "call-done": {
            call: { input: { q: "docs" }, toolName: "lookup" },
            phase: { kind: "settled", result: { type: "text", value: "found" } },
          },
          "call-durable": {
            call: { input: { ms: 500 }, toolName: "sleep" },
            phase: {
              driver: {
                kind: "workflow-tool",
                onSteer: "keep",
                state: { toolName: "deploy_async" },
                version: 1,
                waiting: { hookTokens: ["hook-wf-1"] },
              },
              kind: "running_driver",
            },
          },
          "call-prog": {
            call: { input: { js: "return 1;" }, toolName: "workflow" },
            phase: {
              driver: {
                kind: "code-mode",
                onSteer: "cancel",
                state: {
                  callId: "call-prog",
                  code: "return 1;",
                  event: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
                  toolName: "workflow",
                },
                version: 1,
              },
              kind: "running_driver",
            },
          },
          "call-signin": {
            call: { input: { repo: "eve" }, toolName: "gh_issue", version: "v2" },
            phase: {
              interactionId: "ask-signin",
              kind: "awaiting_sign_in",
              responder,
              signIns: [signInChallenge],
            },
          },
          "call-task": {
            call: { input: { env: "prod" }, toolName: "deploy" },
            phase: { kind: "running_task", task: workflowTask },
          },
        },
      },
      {
        assistant: [
          {
            content: [
              {
                input: { id: 1 },
                toolCallId: "call-prog/0",
                toolName: "inner_tool",
                type: "tool-call",
              },
            ],
            role: "assistant",
          },
        ],
        key: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
        owner: "call-prog",
        work: {
          "call-prog/0": {
            call: { input: { id: 1 }, toolName: "inner_tool" },
            phase: { kind: "pending" },
          },
        },
      },
    ]);
  });

  it("reads interactions from the v19 session projection so settled approvals don't come back", () => {
    const ask = (callId: string, interactionId: string) => ({
      call: { callId, input: {}, toolName: callId },
      interactionId,
      request: { kind: "approval", prompt: `Run ${callId}?` },
    });
    const interaction = (interactionId: string, status: "open" | "settled") => ({
      interactionId,
      introducedAt: 0,
      request: { kind: "approval", prompt: "Run?" },
      startedAt: "1970-01-01T00:00:00.000Z",
      status,
      ...(status === "settled" && { outcome: "declined" }),
    });
    const migrated = migrateSessionCheckpoint({
      ...checkpoint(19),
      sessionState: {
        sessionId: "session-1",
        snapshot: {
          session: {
            sessionId: "session-1",
            state: {
              [PROJECTION]: {
                counters: {},
                view: {
                  interactions: {
                    "ask-declined": interaction("ask-declined", "settled"),
                    "ask-open": interaction("ask-open", "open"),
                  },
                },
              },
              "eve.harness.turnState": {
                remembered: {},
                suspended: [
                  {
                    event: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
                    messages: [
                      {
                        content: [
                          {
                            input: {},
                            toolCallId: "declined",
                            toolName: "declined",
                            type: "tool-call",
                          },
                          { input: {}, toolCallId: "open", toolName: "open", type: "tool-call" },
                        ],
                        role: "assistant",
                      },
                    ],
                    requests: [ask("declined", "ask-declined"), ask("open", "ask-open")],
                    tasks: [],
                  },
                ],
              },
            },
          },
        },
        version: 2,
      },
    });

    const { state } = (
      (migrated as { checkpoint: SessionCheckpoint }).checkpoint.sessionState.snapshot as {
        session: { state: Record<string, { batches: { work: Record<string, unknown> }[] }> };
      }
    ).session;
    const [batch] = state["eve.harness.turnState"]!.batches;
    expect(batch?.work.declined).toEqual({
      call: { input: {}, toolName: "declined" },
      phase: {
        kind: "settled",
        result: { reason: "Tool execution was denied.", type: "execution-denied" },
      },
    });
    expect(batch?.work.open).toMatchObject({
      phase: { approval: { interactionId: "ask-open" }, kind: "awaiting_approval" },
    });
  });

  it("keeps a v19 approval Alice already accepted ready to run with her as the responder", () => {
    const alice = { principalId: "alice", principalType: "user" };
    const migrated = migrateSessionCheckpoint({
      ...checkpoint(19),
      sessionState: {
        sessionId: "session-1",
        snapshot: {
          session: {
            sessionId: "session-1",
            state: {
              [PROJECTION]: {
                counters: {},
                view: {
                  interactions: {
                    "ask-deploy": {
                      cause: { responseId: "response-alice" },
                      interactionId: "ask-deploy",
                      introducedAt: 0,
                      outcome: "accepted",
                      request: { kind: "approval", prompt: "Deploy?" },
                      status: "settled",
                    },
                  },
                },
              },
              "eve.runtime.hitl.requests": {
                responders: { "response-alice": { expiresAt: 0, responder: alice } },
              },
              "eve.harness.turnState": {
                remembered: {},
                suspended: [
                  {
                    event: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
                    messages: [
                      {
                        content: [
                          {
                            input: {},
                            toolCallId: "deploy",
                            toolName: "deploy",
                            type: "tool-call",
                          },
                        ],
                        role: "assistant",
                      },
                    ],
                    requests: [
                      {
                        call: { callId: "deploy", input: {}, toolName: "deploy" },
                        interactionId: "ask-deploy",
                        request: { kind: "approval", prompt: "Deploy?" },
                      },
                    ],
                    tasks: [],
                  },
                ],
              },
            },
          },
        },
        version: 2,
      },
    });

    const { state } = (
      (migrated as { checkpoint: SessionCheckpoint }).checkpoint.sessionState.snapshot as {
        session: { state: Record<string, { batches: { work: Record<string, unknown> }[] }> };
      }
    ).session;
    expect(state["eve.harness.turnState"]!.batches[0]?.work.deploy).toEqual({
      call: { input: {}, toolName: "deploy" },
      phase: { interactionId: "ask-deploy", kind: "ready", responder: alice },
    });
  });

  it("keeps persisted call ids named after Object.prototype members as plain work entries", () => {
    const call = (toolCallId: string) => ({
      input: {},
      toolCallId,
      toolName: "lookup",
      type: "tool-call",
    });
    const migrated = migrateSessionCheckpoint({
      ...checkpoint(19),
      sessionState: {
        sessionId: "session-1",
        snapshot: {
          session: {
            sessionId: "session-1",
            state: {
              "eve.harness.turnState": {
                remembered: {},
                suspended: [
                  {
                    event: { sequence: 1, stepIndex: 0, turnId: "turn_1" },
                    messages: [
                      { content: [call("__proto__"), call("constructor")], role: "assistant" },
                      {
                        content: [
                          {
                            output: { type: "text", value: "done" },
                            toolCallId: "__proto__",
                            toolName: "lookup",
                            type: "tool-result",
                          },
                        ],
                        role: "tool",
                      },
                    ],
                    requests: [],
                    tasks: [{ callId: "constructor", taskId: "task_1", toolName: "lookup" }],
                  },
                ],
              },
            },
          },
        },
        version: 2,
      },
    });

    const { state } = (
      (migrated as { checkpoint: SessionCheckpoint }).checkpoint.sessionState.snapshot as {
        session: { state: Record<string, { batches: { work: Record<string, unknown> }[] }> };
      }
    ).session;
    const work = state["eve.harness.turnState"]!.batches[0]!.work;
    expect(Object.getPrototypeOf(work)).toBe(Object.prototype);
    expect(Object.keys(work).sort()).toEqual(["__proto__", "constructor"]);
    expect(Object.getOwnPropertyDescriptor(work, "__proto__")?.value).toMatchObject({
      phase: { kind: "settled", result: { type: "text", value: "done" } },
    });
    expect(work.constructor).toMatchObject({ phase: { kind: "running_task" } });
    expect(({} as Record<string, unknown>).phase).toBeUndefined();
  });

  it.each([9, SESSION_CHECKPOINT_VERSION + 1])("refuses checkpoint version %s", (version) => {
    expect(migrateSessionCheckpoint({ ...eve069Checkpoint(), version })).toMatchObject({
      kind: "incompatible",
    });
  });
});

describe("migrateSessionCheckpoint from an owner before v27", () => {
  it("imports a checkpoint written by an eve 0.69 owner", () => {
    expect(migrateSessionCheckpoint(eve069Checkpoint())).toEqual({
      kind: "pre-v27",
      imported: {
        checkpoint: {
          admittedDeliveryKeys: [],
          capabilities: { requestInput: false },
          history: [
            { content: "Alice asks for a report.", kind: "user", role: "user" },
            { content: [{ text: "Started the report.", type: "text" }], role: "assistant" },
            { content: "The report is ready.", kind: "task.result", role: "user" },
          ],
          serializedContext: {
            ...eve069Checkpoint().serializedContext,
            "eve.capabilities": { requestInput: false },
            "eve.earlierRemoteCaller": 1,
          },
          sessionState: {
            continuationToken: "",
            hasProxyInputRequests: false,
            sessionId: "session-1",
            snapshot: {
              session: {
                agent: { system: "Be helpful." },
                continuationToken: "",
                sandboxState: { session: null },
                sessionId: "session-1",
                state: {},
              },
            },
            version: 2,
          },
          sessionTimeoutMs: false,
          version: SESSION_CHECKPOINT_VERSION,
        },
        turnCount: 1,
      },
    });
  });

  it("keeps an eve 0.83 session's identity and authored state, not its framework records", () => {
    const result = migrateSessionCheckpoint(
      eve083Checkpoint(
        {
          "app.counter": 4,
          "eve.harness.turnState": { grants: ["deploy:api"], suspended: [] },
          "eve:mount.v1:notes:draft": "Bob's notes",
        },
        { "eve.sessionCallback": CALLBACK },
      ),
    );
    if (result.kind !== "pre-v27") throw new Error(JSON.stringify(result));
    const { checkpoint, turnCount } = result.imported;
    expect(turnCount).toBe(3);
    expect(checkpoint.admittedDeliveryKeys).toEqual(["delivery-3"]);
    expect(checkpoint.sessionState.snapshot.session.state).toEqual({
      "app.counter": 4,
      "eve:mount.v1:notes:draft": "Bob's notes",
    });
    expect(checkpoint.serializedContext).toMatchObject({
      "eve.earlierRemoteCaller": 2,
      "eve.sessionCallback": CALLBACK,
    });
  });

  it.each([
    ["a turn is still open", { [PROJECTION]: { activeTurnId: "turn_2", nextSequence: 3 } }],
    ["its turn position is malformed", { [PROJECTION]: { nextSequence: -1 } }],
  ])("keeps the session on its owner while %s", (_name, state) => {
    const saved = eve083Checkpoint(state);
    const before = structuredClone(saved);
    expect(migrateSessionCheckpoint(saved)).toMatchObject({ kind: "incompatible" });
    expect(saved).toEqual(before);
  });

  describe("a session that delegated", () => {
    const run = { hookToken: "helper-hook", runId: "helper-run", started: true };
    const idle = {
      calls: [],
      id: "helper-1",
      kind: "agent",
      name: "helper",
      resumable: true,
      results: [],
      run,
    };
    const withTasks = (...tasks: object[]) =>
      migrateSessionCheckpoint(eve083Checkpoint({ "eve.taskTable": { tasks, version: 1 } }));

    it("moves past an idle subagent and lists its run to end", () => {
      const result = withTasks(idle, { ...idle, id: "done", run: undefined });
      if (result.kind !== "pre-v27") throw new Error(JSON.stringify(result));
      expect(result.imported.retiredRuns).toEqual([
        { hookToken: "helper-hook", runId: "helper-run" },
      ]);
      expect(result.imported.checkpoint.sessionState.snapshot.session.state).toEqual({});
    });

    it.each([
      ["a task still runs", { ...idle, resumable: false }, "session holds a running task"],
      [
        "a subagent is working",
        { ...idle, calls: [{ callId: "call-2", turnId: "turn_2" }] },
        "session holds a running task",
      ],
      [
        "a subagent's run hasn't started",
        { ...idle, run: { ...run, started: false } },
        "session holds a running task",
      ],
      [
        "a finished task's result is unread",
        { ...idle, results: [{ output: "Done.", status: "completed" }], run: undefined },
        "session holds task results the model hasn't read",
      ],
    ])("leaves the session to its owner while %s", (_name, task, reason) => {
      expect(withTasks(idle, task)).toEqual({
        detail: `checkpoint version 17: ${reason}`,
        kind: "busy",
      });
    });
  });

  it("drops the retired eve.work slot when upgrading from checkpoint version 20 to 21", () => {
    const base = eve083Checkpoint({
      "eve.harness.requestEnvelopeTokens": 512,
      "eve.work": { calls: [], tasks: [], version: 1 },
    });
    const migrated = migrateSessionCheckpoint({ ...base, version: 20 });
    expect(migrated.kind).toBe("current");
    if (migrated.kind !== "current") return;
    expect(migrated.checkpoint.version).toBe(SESSION_CHECKPOINT_VERSION);
    const sessionState = (
      migrated.checkpoint.sessionState as {
        snapshot: { session: { state: Record<string, unknown> } };
      }
    ).snapshot.session.state;
    expect(sessionState).not.toHaveProperty("eve.work");
    expect(sessionState["eve.harness.requestEnvelopeTokens"]).toBe(512);
  });

  it("omits raw v20 task.results output and error details during migration across active and idle turns", () => {
    const legacyWork = {
      calls: [],
      tasks: [
        {
          calls: [],
          id: "finished-1",
          kind: "tool",
          name: "audit",
          results: [
            { output: { ok: true, secretToken: "sk-live-secret-123" }, status: "completed" },
          ],
          resumable: false,
        },
        {
          calls: [],
          id: "serve-1",
          kind: "tool",
          name: "worker",
          results: [{ error: "DB_PASSWORD=top-secret-db-pass", status: "failed" }],
          resumable: true,
          run: { hookToken: "eve:task:s:serve-1", runId: "wrun_serve_1", started: true },
        },
      ],
      version: 1,
    };

    const idleUpgraded = migrateSessionCheckpoint({
      ...eve083Checkpoint({ "eve.work": legacyWork }),
      version: 20,
    });
    expect(idleUpgraded.kind).toBe("current");
    if (idleUpgraded.kind !== "current") return;
    const idleTurn = (
      idleUpgraded.checkpoint.sessionState as {
        snapshot: { session: { state: Record<string, unknown> } };
      }
    ).snapshot.session.state["eve.harness.turnState"] as {
      detached?: readonly unknown[];
      queued?: { message?: string };
    };
    expect(idleTurn.queued?.message).toContain(
      '<task_result id="finished-1" tool="audit" status="completed">',
    );
    expect(idleTurn.queued?.message).toContain(
      '<task_result id="serve-1" tool="worker" status="failed">',
    );
    expect(idleTurn.queued?.message).not.toContain("sk-live-secret-123");
    expect(idleTurn.queued?.message).not.toContain("top-secret-db-pass");
    expect(idleTurn.detached).toHaveLength(1);

    const activeUpgraded = migrateSessionCheckpoint({
      ...eve083Checkpoint({
        [PROJECTION]: {
          nextSequence: 1,
          started: true,
          view: { turns: { turn_0: { status: "running" } } },
        },
        "eve.work": legacyWork,
      }),
      version: 20,
    });
    expect(activeUpgraded.kind).toBe("current");
    if (activeUpgraded.kind !== "current") return;
    const appended = activeUpgraded.checkpoint.history.at(-1);
    expect(appended).toMatchObject({
      kind: "task.result",
      metadata: { "eve.turn": "turn_0" },
      role: "user",
    });
    const serialized = JSON.stringify(appended);
    expect(serialized).toContain("finished-1");
    expect(serialized).toContain("serve-1");
    expect(serialized).not.toContain("sk-live-secret-123");
    expect(serialized).not.toContain("top-secret-db-pass");
  });

  it("preserves saved auth and agentContext on v20 held serve calls and fails closed when auth is missing", () => {
    const bob = {
      attributes: {},
      authenticator: "slack",
      principalId: "bob",
      principalType: "user",
    };
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "alice",
      principalType: "user",
    };
    const savedAuth = { current: bob, initiator: alice, steeredBy: [bob] };
    const savedAgentContext = { agents: {}, dynamicSelections: {}, parent: { callId: "call-2" } };
    const upgraded = migrateSessionCheckpoint({
      ...eve083Checkpoint({
        "eve.work": {
          calls: [],
          tasks: [
            {
              calls: [
                { callId: "call-1", turnId: "turn_0" },
                { callId: "call-2", turnId: "turn_0" },
                { callId: "call-no-auth", turnId: "turn_0" },
              ],
              held: [
                {
                  call: {
                    agentContext: savedAgentContext,
                    auth: savedAuth,
                    callId: "call-2",
                    executeInput: { message: "follow up", target: "worker" },
                    input: { job: "beta" },
                    sequence: 0,
                    stepIndex: 1,
                    turnId: "turn_0",
                  },
                  kind: "call",
                },
                {
                  call: {
                    callId: "call-no-auth",
                    input: { job: "unverified" },
                    sequence: 0,
                    stepIndex: 2,
                    turnId: "turn_0",
                  },
                  kind: "call",
                },
                { kind: "cancel", reason: "user-stopped" },
              ],
              id: "worker-abc",
              kind: "tool",
              name: "worker",
              results: [],
              resumable: true,
              run: { hookToken: "eve:task:s:worker-abc", runId: "wrun_1", started: false },
            },
          ],
          version: 1,
        },
      }),
      version: 20,
    });
    expect(upgraded.kind).toBe("current");
    if (upgraded.kind !== "current") return;
    const turnState = (
      upgraded.checkpoint.sessionState as {
        snapshot: { session: { state: Record<string, unknown> } };
      }
    ).snapshot.session.state["eve.harness.turnState"] as {
      detached?: readonly { state?: Record<string, unknown> }[];
      queued?: { message?: string };
    };
    expect(turnState.detached?.[0]?.state).toMatchObject({
      activeCalls: [
        { callId: "call-1", turnId: "turn_0" },
        { callId: "call-2", turnId: "turn_0" },
      ],
      heldCommands: [
        {
          agentContext: savedAgentContext,
          auth: savedAuth,
          callId: "call-2",
          executeInput: { message: "follow up", target: "worker" },
          input: { job: "beta" },
          kind: "call",
          sequence: 0,
          stepIndex: 1,
          turnId: "turn_0",
        },
        { kind: "cancel", reason: "user-stopped" },
      ],
      started: false,
    });
    expect(turnState.queued?.message).toContain(
      '<task_result id="worker-abc" tool="worker" status="failed">',
    );
    expect(turnState.queued?.message).toContain("authorization context was unavailable");
  });
});

const PROJECTION = "eve.harness.sessionProjection";

const CALLBACK = {
  callId: "call-0",
  subagentName: "research",
  token: "callback-token",
  url: "https://caller.example/eve/v1/callback/callback-token",
};

function eve083Checkpoint(state: Record<string, unknown>, context: Record<string, unknown> = {}) {
  return {
    admittedDeliveryKeys: ["delivery-3"],
    history: [{ content: "Alice asks for the weekly report.", kind: "user", role: "user" }],
    serializedContext: {
      "eve.bundle": { source: { kind: "bundled" } },
      "eve.stateLayout": 1,
      ...context,
    },
    sessionState: {
      continuationToken: "token",
      hasProxyInputRequests: false,
      sessionId: "session-1",
      snapshot: {
        session: {
          compaction: { lastKnownInputTokens: 1200 },
          continuationToken: "token",
          sessionId: "session-1",
          state: {
            [PROJECTION]: { nextSequence: 3, started: true, turns: {} },
            ...state,
          },
        },
      },
      version: 2,
    },
    sessionTimeoutMs: 60_000,
    version: 17,
  };
}

function eve069Checkpoint() {
  return {
    serializedContext: {
      "eve.auth": null,
      "eve.bundle": { source: { kind: "bundled" } },
      "eve.channel": { kind: "http", state: {} },
      "eve.legacyRemoteAgentCaller": { taskId: "caller-task" },
      "eve.sessionCallback": CALLBACK,
      "eve.sessionTitle": "Alice asks for a report.",
      "eve.stateLayout": 1,
    },
    sessionState: {
      continuationToken: "",
      emissionState: { sessionStarted: true, sequence: 1, stepIndex: 0, turnId: "" },
      hasProxyInputRequests: false,
      sessionId: "session-1",
      snapshot: {
        session: {
          agent: { system: "Be helpful." },
          continuationToken: "",
          history: [
            { content: "Alice asks for a report.", kind: "user", role: "user" },
            { content: [{ text: "Started the report.", type: "text" }], role: "assistant" },
            { content: "The report is ready.", kind: "task.result", role: "user" },
          ],
          sandboxState: { session: null },
          sessionId: "session-1",
          state: { "eve.harness.requestEnvelopeTokens": 2483.5 },
        },
      },
      version: 1,
    },
    sessionTimeoutMs: false,
    version: 10,
  };
}
