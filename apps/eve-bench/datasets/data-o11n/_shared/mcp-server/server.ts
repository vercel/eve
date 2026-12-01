import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";

import { hostHeaderValidation, originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server";

import { FixtureWorld, type Fixture } from "./fixture-world.ts";
import { fixtureToolDefinitions, type FixtureToolName } from "./tool-contracts.ts";

type JsonObject = Record<string, unknown>;

const fixture = JSON.parse(
  readFileSync(process.env.FIXTURE_PATH ?? "/app/fixture.json", "utf8"),
) as Fixture;
const world = new FixtureWorld(fixture);
const logPath = process.env.FIXTURE_LOG_PATH ?? "/logs/calls.jsonl";

function record(
  tool: string,
  request: JsonObject,
  outcome: { output: JsonObject } | { error: unknown },
): void {
  const entry =
    "output" in outcome
      ? { tool, request, output: outcome.output }
      : { tool, request, error: String(outcome.error) };
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`, "utf8");
}

function toolResult(output: JsonObject): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

function runTool(name: string, input: JsonObject): JsonObject {
  try {
    const output = world.callTool(name, input);
    record(name, input, { output });
    return output;
  } catch (error) {
    record(name, input, { error });
    throw error;
  }
}

function buildServer(): McpServer {
  const server = new McpServer({
    name: `d0-fixture-${fixture.taskId}`,
    version: "0.2.0",
  });
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

  for (const name of Object.keys(fixtureToolDefinitions) as FixtureToolName[]) {
    if (!world.hasTool(name)) continue;
    const definition = fixtureToolDefinitions[name];
    server.registerTool(
      `fixture_${name}`,
      {
        description: definition.description,
        inputSchema: definition.inputSchema,
        annotations,
      },
      async (input: JsonObject) => toolResult(runTool(name, input)),
    );
  }

  return server;
}

const handler = createMcpHandler(buildServer);
const nodeHandler = toNodeHandler(handler);
const allowedHosts = ["d0-fixture", "localhost", "127.0.0.1"];
const validateHost = hostHeaderValidation(allowedHosts);
const validateOrigin = originValidation(allowedHosts);

async function readJsonBody(request: import("node:http").IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 1_000_000) throw new Error("Fixture request exceeds 1 MB");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

const httpServer = createServer((request, response) => {
  const requestUrl = request.url;
  if (request.method === "POST" && requestUrl?.startsWith("/fixture-tools/")) {
    void (async () => {
      try {
        const name = requestUrl.slice("/fixture-tools/fixture_".length);
        const definition = fixtureToolDefinitions[name as FixtureToolName];
        if (!definition || !world.hasTool(name)) {
          response.writeHead(404).end();
          return;
        }
        const input = definition.inputSchema.parse(await readJsonBody(request));
        const output = runTool(name, input as JsonObject);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(output));
      } catch (error) {
        response
          .writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ error: String(error) }));
      }
    })();
    return;
  }
  if (request.url !== "/mcp") {
    response.writeHead(404).end();
    return;
  }
  if (!validateHost(request, response) || !validateOrigin(request, response)) {
    return;
  }
  void nodeHandler(request, response);
});

httpServer.listen(Number(process.env.PORT ?? 8000), "0.0.0.0", () => {
  console.error(`d0 fixture MCP server listening on ${JSON.stringify(httpServer.address())}`);
});

async function shutDown(): Promise<void> {
  await handler.close();
  httpServer.close(() => process.exit(0));
}

process.on("SIGINT", () => void shutDown());
process.on("SIGTERM", () => void shutDown());
