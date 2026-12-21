import assert from "node:assert/strict";

import { defineEval, type EveEvalTargetHandle } from "eve/evals";

const MCP_PATH = "/eve/v1/mcp";
const LEGACY_PROTOCOL_VERSION = "2025-11-25";
const MODERN_PROTOCOL_VERSION = "2026-07-28";
const STATUS_CARD_URI = "ui://agent-channels/status-card";
const SKILL_URI = "skill://channel-guide/SKILL.md";
const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
const UI_EXTENSION = "io.modelcontextprotocol/ui";

async function parseJsonRpc(response: Response): Promise<{
  error?: { code: number; message: string };
  result?: Record<string, any>;
}> {
  assert.equal(response.status, 200, `Expected HTTP 200 from MCP route, got ${response.status}`);
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    return (await response.json()) as {
      error?: { code: number; message: string };
      result?: Record<string, any>;
    };
  }
  const data = (await response.text()).split("\n").find((line) => line.startsWith("data: "));
  assert.ok(data !== undefined, "MCP SSE response did not contain a data event");
  return JSON.parse(data.slice("data: ".length));
}

async function legacyRpc(target: EveEvalTargetHandle, method: string, params?: unknown) {
  const payload: Record<string, unknown> = {
    id: 1,
    jsonrpc: "2.0",
    method,
  };
  if (params !== undefined) payload.params = params;
  const response = await target.fetch(MCP_PATH, {
    body: JSON.stringify(payload),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    method: "POST",
  });
  return await parseJsonRpc(response);
}

async function modernRpc(
  target: EveEvalTargetHandle,
  method: string,
  params: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-method": method,
    "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
  };
  if (method === "resources/read" && typeof params.uri === "string") {
    headers["mcp-name"] = params.uri;
  }
  if (method === "tools/call" && typeof params.name === "string") {
    headers["mcp-name"] = params.name;
  }
  const response = await target.fetch(MCP_PATH, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: {
              [UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
            },
          },
          "io.modelcontextprotocol/clientInfo": { name: "agent-channels-eval", version: "0.0.0" },
          "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
        },
      },
    }),
    headers,
    method: "POST",
  });
  return await parseJsonRpc(response);
}

export default defineEval({
  description:
    "mcpChannel serves selected tools with metadata, ui:// MCP Apps resources with CSP metadata, and skills together over HTTP.",
  async test(t) {
    const initialized = await legacyRpc(t.target, "initialize", {
      capabilities: {
        extensions: {
          [UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
        },
      },
      clientInfo: { name: "agent-channels-eval", version: "0.0.0" },
      protocolVersion: LEGACY_PROTOCOL_VERSION,
    });
    assert.deepEqual(initialized.result?.capabilities, {
      extensions: {
        "dev.eve/tool-sessions": {},
        "io.modelcontextprotocol/skills": { directoryRead: true },
        [UI_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
      },
      resources: { listChanged: false },
      tools: { listChanged: false },
    });

    const discovered = await modernRpc(t.target, "server/discover");
    assert.deepEqual(discovered.result?.capabilities, initialized.result?.capabilities);

    const listedTools = await modernRpc(t.target, "tools/list");
    const toolsList = listedTools.result?.tools as
      | Array<{ name: string; _meta?: unknown }>
      | undefined;
    assert.ok(Array.isArray(toolsList), "tools/list must return a tools array");
    const toolsByName = new Map(toolsList.map((tool) => [tool.name, tool]));
    assert.equal(toolsByName.has("hand_off"), false);
    const filtered = await modernRpc(t.target, "tools/call", {
      arguments: { sessionRef: "review" },
      name: "hand_off",
    });
    assert.deepEqual(filtered.error, { code: -32602, message: "Tool hand_off not found" });
    assert.deepEqual(toolsByName.get("agent_update")?._meta, {
      "anthropic/requiresUserInteraction": true,
    });
    assert.deepEqual(toolsByName.get("lookup_status")?._meta, {
      ui: { resourceUri: STATUS_CARD_URI },
    });
    assert.deepEqual(toolsByName.get("confirm_status")?._meta, {
      ui: { resourceUri: STATUS_CARD_URI, visibility: ["app"] },
    });

    const listedResources = await modernRpc(t.target, "resources/list");
    const resources = listedResources.result?.resources as Array<{
      _meta?: unknown;
      mimeType?: string;
      name: string;
      uri: string;
    }>;
    assert.deepEqual(
      resources.map((entry) => entry.uri),
      [STATUS_CARD_URI, SKILL_URI],
    );
    assert.equal(resources[0]?.mimeType, MCP_APP_MIME_TYPE);
    assert.deepEqual(resources[0]?._meta, {
      ui: {
        csp: { resourceDomains: ["https://cdn.example.com"] },
        prefersBorder: true,
      },
    });

    const uiRead = await modernRpc(t.target, "resources/read", { uri: STATUS_CARD_URI });
    assert.deepEqual(uiRead.result?.contents, [
      {
        _meta: {
          ui: {
            csp: { resourceDomains: ["https://cdn.example.com"] },
            prefersBorder: true,
          },
        },
        mimeType: MCP_APP_MIME_TYPE,
        text: "<!doctype html><html><body><main>Status Card</main></body></html>",
        uri: STATUS_CARD_URI,
      },
    ]);

    const skillRead = await modernRpc(t.target, "resources/read", { uri: SKILL_URI });
    assert.equal(skillRead.result?.contents?.[0]?.uri, SKILL_URI);
    assert.equal(skillRead.result?.contents?.[0]?.mimeType, "text/markdown");
    assert.match(String(skillRead.result?.contents?.[0]?.text), /lookup_status/);

    const missing = await modernRpc(t.target, "resources/read", {
      uri: "ui://agent-channels/missing",
    });
    assert.equal(missing.error?.code, -32602);

    const lookedUp = await modernRpc(t.target, "tools/call", {
      arguments: { id: "item-42" },
      name: "lookup_status",
    });
    assert.deepEqual(lookedUp.result?.structuredContent, {
      id: "item-42",
      state: "pending_review",
      summary: "Item item-42 awaits review.",
    });

    const confirmed = await modernRpc(t.target, "tools/call", {
      arguments: { decision: "approve", id: "item-42" },
      name: "confirm_status",
    });
    assert.deepEqual(confirmed.result?.structuredContent, {
      confirmed: true,
      decision: "approve",
      id: "item-42",
    });
  },
});
