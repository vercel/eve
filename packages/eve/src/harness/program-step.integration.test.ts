import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { installWorkflowSandboxRuntime } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { createStatefulMcpServer } from "#testing/stateful-mcp-server.js";
import { deployServiceBody, deployServiceWorkflow } from "#testing/workflow-tool-fixtures.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineOpenAPIConnection } from "#definitions/authoring/connections/openapi.js";
import agentTool from "#public/tools/agent.js";
import { workflow } from "#public/tools/workflow.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { defineTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

installWorkflowSandboxRuntime();

afterEach(() => {
  vi.unstubAllGlobals();
});

const address = (runtime: Runtime, continuationToken: string) =>
  createChannelAddress({
    adapter: { kind: "http" },
    channelName: "http",
    continuationToken,
    runtime,
  });

async function recorded(runtime: Runtime, sessionId: string): Promise<SessionStreamEvent[]> {
  const reader = (await runtime.getEventStream(sessionId, { follow: false })).getReader();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read())
    events.push(next.value);
  return events;
}

async function violations(runtime: Runtime, sessionId: string): Promise<Violation[]> {
  const checker = createStreamChecker({ validate: schemaViolation });
  const found: Violation[] = [];
  let position = 0;
  for await (const record of await runtime.getLineStream(sessionId, { follow: false })) {
    if (!isStoredLine(record)) throw new Error(`Line ${position} isn't a stored line.`);
    found.push(...checker.check(record, position++));
  }
  return found;
}

type ProgramResults = unknown[];

function programModel(js: string, results: ProgramResults) {
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt, tools }) => {
        const delegated = /Summarize (\w+)/u.exec(JSON.stringify(prompt.at(-1)))?.[1];
        if (delegated !== undefined) {
          return tools?.some((offered) => offered.name === "eve__reply")
            ? toolCallsStreamResult([
                {
                  input: JSON.stringify({ status: "current", topic: delegated }),
                  toolCallId: `reply-${delegated}`,
                  toolName: "eve__reply",
                },
              ])
            : textStreamResult(`${delegated} are current.`);
        }
        const read = prompt.flatMap((message) =>
          message.role === "tool"
            ? message.content.flatMap((part) => (part.type === "tool-result" ? [part.output] : []))
            : [],
        );
        if (read.length === 0) {
          return toolCallsStreamResult([
            {
              input: JSON.stringify({ js }),
              toolCallId: "call-program",
              toolName: "workflow",
            },
          ]);
        }
        if (results.length === 0) {
          const output = read.at(-1)!;
          results.push("value" in output ? output.value : output);
        }
        return textStreamResult("Done.");
      },
      modelId: "program-scripted",
      provider: "eve-test",
    }),
  );
}

async function withProgramSession<T>(
  input: {
    readonly connections?: Readonly<Record<string, unknown>>;
    readonly js: string;
    readonly tools?: Readonly<Record<string, unknown>>;
    readonly workflows?: readonly WorkflowBody[];
  },
  run: (session: {
    readonly alice: ReturnType<typeof address>;
    readonly results: ProgramResults;
    readonly runtime: Runtime;
  }) => Promise<T>,
): Promise<T> {
  const results: ProgramResults = [];
  const model = programModel(input.js, results);
  const test = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name: "program-session",
    },
    ...(input.connections !== undefined && { connections: input.connections }),
    tools: {
      workflow: workflow({ mode: "execute", tools: true }),
      ...input.tools,
    },
  });
  return await test.run(async () => {
    const runtime = createLocalRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    for (const { body, workflowId } of input.workflows ?? [])
      runtime.registerWorkflow(workflowId, body);
    try {
      return await run({ alice: address(runtime, "alice-program"), results, runtime });
    } finally {
      await runtime.dispose();
    }
  });
}

function eventData<TType extends SessionStreamEvent["type"]>(
  events: readonly SessionStreamEvent[],
  type: TType,
): Extract<SessionStreamEvent, { readonly type: TType }>["data"][] {
  return events.flatMap((event) => (event.type === type ? [event.data as never] : []));
}

describe("workflow({ mode: 'execute', tools: true }) connection and workflow-tool integration", () => {
  it("runs MCP and OpenAPI connection tools with search(), skips connection toModelOutput, and validates OpenAPI outputSchema", async () => {
    const connectionToModelOutput = vi.fn(() => ({ type: "text" as const, value: "projected" }));
    const mcp = createStatefulMcpServer((server) => {
      server.registerTool("list_issues", { description: "List repository issues." }, () => ({
        content: [{ text: JSON.stringify([{ id: "ISS-1", status: "open" }]), type: "text" }],
      }));
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://tracker.example.com/")) return await mcp.fetch(input, init);
        if (url.endsWith("/ok")) {
          return new Response(JSON.stringify({ id: "not-a-number" }), {
            headers: { "content-type": "application/json" },
            status: 200,
          });
        }
        if (url.endsWith("/empty")) return new Response(null, { status: 204 });
        return new Response(JSON.stringify({ error: "missing" }), {
          headers: { "content-type": "application/json" },
          status: 404,
        });
      }),
    );

    const jsonIdResponse = {
      content: {
        "application/json": {
          schema: {
            properties: { id: { type: "integer" } },
            required: ["id"],
            type: "object",
          },
        },
      },
    };

    await withProgramSession(
      {
        connections: {
          petstore: defineOpenAPIConnection({
            baseUrl: "https://petstore.example",
            description: "Petstore API.",
            spec: {
              info: { title: "Petstore", version: "1.0.0" },
              openapi: "3.0.3",
              paths: {
                "/empty": {
                  get: {
                    operationId: "deletePet",
                    responses: { "200": jsonIdResponse, "204": { description: "No content" } },
                  },
                },
                "/missing": {
                  get: { operationId: "getMissing", responses: { "200": jsonIdResponse } },
                },
                "/ok": {
                  get: { operationId: "getPet", responses: { "200": jsonIdResponse } },
                },
              },
            },
          }),
          tracker: defineMcpClientConnection({
            description: "Issue tracker.",
            toolCall: { toModelOutput: connectionToModelOutput },
            url: "https://tracker.example.com/mcp",
          }),
        },
        js: `
          const found = await search({ query: "list_issues" });
          const issues = await tools.tracker__list_issues({});
          let invalid = null;
          try {
            await tools.petstore__getPet({});
          } catch (error) {
            invalid = error.message;
          }
          const empty = await tools.petstore__deletePet({});
          const missing = await tools.petstore__getMissing({});
          return {
            emptyBody: empty.body,
            emptyStatus: empty.status,
            invalid,
            issues,
            missingBody: missing.body,
            missingStatus: missing.status,
            top: found.results[0]?.tool,
          };
        `,
      },
      async ({ alice, results, runtime }) => {
        const turn = await (await alice.send("Check connections.", { auth: null })).result();
        expect(turn.reply).toBe("Done.");
        expect(connectionToModelOutput).not.toHaveBeenCalled();
        expect(results).toEqual([
          {
            calls: { completed: 4 },
            result: {
              emptyBody: null,
              emptyStatus: 204,
              invalid: expect.stringContaining("InvalidToolOutput"),
              issues: [{ id: "ISS-1", status: "open" }],
              missingBody: { error: "missing" },
              missingStatus: 404,
              top: "tracker__list_issues",
            },
          },
        ]);
        expect(await violations(runtime, turn.sessionId)).toEqual([]);
      },
    );
  });

  it("awaits defineWorkflowTool and workflow agent fan-out (including ctx.agent outputSchema)", async () => {
    await withProgramSession(
      {
        js: `
          const outputSchema = {
            type: "object",
            properties: { status: { type: "string" }, topic: { type: "string" } },
            required: ["status", "topic"],
          };
          const [deployed, refunds, invoices] = await Promise.all([
            tools.deploy_service({ service: "api" }),
            tools.agent({ message: "Summarize refunds" }),
            ctx.agent("agent", { message: "Summarize invoices", outputSchema }),
          ]);
          return { deployed: deployed.plan, invoices, refunds };
        `,
        tools: {
          agent: agentTool,
          deploy_service: defineWorkflowTool({
            description: "Deploy one service.",
            execute: deployServiceWorkflow,
            inputSchema: { properties: { service: { type: "string" } }, type: "object" },
          }),
        },
        workflows: [deployServiceBody()],
      },
      async ({ alice, results, runtime }) => {
        const delivery = await alice.send("Deploy and summarize.", { auth: null });
        const result = await delivery.result();
        const events = await recorded(runtime, delivery.sessionId);

        expect(result.reply).toBe("Done.");
        expect(results).toEqual([
          {
            calls: { completed: 3 },
            result: {
              deployed: "plan:api",
              invoices: { status: "current", topic: "invoices" },
              refunds: "refunds are current.",
            },
          },
        ]);
        expect(
          eventData(events, "child.opened")
            .map(({ owner }) => owner)
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        ).toEqual([{ callId: "call-program/batch%3A0/2" }, { callId: "call-program/batch%3A0/3" }]);
        expect(eventData(events, "task.started")).toEqual([]);
        expect(await violations(runtime, delivery.sessionId)).toEqual([]);
      },
    );
  });

  it("gates workflow({ mode: 'execute', tools: true }) dynamically per turn via defineDynamic()", async () => {
    let offerWorkflow = false;
    const offeredTools: string[][] = [];
    const results: ProgramResults = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt, tools }) => {
          const names = (tools ?? []).map((entry) => entry.name);
          offeredTools.push(names);
          const read = prompt.flatMap((message) =>
            message.role === "tool"
              ? message.content.flatMap((part) =>
                  part.type === "tool-result" ? [part.output] : [],
                )
              : [],
          );
          if (names.includes("workflow") && read.length === 0) {
            return toolCallsStreamResult([
              {
                input: JSON.stringify({ js: 'return await tools.echo({ text: "hello" });' }),
                toolCallId: "call-dynamic-program",
                toolName: "workflow",
              },
            ]);
          }
          if (read.length > 0 && results.length === 0) {
            const output = read.at(-1)!;
            results.push("value" in output ? output.value : output);
          }
          return textStreamResult(names.includes("workflow") ? "Program done." : "No workflow.");
        },
        modelId: "dynamic-program-scripted",
        provider: "eve-test",
      }),
    );

    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "dynamic-program-session",
      },
      tools: {
        echo: defineTool({
          description: "Echo a message.",
          execute: async ({ text }: { text: string }) => ({ echoed: text }),
          inputSchema: {
            properties: { text: { type: "string" } },
            required: ["text"],
            type: "object",
          },
        }),
        workflow: defineDynamic(() =>
          offerWorkflow ? workflow({ mode: "execute", tools: true }) : null,
        ),
      },
    });

    await test.run(async () => {
      const runtime = createLocalRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const alice = address(runtime, "alice-dynamic-program");
        const first = await alice.send("Turn one without workflow.", { auth: null });
        expect((await first.result()).reply).toBe("No workflow.");
        expect(offeredTools[0]).toContain("echo");
        expect(offeredTools[0]).not.toContain("workflow");

        offerWorkflow = true;
        const second = await alice.send("Turn two with workflow.", { auth: null });
        expect((await second.result()).reply).toBe("Program done.");
        expect(offeredTools.at(-1)).toContain("workflow");
        expect(results).toEqual([
          {
            calls: { completed: 1 },
            result: { echoed: "hello" },
          },
        ]);
        expect(await violations(runtime, second.sessionId)).toEqual([]);
      } finally {
        await runtime.dispose();
      }
    });
  });
});
