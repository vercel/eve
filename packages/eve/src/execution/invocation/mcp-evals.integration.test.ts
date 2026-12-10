// @linux-only: in-process MCP loopback, annotations, approval, input-limits, skill-files, and tool-session evals
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { mcpChannel } from "#channels/mcp/index.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import {
  defineDynamic as defineDynamicConnection,
  defineMcpClientConnection,
} from "#public/connections/index.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { createAgent } from "#embed/create-agent.js";
import { eveChannel } from "#eve-channel/index.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import {
  mockModel,
  type MockModelRequest,
  type MockModelResponse,
  type MockModelToolCall,
} from "#evals/mock-model.js";
import type { EveEvalTargetHandle } from "#evals/types.js";
import { always } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

const USER_HEADER = "x-eve-fixture-user";
const SERVICE_ID = "maple-router";
const SERVICE_TOKEN = "agent-mcp-fixture-service-token";
const LOOPBACK_CONNECTION = "loopback";
const MCP_PATH = "/eve/v1/mcp";
const MCP_PROTOCOL_VERSION = "2026-07-28";
const DESTRUCTIVE_DENIAL = "The front desk does not run tools the server marks destructive.";
const NOTE_PATH = "front-desk-note.txt";
const CALL_TOOL = "eve__tool";
const PUBLISH_DIRECTIVE = /MCP_PUBLISH "([^"]+)"/u;

const LOGO_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const EMPTY_MD_BYTES = new Uint8Array(0);
const LATIN1_MD_BYTES = Uint8Array.from([
  0x43, 0x61, 0x66, 0xe9, 0x20, 0x6b, 0x65, 0x6e, 0x6e, 0x65, 0x6c, 0x0a,
]);

function directiveCall(message: string): MockModelToolCall | undefined {
  if (message.includes("MCP_WHOAMI")) {
    return {
      id: "mcp-whoami",
      input: { input: {}, name: `${LOOPBACK_CONNECTION}__whoami` },
      name: CALL_TOOL,
    };
  }
  if (message.includes("MCP_CANCEL")) {
    return {
      id: "mcp-cancel",
      input: {
        input: { invocationId: "inv_front_desk" },
        name: `${LOOPBACK_CONNECTION}__agent_cancel`,
      },
      name: CALL_TOOL,
    };
  }
  const notice = PUBLISH_DIRECTIVE.exec(message)?.[1];
  if (notice !== undefined) {
    return {
      id: "mcp-publish",
      input: { input: { notice }, name: `${LOOPBACK_CONNECTION}__publish_notice` },
      name: CALL_TOOL,
    };
  }
  return undefined;
}

function respond(request: MockModelRequest): MockModelResponse | string {
  const message = request.lastUserMessage ?? "";
  const call = directiveCall(message);
  if (call === undefined) return `Mock reply: ${message}`;
  const result = request.toolResults.find((entry) => entry.id === call.id);
  if (result !== undefined) return `${call.id}: ${result.isError ? "failed" : "done"}`;
  return { toolCalls: [call] };
}

const mentions = (text: string) => (value: unknown) => JSON.stringify(value).includes(text);

async function callMcpToolSession(
  target: EveEvalTargetHandle,
  name: string,
  args: Record<string, unknown>,
  key: string,
): Promise<{ readonly structuredContent?: unknown }> {
  const response = await target.fetch(MCP_PATH, {
    body: JSON.stringify({
      id: crypto.randomUUID(),
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        _meta: {
          "dev.eve/tool-session": key,
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { "dev.eve/tool-sessions": {} },
          },
          "io.modelcontextprotocol/clientInfo": { name: "front-desk", version: "0.0.0" },
          "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        },
        arguments: args,
        name,
      },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${SERVICE_TOKEN}`,
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-name": name,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    },
    method: "POST",
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`tools/call ${name}: HTTP ${response.status}: ${body}`);
  const data = response.headers.get("content-type")?.includes("text/event-stream")
    ? body
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length)
    : body;
  if (data === undefined) throw new Error(`tools/call ${name} returned no event.`);
  return (JSON.parse(data) as { readonly result: { readonly structuredContent?: unknown } }).result;
}

describe("MCP loopback and channel defineEval suite (in-process over createAgent)", () => {
  it("covers annotations denial, approval failure, principal forwarding, input limits, binary skill files, and shared tool-session sandboxes", async () => {
    let loopbackMcpUrl = "";

    const agent = await createAgent({
      channels: {
        eve: eveChannel({
          auth: (request) => {
            const principalId = request.headers.get(USER_HEADER) ?? "e2e-mcp";
            return {
              allowAgentInfo: true,
              attributes: {},
              authenticator: "e2e-fixture",
              issuer: "e2e",
              principalId,
              principalType: "user",
              subject: principalId,
            };
          },
        }),
        mcp: mcpChannel({
          auth: (request) =>
            request.headers.get("authorization") === `Bearer ${SERVICE_TOKEN}`
              ? {
                  attributes: {},
                  authenticator: "e2e-fixture",
                  principalId: SERVICE_ID,
                  principalType: "service",
                }
              : null,
          skills: true,
          tools: true,
          trustedForwarders: (forwarder) =>
            forwarder.authenticator === "e2e-fixture" && forwarder.principalId === SERVICE_ID,
        }),
      },
      connections: {
        [LOOPBACK_CONNECTION]: defineDynamicConnection(() =>
          defineMcpClientConnection({
            approval: ({ toolAnnotations }) =>
              toolAnnotations?.destructiveHint === true
                ? { reason: DESTRUCTIVE_DENIAL, type: "denied" }
                : "not-applicable",
            description: "The Maple Street kennel agent's own tools, reached over its MCP channel.",
            forwardPrincipal: true,
            headers: { authorization: `Bearer ${SERVICE_TOKEN}` },
            url: loopbackMcpUrl,
          }),
        ),
      },
      instructions: "Handle front-desk requests through loopback MCP tools.",
      model: mockModel({ modelId: "agent-mcp-in-process", respond }),
      modelContextWindowTokens: 128_000,
      name: "agent-mcp-in-process",
      sandbox: JustBashSandbox.environment(),
      skills: {
        "kennel-handbook": defineSkill({
          content: "# Kennel Handbook\nFront-desk reference.",
          description: "Front-desk kennel handbook with binary and non-UTF8 files.",
          files: {
            "assets/logo.png": LOGO_PNG_BYTES,
            "references/empty.md": EMPTY_MD_BYTES,
            "references/latin1.md": LATIN1_MD_BYTES,
          },
        }),
      },
      tools: {
        publish_notice: defineTool({
          approval: always(),
          description: "Publish a notice on the kennel's front-desk board.",
          execute: async ({ notice }, ctx) => ({
            by: ctx.session.auth.current?.principalId ?? null,
            published: notice,
          }),
          inputSchema: z.object({ notice: z.string() }),
        }),
        read_note: defineTool({
          description: "Read the note the previous shift left in the sandbox workspace.",
          execute: async (_input, ctx) => {
            const sandbox = await ctx.getSandbox();
            const result = await sandbox.run({ command: `cat ${NOTE_PATH}` });
            if (result.exitCode !== 0) throw new Error(`Reading the note failed: ${result.stderr}`);
            return { text: result.stdout };
          },
          inputSchema: z.object({}),
        }),
        whoami: defineTool({
          description: "Report who this call runs as and which service forwarded it.",
          execute: async (_input, ctx) => {
            const current = ctx.session.auth.current;
            return {
              forwardedBy: current?.attributes["eve:forwarded-by"] ?? null,
              principalId: current?.principalId ?? null,
              principalType: current?.principalType ?? null,
            };
          },
          inputSchema: z.object({}),
        }),
        write_note: defineTool({
          description: "Leave a note for the next shift in the sandbox workspace.",
          execute: async ({ text }, ctx) => {
            const sandbox = await ctx.getSandbox();
            await sandbox.writeTextFile({ content: text, path: NOTE_PATH });
            return { written: text };
          },
          inputSchema: z.object({ text: z.string() }),
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    loopbackMcpUrl = `${harness.url}${MCP_PATH}`;
    try {
      const cases = [
        {
          evaluation: defineEval({
            description: "Connection approval policy denies tools marked destructive.",
            async test(t) {
              const cancelled = await t.send(
                "Alice asks the front desk to stop yesterday's kennel report run. MCP_CANCEL",
              );
              cancelled.expectOk();
              cancelled.notEvent("interaction.opened");
              cancelled.calledTool("loopback__agent_cancel", {
                count: 1,
                output: mentions(DESTRUCTIVE_DENIAL),
                status: "rejected",
              });
            },
          }),
          id: "agent-mcp/annotations",
        },
        {
          evaluation: defineEval({
            description:
              "A tool requiring approval fails cleanly over MCP without running or opening an interaction.",
            async test(t) {
              const turn = await t.send(
                'Alice drafts the weekend notice. MCP_PUBLISH "The lobby closes early on Sunday."',
              );
              turn.expectOk();
              turn.notEvent("interaction.opened");
              turn.calledTool("loopback__publish_notice", {
                count: 1,
                output: mentions(
                  "needs a person's approval, which this MCP channel cannot ask for",
                ),
                status: "failed",
              });
              turn.calledTool("loopback__publish_notice", { count: 0 });
            },
          }),
          id: "agent-mcp/approval",
        },
        {
          evaluation: defineEval({
            description: "Loopback MCP call forwards the caller principal as structured output.",
            async test(t) {
              const turn = await t.send(
                "Alice checks which account the kennel tools see her as. MCP_WHOAMI",
                { headers: { [USER_HEADER]: "alice" } },
              );
              turn.expectOk();
              turn.calledTool("loopback__whoami", {
                count: 1,
                output: (value) =>
                  isDeepStrictEqual(value, {
                    forwardedBy: SERVICE_ID,
                    principalId: "alice",
                    principalType: "user",
                  }),
              });
            },
          }),
          id: "agent-mcp/call",
        },
        {
          evaluation: defineEval({
            description: "MCP channel rejects oversized collection inputs at the limit.",
            async test(t) {
              for (const length of [0, 10_000]) {
                const response = await t.target.fetch(MCP_PATH, {
                  body: JSON.stringify({
                    id: 1,
                    jsonrpc: "2.0",
                    method: "tools/call",
                    params: {
                      _meta: {
                        "io.modelcontextprotocol/clientCapabilities": {},
                        "io.modelcontextprotocol/clientInfo": {
                          name: "front-desk",
                          version: "0.0.0",
                        },
                        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                      },
                      arguments: { entries: Array.from({ length }, () => 1) },
                      name: "whoami",
                    },
                  }),
                  headers: {
                    accept: "application/json, text/event-stream",
                    authorization: `Bearer ${SERVICE_TOKEN}`,
                    "content-type": "application/json",
                    "mcp-method": "tools/call",
                    "mcp-name": "whoami",
                    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
                  },
                  method: "POST",
                });
                const body = (await response.json()) as {
                  readonly result?: {
                    readonly content?: { readonly text?: string }[];
                    readonly isError?: boolean;
                  };
                };
                await t.require(response.status, equals(200));
                await t.require(body.result?.isError === true, equals(length > 0));
                if (length > 0) {
                  await t.require(
                    body.result?.content?.[0]?.text?.includes("maximum of 10000 elements"),
                    equals(true),
                  );
                }
              }
            },
          }),
          id: "agent-mcp/input-limits",
        },
        {
          evaluation: defineEval({
            description:
              "MCP resources/read serves binary, empty, and non-UTF8 skill files byte-for-byte.",
            async test(t) {
              const expectedFiles: ReadonlyArray<readonly [string, Uint8Array]> = [
                ["assets/logo.png", LOGO_PNG_BYTES],
                ["references/empty.md", EMPTY_MD_BYTES],
                ["references/latin1.md", LATIN1_MD_BYTES],
              ];
              for (const [path, authored] of expectedFiles) {
                const uri = `skill://kennel-handbook/${path}`;
                const response = await t.target.fetch(MCP_PATH, {
                  body: JSON.stringify({
                    id: 1,
                    jsonrpc: "2.0",
                    method: "resources/read",
                    params: {
                      _meta: {
                        "io.modelcontextprotocol/clientCapabilities": {},
                        "io.modelcontextprotocol/clientInfo": {
                          name: "front-desk",
                          version: "0.0.0",
                        },
                        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
                      },
                      uri,
                    },
                  }),
                  headers: {
                    accept: "application/json, text/event-stream",
                    authorization: `Bearer ${SERVICE_TOKEN}`,
                    "content-type": "application/json",
                    "mcp-method": "resources/read",
                    "mcp-name": uri,
                    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
                  },
                  method: "POST",
                });
                const body = (await response.json()) as {
                  readonly result?: {
                    readonly contents?: { readonly blob?: string; readonly text?: string }[];
                  };
                };
                const [content] = body.result?.contents ?? [];
                const served =
                  content?.blob !== undefined
                    ? Buffer.from(content.blob, "base64")
                    : Buffer.from(content?.text ?? "\u0000missing", "utf8");
                await t.require(
                  { bytes: served.toString("hex"), path },
                  equals({ bytes: Buffer.from(authored).toString("hex"), path }),
                );
              }
            },
          }),
          id: "agent-mcp/skill-files",
        },
        {
          evaluation: defineEval({
            description: "Two MCP tool calls sharing a tool-session key share a sandbox workspace.",
            async test(t) {
              const key = `alice-front-desk-${crypto.randomUUID()}`;
              const text = `Feed Biscuit at 18:00 (${crypto.randomUUID()}).`;

              const wrote = await callMcpToolSession(t.target, "write_note", { text }, key);
              await t.require(wrote?.structuredContent, equals({ written: text }));

              const read = await callMcpToolSession(t.target, "read_note", {}, key);
              await t.require(read?.structuredContent, equals({ text }));
            },
          }),
          id: "agent-mcp/tool-session",
        },
      ];

      for (const { evaluation, id } of cases) {
        const res = await harness.run({ ...evaluation, id });
        expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
        expect(res.verdict, `${id} verdict`).toBe("passed");
      }
    } finally {
      await harness.close();
    }
  }, 60_000);
});
