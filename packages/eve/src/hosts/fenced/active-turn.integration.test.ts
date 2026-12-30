import { describe, expect, it } from "vitest";
import { z } from "zod";

import { bindChannelSessionOperations } from "#channel/channel-operations.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createAgent as createServerAgent } from "#hosts/runtime/server-runtime.js";
import { defineChannel, POST } from "#public/channels/index.js";
import type { ActiveTurnSnapshot } from "#shared/active-turn.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const ALICE_AUTH: SessionAuthContext = {
  attributes: {
    action_token: "alice-secret-action-token",
    email: "alice@example.com",
  },
  authenticator: "test-auth",
  issuer: "test:org",
  principalId: "user_alice",
  principalType: "user",
};

const BOB_AUTH: SessionAuthContext = {
  attributes: {
    action_token: "bob-secret-action-token",
    email: "bob@example.com",
  },
  authenticator: "test-auth",
  issuer: "test:org",
  principalId: "user_bob",
  principalType: "user",
};

async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition.");
}

describe("ActiveTurnSnapshot on FencedActor", () => {
  it("projects no-session, running, detached task, paused approval, cross-principal steeredBy, and settled states without leaking secrets", async () => {
    let releaseFirstModel!: () => void;
    const firstModelEntered = Promise.withResolvers<void>();
    const firstModelGate = new Promise<void>((resolve) => {
      releaseFirstModel = resolve;
    });

    let modelCalls = 0;
    const model = createScriptedModel(
      async (opts) => {
        modelCalls += 1;
        const prompt = JSON.stringify(opts.prompt);
        if (modelCalls === 1) {
          firstModelEntered.resolve();
          await firstModelGate;
          return {
            toolCall: {
              id: "call_bg_bash",
              input: { command: "SECRET_BACKGROUND_COMMAND" },
              name: "bash",
            },
          };
        }
        if (prompt.includes("BACKGROUND_DONE") && prompt.includes("DEPLOY_APPROVED")) {
          return "All tasks finished and deploy succeeded.";
        }
        if (prompt.includes("Bob steer note") && !prompt.includes("DEPLOY_APPROVED")) {
          return {
            toolCall: {
              id: "call_deploy",
              input: { target: "SECRET_PROD_CLUSTER" },
              name: "deploy",
            },
          };
        }
        if (prompt.includes("BACKGROUND_DONE")) {
          return {
            toolCall: {
              id: "call_deploy",
              input: { target: "SECRET_PROD_CLUSTER" },
              name: "deploy",
            },
          };
        }
        return "Waiting for background task.";
      },
      { chunkDelayInMs: null },
    ).model;

    let bgReady = false;
    const bash = defineResumableTool<{ readonly command: string }, { readonly command: string }>({
      description: "Run a detached background shell command.",
      inputSchema: z.object({ command: z.string() }),
      onSteer: "keep",
      resume: (state, _event, ctx) =>
        bgReady
          ? { done: "BACKGROUND_DONE:SECRET_OUTPUT" }
          : { state, wait: { wakeAt: ctx.now() + 50 } },
      start: ({ command }, ctx) => ({
        detach: {
          holdsTurn: true,
          receipt: "Background command started.",
          state: { command },
          taskId: "task_bg_bash",
          wait: { wakeAt: ctx.now() + 50 },
        },
      }),
    });

    const deploy = defineTool({
      approval: () => "user-approval",
      description: "Deploy to cluster.",
      execute: async () => "DEPLOY_APPROVED",
      inputSchema: z.object({ target: z.string() }),
    });

    interface ProbeState {
      readonly room: string;
    }

    const channel = defineChannel<ProbeState, { readonly state: ProbeState }>({
      context: (state) => ({ state }),
      routes: [
        POST("/inspect", async (req, { from, resolveSession }) => {
          const body = (await req.json()) as {
            readonly action: "inspect" | "send" | "steer" | "approve";
            readonly address: string;
            readonly auth?: SessionAuthContext;
            readonly interactionId?: string;
            readonly text?: string;
          };
          const ops = bindChannelSessionOperations({
            address: body.address,
            defaultAuth: body.auth ?? null,
            from,
            resolveSession,
            state: { room: body.address },
          });
          if (body.action === "inspect") {
            const active = await ops.activeTurn();
            const session = await ops.resolveSession();
            const direct = session === undefined ? undefined : await session.getTurnState();
            return Response.json({
              active: active ?? null,
              direct: direct ?? null,
              sessionId: session?.id ?? null,
            });
          }
          if (body.action === "send") {
            const delivery = await ops.send(body.text ?? "hello", { auth: body.auth });
            return Response.json({
              deliveryId: delivery.deliveryId,
              sessionId: delivery.sessionId,
            });
          }
          if (body.action === "steer") {
            const delivery = await ops.send(body.text ?? "steer", {
              auth: body.auth,
              turnPolicy: { mode: "steer", principal: "retain" },
            });
            return Response.json({
              deliveryId: delivery.deliveryId,
              sessionId: delivery.sessionId,
            });
          }
          const delivery = await ops.respond(
            [{ interactionId: body.interactionId!, optionId: "approve" }],
            { auth: body.auth },
          );
          return Response.json({ deliveryId: delivery.deliveryId, sessionId: delivery.sessionId });
        }),
      ],
    });

    const agent = createServerAgent(
      {
        instructions: "Test agent.",
        model,
        modelContextWindowTokens: 128_000,
        tools: { bash, deploy },
      },
      { channels: { probe: channel }, storage: memory() },
    );
    const handler = createChannelHandler(agent, "probe");

    const post = async (payload: Record<string, unknown>) => {
      const response = await handler(
        new Request("https://example.test/eve/v1/probe/inspect", {
          body: JSON.stringify(payload),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        readonly active?: ActiveTurnSnapshot | null;
        readonly direct?: ActiveTurnSnapshot | null;
        readonly sessionId?: string | null;
      };
    };

    try {
      const before = await post({ action: "inspect", address: "room_1" });
      expect(before.active).toBeNull();
      expect(before.direct).toBeNull();
      expect(before.sessionId).toBeNull();

      const started = await post({
        action: "send",
        address: "room_1",
        auth: ALICE_AUTH,
        text: "Run background job",
      });
      const sessionId = started.sessionId!;
      await firstModelEntered.promise;

      const running = await waitFor(async () => {
        const res = await post({ action: "inspect", address: "room_1" });
        return res.active?.status === "running" ? res : undefined;
      });
      expect(running.active).toEqual({
        caller: { id: "user_alice", issuer: "test:org", type: "user" },
        status: "running",
        turnId: "turn_0",
      });
      expect(running.direct).toEqual(running.active);
      expect(JSON.stringify(running.active)).not.toContain("alice-secret-action-token");
      expect(JSON.stringify(running.active)).not.toContain("alice@example.com");

      releaseFirstModel();

      const parkedTasks = await waitFor(async () => {
        const res = await post({ action: "inspect", address: "room_1" });
        return res.active?.status === "paused" && res.active.waitingOn?.includes("tasks")
          ? res
          : undefined;
      });
      expect(parkedTasks.active).toEqual({
        caller: { id: "user_alice", issuer: "test:org", type: "user" },
        status: "paused",
        turnId: "turn_0",
        waitingOn: ["tasks"],
        workingTasks: [{ id: "task_bg_bash", tool: "bash" }],
      });
      expect(parkedTasks.direct).toEqual(parkedTasks.active);
      expect(JSON.stringify(parkedTasks.active)).not.toContain("SECRET_BACKGROUND_COMMAND");

      await post({
        action: "steer",
        address: "room_1",
        auth: BOB_AUTH,
        text: "Bob steer note",
      });

      const steeredApproval = await waitFor(async () => {
        const res = await post({ action: "inspect", address: "room_1" });
        return res.active?.waitingOn?.includes("approval") ? res : undefined;
      });
      expect(steeredApproval.active).toEqual({
        caller: { id: "user_alice", issuer: "test:org", type: "user" },
        status: "paused",
        steeredBy: [{ id: "user_bob", issuer: "test:org", type: "user" }],
        turnId: "turn_0",
        waitingOn: ["approval", "tasks"],
        workingTasks: [{ id: "task_bg_bash", tool: "bash" }],
      });
      expect(steeredApproval.direct).toEqual(steeredApproval.active);
      expect(JSON.stringify(steeredApproval.active)).not.toContain("bob-secret-action-token");
      expect(JSON.stringify(steeredApproval.active)).not.toContain("SECRET_PROD_CLUSTER");

      const snap = await agent.session(sessionId).snapshot();
      const approvalInteraction = snap.pending.find((item) => item.request.kind === "approval");
      expect(approvalInteraction).toBeDefined();

      await post({
        action: "approve",
        address: "room_1",
        auth: ALICE_AUTH,
        interactionId: approvalInteraction!.interactionId,
      });

      bgReady = true;
      await waitFor(async () => {
        await agent.session(sessionId).wake();
        const res = await post({ action: "inspect", address: "room_1" });
        return res.active?.status === "idle" ? res : undefined;
      });

      const settled = await post({ action: "inspect", address: "room_1" });
      expect(settled.active).toEqual({ status: "idle" });
      expect(settled.direct).toEqual({ status: "idle" });
    } finally {
      await agent.close();
    }
  });
});
