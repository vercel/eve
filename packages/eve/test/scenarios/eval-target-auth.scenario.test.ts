import { createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { extractBearerToken, verifyJwtHmac, withAuthChallenges } from "#channels/auth.js";
import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { createAgent } from "#embed/create-agent.js";
import { createEvalClient } from "#evals/cli/eval-client.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel } from "#evals/mock-model.js";
import { executeEval } from "#evals/runner/execute-eval.js";
import { resolveEvalTargetHandle } from "#evals/target.js";
import { eveChannel } from "#eve-channel/index.js";
import { always } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

const TOKEN = {
  audience: "agent-eval-target-auth",
  issuer: "https://auth.fixture.invalid",
  lifetimeSeconds: 2,
  secret: "agent-eval-target-auth-fixture-secret",
  subject: "alice",
} as const;

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function mintToken(issuedAt = Math.floor(Date.now() / 1000)): string {
  const body = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    aud: TOKEN.audience,
    exp: issuedAt + TOKEN.lifetimeSeconds,
    iat: issuedAt,
    iss: TOKEN.issuer,
    sub: TOKEN.subject,
  })}`;
  return `${body}.${createHmac("sha256", TOKEN.secret).update(body).digest("base64url")}`;
}

const outlive = () => sleep((TOKEN.lifetimeSeconds + 1) * 1_000);

describe("eval targetAuth short-lived token refresh", () => {
  it("mints a fresh bearer token for every request across an eval that outlives a 2s JWT", async () => {
    const previousEveDev = process.env.EVE_DEV;
    process.env.EVE_DEV = "1";

    const agent = await createAgent({
      channels: {
        eve: eveChannel({
          auth: withAuthChallenges(
            async (request) => {
              const result = await verifyJwtHmac(
                extractBearerToken(request.headers.get("authorization")),
                {
                  algorithm: "HS256",
                  audiences: [TOKEN.audience],
                  clockSkewSeconds: 0,
                  issuer: TOKEN.issuer,
                  secret: TOKEN.secret,
                },
              );
              if (!result.ok) return null;
              return {
                ...result.sessionAuth,
                allowAgentInfo: true,
                allowToolStubs: true,
                principalType: "user" as const,
              };
            },
            [{ scheme: "Bearer" }],
          ),
        }),
      },
      instructions: "Look up tickets and save notes.",
      model: mockModel({
        modelId: "eval-target-auth-model",
        respond(request) {
          const result = request.toolResults.at(-1);
          if (request.messages.at(-1)?.role === "tool") return JSON.stringify(result?.output);
          const message = request.lastUserMessage ?? "";
          if (message.startsWith("Save a note")) {
            return {
              toolCalls: [{ input: { id: "T-1", note: "Called Alice." }, name: "save_note" }],
            };
          }
          return { toolCalls: [{ input: { id: "T-1" }, name: "lookup_ticket" }] };
        },
      }),
      modelContextWindowTokens: 128_000,
      name: "eval-target-auth-scenario",
      sandbox: JustBashSandbox.environment(),
      tools: {
        lookup_ticket: defineTool({
          description: "Look up a ticket by ID.",
          execute: async ({ id }) => ({ id, marker: "LIVE" }),
          inputSchema: z.object({ id: z.string() }),
        }),
        save_note: defineTool({
          approval: always(),
          description: "Save a note on a ticket.",
          execute: async ({ id, note }) => ({ id, note, saved: true }),
          inputSchema: z.object({ id: z.string(), note: z.string() }),
        }),
      },
    });

    const server = await startInProcessHttpServer({ agent, host: "127.0.0.1", port: 0 });
    try {
      const targetAuth = { bearer: () => mintToken() };
      const client = await createEvalClient({ kind: "local", url: server.url }, { targetAuth });
      const target = await resolveEvalTargetHandle({
        client,
        kind: "local",
        url: server.url,
      });

      const result = await executeEval({
        client,
        evaluation: {
          ...defineEval({
            description:
              "targetAuth mints a fresh token for every request across an eval that outlives one.",
            async test(t) {
              const firstToken = mintToken();
              const session = await t.session({
                stubs: [
                  {
                    id: "ticket",
                    outcome: { response: { marker: "STUBBED" } },
                    tool: "lookup_ticket",
                  },
                ],
              });

              const lookup = await session.send("Look up ticket T-1 and report its marker.");
              lookup.expectOk();
              lookup.calledTool("lookup_ticket", { count: 1, output: { marker: "STUBBED" } });

              await outlive();
              const expired = await t.target.fetch("/eve/v1/info", {
                headers: { authorization: `Bearer ${firstToken}` },
              });
              await t.require(expired.status, equals(401));

              const asking = await session.send("Save a note on ticket T-1 that we called Alice.");
              const { interactionId } = asking.session.requireInteraction({
                toolName: "save_note",
              });

              await outlive();
              const approved = await session.respond([{ interactionId, optionId: "approve" }]);
              approved.expectOk();
              approved.calledTool("save_note", {
                count: 1,
                output: { id: "T-1", note: "Called Alice.", saved: true },
                status: "completed",
              });

              await outlive();
              t.succeeded();
            },
          }),
          id: "eval-target-auth/short-lived-token",
        },
        target,
        timeoutMs: 30_000,
      });

      expect(result.error).toBeUndefined();
      expect(result.verdict).toBe("passed");
    } finally {
      await server.close();
      if (previousEveDev === undefined) delete process.env.EVE_DEV;
      else process.env.EVE_DEV = previousEveDev;
    }
  }, 30_000);
});
