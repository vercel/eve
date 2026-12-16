// A stateless Streamable HTTP MCP server with one tool, MCP_TOOL. The MCP probe declares it as a
// task server; every JSON-RPC message it receives is appended to CALL_LOG with the request's Host.
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

export const MCP_SERVER = "probe-mcp";
export const MCP_TOOL = "probe_lookup";
export const MCP_RESULT = "probe-mcp-ok";

const log = process.env.CALL_LOG;

function respond(message) {
  if (message.id === undefined) return undefined;
  const result =
    message.method === "initialize"
      ? {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER, version: "1.0.0" },
        }
      : message.method === "tools/list"
        ? {
            tools: [
              {
                name: MCP_TOOL,
                description: "Looks up the probe record",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          }
        : message.method === "tools/call" && message.params?.name === MCP_TOOL
          ? { content: [{ type: "text", text: MCP_RESULT }] }
          : undefined;
  return result
    ? { jsonrpc: "2.0", id: message.id, result }
    : {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  if (log) writeFileSync(log, "");
  createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      let message;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (log) appendFileSync(log, `${JSON.stringify({ host: request.headers.host, message })}\n`);
      const reply = respond(message);
      if (!reply) {
        response.writeHead(202).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  }).listen(Number(process.env.PORT ?? 8000), "0.0.0.0");
}
