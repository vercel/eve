import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { workflowSandboxModule } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { installWorkflowSandboxModule } from "#shared/workflow-sandbox.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallsStreamResult } from "#testing/scripted-model.js";
import { registerCodeWorkflow } from "#execution/tools/workflow/code-workflows.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { createServerAgent } from "#hosts/runtime/server-runtime.js";
import { createStatefulMcpServer } from "#testing/stateful-mcp-server.js";
import { deployServiceBody, deployServiceWorkflow } from "#testing/workflow-tool-fixtures.js";
import { stampedWorkflowBody } from "#testing/workflow-fixtures/stamped-workflow-body.js";
import {
  runWorkflowProgram,
  runWorkflowProgramExecute,
  runWorkflowProgramTask,
} from "#hosts/workflow/dynamic-workflow/tool.js";
import { TASK_CANCEL_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "#protocol/task-tools.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineOpenAPIConnection } from "#definitions/authoring/connections/openapi.js";
import agentTool from "#public/tools/agent.js";
import { workflow } from "#public/tools/workflow.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { defineTool } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";
import type { WorkflowBody } from "#tools/workflow-body.js";

installWorkflowSandboxModule(workflowSandboxModule);

vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination: vi.fn((url, _policy, init) =>
    globalThis.fetch(url, {
      body: init.body,
      headers: init.headers,
      method: init.method,
      redirect: init.redirect,
      signal: init.signal,
    }),
  ),
}));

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
    for (const { body, workflowId } of input.workflows ?? []) {
      registerCodeWorkflow(workflowId, body);
    }
    const agent = await resolveSessionAgentFromSource({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    const embedded = createServerAgent(agent.config!, {}, { workflowRuns: true });
    const runtime = createEmbeddedRuntime(embedded);
    try {
      return await run({ alice: address(runtime, "alice-program"), results, runtime });
    } finally {
      await embedded.close();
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
      const agent = await resolveSessionAgentFromSource({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const embedded = createServerAgent(agent.config!, {}, { workflowRuns: true });
      const runtime = createEmbeddedRuntime(embedded);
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
        await embedded.close();
      }
    });
  });

  it("gates workflow({ mode: 'execute' }) dynamically per turn, executes in QuickJS, and enforces maxSubagents", async () => {
    let offerWorkflow = false;
    const offeredTools: string[][] = [];
    const results: ProgramResults = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt, tools }) => {
          if (JSON.stringify(prompt.at(-1)).includes("Ping child")) {
            return textStreamResult("Child reply.");
          }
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
                input: JSON.stringify({
                  js: "return { answer: 6 * 7, agents: Object.keys(ctx.agents) };",
                }),
                toolCallId: "call-dynamic-exec-ok",
                toolName: "workflow",
              },
            ]);
          }
          if (names.includes("workflow") && read.length === 1) {
            results.push("value" in read[0]! ? read[0]!.value : read[0]!);
            return toolCallsStreamResult([
              {
                input: JSON.stringify({
                  js: 'const first = await ctx.agent("agent", { message: "Ping child" }); try { await ctx.agent("agent", { message: "Ping child" }); return { first, second: "unexpected" }; } catch (error) { return { first, secondError: error.message }; }',
                }),
                toolCallId: "call-dynamic-exec-limit",
                toolName: "workflow",
              },
            ]);
          }
          if (read.length === 2 && results.length === 1) {
            results.push("value" in read[1]! ? read[1]!.value : read[1]!);
          }
          return textStreamResult(names.includes("workflow") ? "Execute done." : "No workflow.");
        },
        modelId: "dynamic-execute-scripted",
        provider: "eve-test",
      }),
    );

    const workflowBody = stampedWorkflowBody(runWorkflowProgramExecute, runWorkflowProgram);
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "dynamic-execute-session",
      },
      tools: {
        workflow: defineDynamic(() =>
          offerWorkflow ? workflow({ maxSubagents: 1, mode: "execute" }) : null,
        ),
      },
    });

    await test.run(async () => {
      registerCodeWorkflow(workflowBody.workflowId, workflowBody.body);
      const agent = await resolveSessionAgentFromSource({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const embedded = createServerAgent(agent.config!, {}, { workflowRuns: true });
      const runtime = createEmbeddedRuntime(embedded);
      try {
        const alice = address(runtime, "alice-dynamic-execute");
        const first = await alice.send("Turn one without workflow.", { auth: null });
        expect((await first.result()).reply).toBe("No workflow.");
        expect(offeredTools[0]).not.toContain("workflow");

        offerWorkflow = true;
        const second = await alice.send("Turn two with execute workflow.", { auth: null });
        expect((await second.result()).reply).toBe("Execute done.");
        expect(offeredTools.at(-1)).toContain("workflow");
        expect(offeredTools.at(-1)).not.toContain(TASK_WAIT_TOOL_NAME);
        expect(results[0]).toEqual({ agents: ["agent"], answer: 42 });
        expect(results[1]).toEqual({
          first: "Child reply.",
          secondError: expect.stringContaining(
            'WORKFLOW_PROGRAM_SUBAGENT_LIMIT_REACHED: workflow may invoke at most 1 agents; "agent" was not called.',
          ),
        });
        expect(await violations(runtime, second.sessionId)).toEqual([]);
      } finally {
        await embedded.close();
      }
    });
  });

  it("gates workflow({ mode: 'task' }) dynamically per turn and delivers background QuickJS task results", async () => {
    let offerWorkflow = false;
    const offeredTools: string[][] = [];
    const seenTaskResults: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt, tools }) => {
          const names = (tools ?? []).map((entry) => entry.name);
          offeredTools.push(names);
          const promptJson = JSON.stringify(prompt);
          if (promptJson.includes('"queued":42') || promptJson.includes('\\"queued\\":42')) {
            seenTaskResults.push(promptJson);
            return textStreamResult("Task result received.");
          }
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
                input: JSON.stringify({ js: "return { queued: 21 * 2 };" }),
                toolCallId: "call-dynamic-task",
                toolName: "workflow",
              },
            ]);
          }
          if (read.length === 1 && names.includes(TASK_WAIT_TOOL_NAME)) {
            return toolCallsStreamResult([
              {
                input: JSON.stringify({}),
                toolCallId: "call-dynamic-task-wait",
                toolName: TASK_WAIT_TOOL_NAME,
              },
            ]);
          }
          return textStreamResult(names.includes("workflow") ? "Waiting." : "No workflow.");
        },
        modelId: "dynamic-task-scripted",
        provider: "eve-test",
      }),
    );

    const workflowBody = stampedWorkflowBody(runWorkflowProgramTask, runWorkflowProgram);
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "dynamic-task-session",
      },
      tools: {
        workflow: defineDynamic(() =>
          offerWorkflow ? workflow({ maxSubagents: 2, mode: "task" }) : null,
        ),
      },
    });

    await test.run(async () => {
      registerCodeWorkflow(workflowBody.workflowId, workflowBody.body);
      const agent = await resolveSessionAgentFromSource({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const embedded = createServerAgent(agent.config!, {}, { workflowRuns: true });
      const runtime = createEmbeddedRuntime(embedded);
      try {
        const alice = address(runtime, "alice-dynamic-task");
        const first = await alice.send("Turn one without task workflow.", { auth: null });
        expect((await first.result()).reply).toBe("No workflow.");
        expect(offeredTools[0]).not.toContain("workflow");
        expect(offeredTools[0]).not.toContain(TASK_WAIT_TOOL_NAME);
        expect(offeredTools[0]).not.toContain(TASK_CANCEL_TOOL_NAME);

        offerWorkflow = true;
        const second = await alice.send("Turn two with task workflow.", { auth: null });
        expect((await second.result()).reply).toBe("Task result received.");
        expect(offeredTools.at(-1)).toContain("workflow");
        expect(offeredTools.at(-1)).toContain(TASK_WAIT_TOOL_NAME);
        expect(offeredTools.at(-1)).toContain(TASK_CANCEL_TOOL_NAME);
        expect(seenTaskResults).toHaveLength(1);
        const events = await recorded(runtime, second.sessionId);
        expect(eventData(events, "task.started")).toHaveLength(1);
        expect(await violations(runtime, second.sessionId)).toEqual([]);
      } finally {
        await embedded.close();
      }
    });
  });
});
